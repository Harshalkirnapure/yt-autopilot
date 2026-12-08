import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { youtube_v3 } from 'googleapis';
import { config, paths } from '../src/config.js';
import { closeStore, getStore, initStore } from '../src/db/index.js';
import type { RenderRequest, RenderResult } from '../src/services/ffmpeg.js';
import { runDaily } from '../src/services/pipeline.js';
import { buildServer } from '../src/server.js';

/**
 * The whole compliance-critical flow, once, in order:
 *
 *   topics → script → TTS → render → private upload → human approval → publish (audit-gated)
 *
 * Every external system is stubbed, so this runs with no API keys, no channel and no FFmpeg:
 *   - Gemini   → the process `fetch`, answering the real prompts from the services
 *   - TTS      → the same `fetch`, answering Google Cloud TTS (selected below), never Edge TTS sockets
 *   - Pexels   → not reachable: the render step (where clips are fetched) is replaced
 *   - FFmpeg   → same render-step replacement, which writes a stand-in MP4 and .srt
 *   - YouTube  → the upload route's `uploadDependencies` client
 *   - publish  → the publish route's `setPrivacy` seam
 *
 * What is real: the HTTP routes, auth, the store, the approval rule, the audit trail, the publish
 * gates and their order. The point is not render quality (covered by render.test.ts) but that no
 * key, flag or route can upload public or publish without an approval.
 */

const AUTH = { authorization: 'Bearer test-token' };
const NICHE = 'personal finance';
const AUDIENCE = 'first-time savers';
const LANGUAGE = 'English';

/** Mutating routes are authenticated; the bearer token maps to this approver. */
const APPROVER = config.approverName;

const SCRIPT = [
  'Most emergency funds fail for one boring reason: the money arrives after the emergency.',
  'You do not need six months of expenses today. You need one small, automatic transfer that you cannot see.',
  'Open a second savings account and name it after the thing you are protecting. That name matters more than the interest rate.',
  'On payday, move a fixed amount the moment the salary lands. Twenty dollars is a real start; zero is not.',
  'Then leave it alone. Every withdrawal teaches your brain that the account is optional, and the next emergency teaches it otherwise.',
  'Review the balance once a quarter. Raise the transfer when your income rises, never before.',
  'That routine looks unglamorous, and it is exactly why it survives a bad month.',
].join(' ');

const TOPIC_TITLES = [
  'Emergency funds: start with one automatic transfer',
  'Why your savings account needs a name',
  'The payday transfer that survives a bad month',
  'How to build a one-month buffer on a tight budget',
  'Savings habits that keep working when income drops',
  'A quarterly money review in fifteen minutes',
];

const SEO = {
  title_options: [
    'Emergency funds: start with one automatic transfer',
    'The payday transfer that actually sticks',
    'One small account that protects your savings',
    'Why your emergency fund keeps failing',
    'Build a buffer without a budget spreadsheet',
  ],
  description:
    'An emergency fund is a habit, not a number. This video shows the smallest transfer that still works.\n\nVisuals are royalty-free stock footage.\n\n#personalfinance #savings #moneyhabits',
  tags: ['emergency fund', 'savings habit', 'personal finance', 'payday transfer', 'money basics'],
  upload_checklist: ['Verify the numbers', 'Check audio levels', 'Review captions', 'Confirm privacy'],
};

/* -------------------------------------------------------------------------- */
/* Stubs                                                                       */
/* -------------------------------------------------------------------------- */

const networkCalls: string[] = [];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function geminiResponse(text: string): Response {
  return jsonResponse({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] });
}

/** Answers the three Gemini prompts and Google TTS; any other URL is a failure, not a silent call. */
async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  networkCalls.push(url);

  if (url.includes(':generateContent')) {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const prompt: string = body?.contents?.[0]?.parts?.[0]?.text ?? '';

    if (prompt.includes('content strategist')) {
      return geminiResponse(
        JSON.stringify({
          topics: TOPIC_TITLES.map((title) => ({
            title,
            angle: `A concrete angle on ${title.toLowerCase()}.`,
            keywords: ['budget', 'savings'],
          })),
        }),
      );
    }
    if (prompt.includes('Write a YouTube script')) return geminiResponse(SCRIPT);
    if (prompt.includes('SEO specialist')) return geminiResponse(JSON.stringify(SEO));
    throw new Error(`E2E stub: unhandled Gemini prompt: ${prompt.slice(0, 80)}`);
  }

  if (url.includes('texttospeech.googleapis.com')) {
    // Not real MP3 bytes: the TTS code accepts any buffer over 1 KB and treats an unreadable
    // duration as unknown, which is exactly the contract the flow depends on here.
    return jsonResponse({ audioContent: Buffer.alloc(4096, 1).toString('base64') });
  }

  throw new Error(`E2E test must not touch the network: ${url}`);
}

