import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { config } from '../src/config.js';
import { generateVideoFromImage, muapiConfigured } from '../src/services/muapi.js';

/**
 * Unit coverage for the Muapi image-to-video client. `fetch` is replaced so the submit call, the
 * poll call and the clip download are all observed, and no request leaves the process.
 */

const originalFetch = globalThis.fetch;
const originalKey = config.muapiApiKey;

const MODEL = 'veo3.1-fast-image-to-video';
const REQUEST_ID = 'req-test-1';
const CLIP_URL = 'https://cdn.example.com/clip.mp4';

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

let calls: Call[] = [];
/** Answers the result endpoint, in order; the last entry repeats. */
let pollAnswers: Array<Record<string, unknown>> = [];
let downloadBytes = 60_000;
const written: string[] = [];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetch(): void {
  type FetchArgs = Parameters<typeof globalThis.fetch>;
  globalThis.fetch = (async (...args: FetchArgs) => {
    const [input, init] = args;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : null;
    calls.push({ url, method, headers, body });

    if (method === 'POST') return jsonResponse({ request_id: REQUEST_ID });
    if (url.includes('/result')) {
      const answer = pollAnswers.length > 1 ? pollAnswers.shift()! : pollAnswers[0];
      return jsonResponse(answer);
    }
    if (url === CLIP_URL) {
      return new Response(new Uint8Array(downloadBytes), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
      });
    }
    return jsonResponse({ error: `unexpected request ${method} ${url}` }, 500);
  }) as typeof globalThis.fetch;
}

beforeEach(() => {
  calls = [];
  written.length = 0;
  pollAnswers = [{ status: 'completed', outputs: [CLIP_URL] }];
  downloadBytes = 60_000;
  (config as unknown as Record<string, unknown>).muapiApiKey = 'test-muapi-key';
  installFetch();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  (config as unknown as Record<string, unknown>).muapiApiKey = originalKey;
  while (written.length > 0) fs.rmSync(written.pop()!, { force: true });
});

after(() => {
  globalThis.fetch = originalFetch;
});

test('a missing API key fails with 503 before any request', async () => {
  (config as unknown as Record<string, unknown>).muapiApiKey = '';

  assert.equal(muapiConfigured(), false);
  await assert.rejects(
    generateVideoFromImage({ imageUrl: 'https://example.com/frame.jpg', prompt: 'A slow pan' }),
    (error: { statusCode: number; message: string }) => {
      assert.equal(error.statusCode, 503);
      assert.match(error.message, /MUAPI_API_KEY is not configured/);
      return true;
    },
  );
  assert.equal(calls.length, 0, 'nothing is sent without a key');
});

test('submit, poll and download produce a local MP4', async () => {
  const result = await generateVideoFromImage({
    imageUrl: 'https://example.com/frame.jpg',
    prompt: 'Camera pushes in as the city lights turn on.',
    aspectRatio: '16:9',
  });

  assert.equal(result.requestId, REQUEST_ID);
  assert.equal(result.model, MODEL);
  assert.equal(result.sourceUrl, CLIP_URL);
  written.push(result.filePath);

  // Submit: right endpoint, right header, right body.
  const submit = calls[0]!;
  assert.equal(submit.method, 'POST');
  assert.equal(submit.url, `https://api.muapi.ai/api/v1/${MODEL}`);
  assert.equal(submit.headers.get('x-api-key'), 'test-muapi-key');
  assert.deepEqual(JSON.parse(submit.body ?? '{}'), {
    prompt: 'Camera pushes in as the city lights turn on.',
    image_url: 'https://example.com/frame.jpg',
    aspect_ratio: '16:9',
  });

  // Poll: the prediction endpoint in the response, with the same key.
  const poll = calls[1]!;
  assert.equal(poll.method, 'GET');
  assert.equal(poll.url, `https://api.muapi.ai/api/v1/${MODEL}/predictions/${REQUEST_ID}/result`);
  assert.equal(poll.headers.get('x-api-key'), 'test-muapi-key');

  // Download: the provider URL is fetched and saved under uploads/clips.
  const download = calls[2]!;
  assert.equal(download.url, CLIP_URL);

  assert.ok(fs.existsSync(result.filePath), 'the clip is written to disk');
  assert.equal(fs.statSync(result.filePath).size, 60_000);
  assert.match(result.filePath, /muapi-req-test-1\.mp4$/);
});

test('a failed generation status throws a 502 with the provider reason', async () => {
  pollAnswers = [{ status: 'failed', error: 'The prompt was rejected.' }];

  await assert.rejects(
    generateVideoFromImage({ imageUrl: 'https://example.com/frame.jpg', prompt: 'Too spicy' }),
    (error: { statusCode: number; message: string }) => {
      assert.equal(error.statusCode, 502);
      assert.match(error.message, /Muapi generation failed: The prompt was rejected\./);
      return true;
    },
  );

  assert.equal(calls.length, 2, 'submit and poll ran, but nothing was downloaded');
  assert.ok(calls.every((call) => call.url !== CLIP_URL));
});

test('a rejected submit is a 502 and is not polled', async () => {
  globalThis.fetch = (async () =>
    jsonResponse({ error: 'invalid api key' }, 401)) as typeof globalThis.fetch;

  await assert.rejects(
    generateVideoFromImage({ imageUrl: 'https://example.com/frame.jpg', prompt: 'Test' }),
    (error: { statusCode: number; message: string }) => {
      assert.equal(error.statusCode, 502);
      assert.match(error.message, /Muapi submit failed \(401\)/);
      return true;
    },
  );
});