const renderCalls: RenderRequest[] = [];

/** Stands in for FFmpeg + Pexels: same contract (paths + duration), no binary and no clips. */
async function stubRender(request: RenderRequest): Promise<RenderResult> {
  renderCalls.push(request);
  request.onProgress?.(60, 'stub render');

  const videoPath = path.join(paths.videos, `${request.videoId}.mp4`);
  const captionPath = path.join(paths.videos, `${request.videoId}.ass`);
  const subtitlePath = path.join(paths.videos, `${request.videoId}.srt`);
  fs.writeFileSync(videoPath, Buffer.alloc(64 * 1024, 1));
  fs.writeFileSync(captionPath, '[Script Info]\nScriptType: v4.00+\n');
  fs.writeFileSync(subtitlePath, '1\n00:00:00,000 --> 00:00:02,000\nA stub caption.\n');

  return {
    videoPath,
    captionPath,
    subtitlePath,
    durationSeconds: 8,
    sections: 1,
    clipIds: ['stub-clip-1'],
  };
}

interface InsertCall {
  status: youtube_v3.Schema$VideoStatus;
  title: string;
}

const insertCalls: InsertCall[] = [];
const captionCalls: string[] = [];

function streamText(stream: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function stubYoutube(): youtube_v3.Youtube {
  return {
    videos: {
      insert: async (params: youtube_v3.Params$Resource$Videos$Insert) => {
        insertCalls.push({
          status: (params.requestBody?.status ?? {}) as youtube_v3.Schema$VideoStatus,
          title: params.requestBody?.snippet?.title ?? '',
        });
        // Drain the read stream the way the real client does before it resolves.
        const body = params.media?.body as Readable | undefined;
        if (body) await streamText(body);
        return { data: { id: 'yt-e2e-video' } };
      },
    },
    captions: {
      insert: async (params: youtube_v3.Params$Resource$Captions$Insert) => {
        const body = params.media?.body as Readable | undefined;
        if (body) await streamText(body);
        captionCalls.push(params.requestBody?.snippet?.videoId ?? '');
        return { data: {} };
      },
    },
  } as unknown as youtube_v3.Youtube;
}

const privacyCalls: Array<{ youtubeVideoId: string; privacyStatus: string }> = [];

async function stubSetPrivacy(youtubeVideoId: string, privacyStatus: string): Promise<void> {
  privacyCalls.push({ youtubeVideoId, privacyStatus });
}

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

const originalFetch = globalThis.fetch;
const originalConfig = {
  geminiApiKey: config.geminiApiKey,
  googleTtsKey: config.googleTtsKey,
  ttsProvider: config.ttsProvider,
  ytAuditPassed: config.ytAuditPassed,
  ytDiscloseSyntheticMedia: config.ytDiscloseSyntheticMedia,
};

function setConfig(patch: Record<string, unknown>): void {
  Object.assign(config as unknown as Record<string, unknown>, patch);
}

let app: FastifyInstance;
let videoId = '';
/** Every draft either test creates, so the teardown removes all of their artefacts. */
const authoredVideoIds: string[] = [];

function artefactPaths(id: string): string[] {
  return [
    path.join(paths.audio, `${id}.mp3`),
    path.join(paths.videos, `${id}.mp4`),
    path.join(paths.videos, `${id}.ass`),
    path.join(paths.videos, `${id}.srt`),
  ];
}

async function waitForJob(jobId: string): Promise<{ job: { status: string }; video: { status: string } }> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const response = await app.inject({ method: 'GET', url: `/api/status/${jobId}`, headers: AUTH });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { job: { status: string }; video: { status: string } };
    if (body.job.status === 'completed' || body.job.status === 'failed') return body;
    if (Date.now() > deadline) throw new Error(`render job ${jobId} did not finish: ${JSON.stringify(body.job)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

before(async () => {
  const store = await initStore();
  assert.equal(store.mode, 'memory', 'the end-to-end flow runs on the in-memory store');

  // No real key is used: these only have to be non-empty so the clients build their requests.
  setConfig({
    geminiApiKey: 'e2e-gemini-key',
    googleTtsKey: 'e2e-tts-key',
    ttsProvider: 'google',
    ytAuditPassed: false,
    // Pinned rather than inherited from the environment, so the insert-payload assertion below is
    // about the behaviour this test proves, not about whatever backend/.env happens to say.
    ytDiscloseSyntheticMedia: true,
  });
  globalThis.fetch = fakeFetch as typeof globalThis.fetch;

  app = await buildServer({
    uploadDependencies: { youtube: stubYoutube() },
    setPrivacy: stubSetPrivacy,
    render: stubRender,
  });
  await app.ready();
});

beforeEach(() => {
  networkCalls.length = 0;
  renderCalls.length = 0;
  insertCalls.length = 0;
  captionCalls.length = 0;
  privacyCalls.length = 0;
  setConfig({ ytAuditPassed: false });
});

after(async () => {
  await app.close();
  await closeStore();
  globalThis.fetch = originalFetch;
  setConfig(originalConfig);

  for (const id of authoredVideoIds) {
    for (const file of artefactPaths(id)) {
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.part-0.mp3`, { force: true });
    }
  }
});

/* -------------------------------------------------------------------------- */
/* The flow                                                                    */
/* -------------------------------------------------------------------------- */

test('topics → script → TTS → render → private upload → approval → gated publish', async () => {
  const store = getStore();

  /* 1. Topics --------------------------------------------------------------- */
  const topicsResponse = await app.inject({
    method: 'POST',
    url: '/api/topics',
    headers: AUTH,
    payload: { niche: NICHE, audience: AUDIENCE, language: LANGUAGE },
  });
  assert.equal(topicsResponse.statusCode, 200);
  const topics = topicsResponse.json() as { topics: Array<{ title: string }>; source: string };
  assert.equal(topics.source, 'gemini', 'the Gemini stub answered instead of the template fallback');
  assert.equal(topics.topics.length, 6);
  const topic = topics.topics[0]!.title;

  /* 2. Draft + script ------------------------------------------------------- */
  const draftResponse = await app.inject({
    method: 'POST',
    url: '/api/videos',
    headers: AUTH,
    payload: { topic, niche: NICHE, audience: AUDIENCE, language: LANGUAGE },
  });
  assert.equal(draftResponse.statusCode, 200);
  videoId = draftResponse.json().video.id as string;
  authoredVideoIds.push(videoId);

  const scriptResponse = await app.inject({
    method: 'POST',
    url: '/api/script',
    headers: AUTH,
    payload: { topic, niche: NICHE, audience: AUDIENCE, language: LANGUAGE, videoId },
  });
  assert.equal(scriptResponse.statusCode, 200);
  const script = scriptResponse.json().script as string;
  assert.equal(script, SCRIPT, 'the stored script is the one the script prompt produced');

  /* 3. TTS ------------------------------------------------------------------ */
  const ttsResponse = await app.inject({
    method: 'POST',
    url: '/api/tts',
    headers: AUTH,
    payload: { videoId, script, niche: NICHE, audience: AUDIENCE, language: LANGUAGE },
  });
  assert.equal(ttsResponse.statusCode, 200);
  assert.equal(ttsResponse.json().provider, 'google', 'Google TTS was selected and stubbed');
  const audioPath = ttsResponse.json().video.audio_path as string;
  assert.ok(audioPath && fs.existsSync(audioPath), 'the voiceover file exists for the render');

  /* 4. SEO (the pipeline step that gives the upload its metadata) ------------ */
  const seoResponse = await app.inject({
    method: 'POST',
    url: '/api/seo',
    headers: AUTH,
    payload: { topic, niche: NICHE, audience: AUDIENCE, language: LANGUAGE, videoId },
  });
  assert.equal(seoResponse.statusCode, 200);
  assert.deepEqual(seoResponse.json().title_options, SEO.title_options);

  /* 5. Render --------------------------------------------------------------- */
  const renderResponse = await app.inject({
    method: 'POST',
    url: '/api/render',
    headers: AUTH,
    payload: { videoId },
  });
  assert.equal(renderResponse.statusCode, 200);
  assert.equal(renderResponse.json().mode, 'inline', 'no REDIS_URL in the test environment');

  const jobId = renderResponse.json().jobId as string;
  const finished = await waitForJob(jobId);
  assert.equal(finished.job.status, 'completed', JSON.stringify(finished));
  assert.equal(finished.video.status, 'rendered');

  const rendered = await store.getVideo(videoId);
  assert.ok(rendered?.video_path && fs.existsSync(rendered.video_path), 'the MP4 is on disk for the upload');
  assert.equal(renderCalls.length, 1, 'the render step ran once, with the real audio path');
  assert.equal(renderCalls[0]?.audioPath, audioPath);
  assert.equal(renderCalls[0]?.script, SCRIPT);

  /* 6. Upload: private, and it does not approve anything -------------------- */
  assert.equal(insertCalls.length, 0, 'nothing has been sent to YouTube before the upload step');

  const uploadResponse = await app.inject({
    method: 'POST',
    url: '/api/upload',
    headers: AUTH,
    payload: { videoId, privacyStatus: 'private', confirm: true },
  });
  assert.equal(uploadResponse.statusCode, 200, uploadResponse.body);
  const upload = uploadResponse.json() as {
    youtubeVideoId: string;
    privacyStatus: string;
    video: { approved_at: string | null; status: string };
    approvalRequired: boolean;
  };

  assert.equal(upload.youtubeVideoId, 'yt-e2e-video');
  assert.equal(upload.privacyStatus, 'private');
  assert.equal(upload.approvalRequired, true);
  assert.equal(upload.video.approved_at, null, 'an upload is never an approval');
  assert.equal(upload.video.status, 'uploaded');
  assert.equal(insertCalls.length, 1, 'exactly one YouTube video was created');

  // Compliance payload on videos.insert: private, not made for kids, synthetic media disclosed.
  const insert = insertCalls[0]!;
  assert.equal(insert.status.privacyStatus, 'private');
  assert.equal(insert.status.selfDeclaredMadeForKids, false);
  // The installed googleapis typings predate the field (production casts it the same way).
  const disclosed = (insert.status as unknown as { containsSyntheticMedia?: boolean })
    .containsSyntheticMedia;
  assert.equal(disclosed, true, 'the upload declares altered/synthetic media to YouTube');
  assert.equal(insert.title, SEO.title_options[0]);
  assert.deepEqual(captionCalls, ['yt-e2e-video'], 'the rendered .srt was sent as the caption track');

  assert.deepEqual(
    await store.listAudit(videoId),
    [],
    'an upload is not a decision, so it writes nothing to the approval trail',
  );

  /* 7. Publish before approval is refused even with the audit flag off ------ */
  const earlyPublish = await app.inject({
    method: 'POST',
    url: `/api/youtube/publish/${videoId}`,
    headers: AUTH,
    payload: { confirm: true, privacyStatus: 'public' },
  });
  assert.equal(earlyPublish.statusCode, 403);
  assert.match(earlyPublish.json().error, /approve/i, 'the human gate speaks first');
  assert.equal(privacyCalls.length, 0, 'YouTube was never asked to make the video public');

  /* 8. Human approval ------------------------------------------------------- */
  const approveResponse = await app.inject({
    method: 'POST',
    url: `/api/videos/${videoId}/approve`,
    headers: AUTH,
    payload: { approved: true },
  });
  assert.equal(approveResponse.statusCode, 200);
  assert.equal(approveResponse.json().video.approved_by, APPROVER);

  /* 9. Approval is not enough while YT_AUDIT_PASSED is false ---------------- */
  const auditBlocked = await app.inject({
    method: 'POST',
    url: `/api/youtube/publish/${videoId}`,
    headers: AUTH,
    payload: { confirm: true, privacyStatus: 'public' },
  });
  assert.equal(auditBlocked.statusCode, 403);
  assert.match(auditBlocked.json().error, /compliance audit/i);
  assert.equal(privacyCalls.length, 0, 'a blocked publish never reaches YouTube');

  /* 10. Publish with the flag on ------------------------------------------- */
  setConfig({ ytAuditPassed: true });
  const publishResponse = await app.inject({
    method: 'POST',
    url: `/api/youtube/publish/${videoId}`,
    headers: AUTH,
    payload: { confirm: true, privacyStatus: 'public' },
  });
  assert.equal(publishResponse.statusCode, 200, publishResponse.body);
  assert.deepEqual(privacyCalls, [{ youtubeVideoId: 'yt-e2e-video', privacyStatus: 'public' }]);
  assert.equal(publishResponse.json().video.privacy_status, 'public');
  assert.equal(publishResponse.json().video.status, 'published');

  /* 11. The audit trail tells the whole story ------------------------------ */
  const detail = await app.inject({ method: 'GET', url: `/api/videos/${videoId}`, headers: AUTH });
  assert.equal(detail.statusCode, 200);
  const audit = detail.json().audit as Array<{
    action: string;
    actor: string;
    youtube_video_id: string | null;
    privacy_status: string | null;
    created_at: string;
  }>;

  assert.deepEqual(
    audit.map((entry) => entry.action),
    ['publish', 'approve'],
    'newest first: the approval and the publication, and nothing from the two refusals',
  );
  assert.deepEqual(audit.map((entry) => entry.actor), [APPROVER, APPROVER]);
  assert.deepEqual(
    audit.map((entry) => entry.youtube_video_id),
    ['yt-e2e-video', 'yt-e2e-video'],
  );
  assert.equal(audit[0]?.privacy_status, 'public');
  assert.ok(audit.every((entry) => entry.created_at));

  /* 12. No unexpected external system was touched -------------------------- */
  const hosts = new Set(networkCalls.map((url) => new URL(url).host));
  assert.deepEqual([...hosts].sort(), ['generativelanguage.googleapis.com', 'texttospeech.googleapis.com']);
  // ^ Pexels is unreachable because the render step is stubbed; YouTube only through the client seam.
});

test('the scheduled run stops at a rendered draft: no upload, no approval trail', async () => {
  const store = getStore();

  // `force` because the flow above just created a draft; the 20-hour guard would otherwise skip.
  const result = await runDaily({
    trigger: 'schedule',
    niche: NICHE,
    audience: AUDIENCE,
    language: LANGUAGE,
    force: true,
    render: stubRender,
  });

  assert.equal(result.status, 'started');
  assert.equal(result.mode, 'inline', 'no REDIS_URL in the test environment');
  const draftId = result.videoId;
  const jobId = result.jobId;
  assert.ok(draftId, 'the run produced a draft');
  assert.ok(jobId, 'the run queued a render job');
  authoredVideoIds.push(draftId);

  const finished = await waitForJob(jobId);
  assert.equal(finished.job.status, 'completed', JSON.stringify(finished));

  const draft = await store.getVideo(draftId);
  assert.equal(draft?.status, 'rendered', 'the automated run ends at a reviewable draft');
  assert.ok(draft?.script?.trim(), 'the script was generated');
  assert.ok(draft?.audio_path && fs.existsSync(draft.audio_path), 'the voiceover exists');
  assert.ok(draft?.seo_title, 'the upload metadata was generated');
  assert.ok(draft?.video_path && fs.existsSync(draft.video_path), 'the MP4 exists');

  // The scheduled path may draft and render, and nothing else: no upload, no approval, no publish.
  assert.equal(draft?.youtube_video_id, null, 'nothing was sent to YouTube');
  assert.equal(draft?.privacy_status, null);
  assert.equal(draft?.approved_at, null);
  assert.equal(draft?.approved_by, null);
  assert.deepEqual(insertCalls, [], 'the scheduled run never calls videos.insert');
  assert.equal(privacyCalls.length, 0, 'the scheduled run never changes a privacy setting');
  assert.deepEqual(
    await store.listAudit(draftId),
    [],
    'no human decision was made, so the approval trail stays empty',
  );

  // The render step came from runDaily's own options, not from the HTTP route.
  assert.equal(renderCalls.length, 1);
  assert.equal(renderCalls[0]?.script, draft?.script);

  const run = await store.latestPipelineRun();
  assert.equal(run?.status, 'completed');
  assert.equal(run?.trigger, 'schedule');
  assert.equal(run?.video_id, draftId, 'the run is linked to the draft it produced');

  const hosts = new Set(networkCalls.map((url) => new URL(url).host));
  assert.deepEqual([...hosts].sort(), ['generativelanguage.googleapis.com', 'texttospeech.googleapis.com']);
});
