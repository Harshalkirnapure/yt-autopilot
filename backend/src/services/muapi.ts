import fsp from 'node:fs/promises';
import path from 'node:path';
import { config, paths } from '../config.js';
import { AppError, badRequest, unavailable, upstreamError } from '../utils/errors.js';
import { sleep, withRetry } from '../utils/retry.js';

/**
 * Muapi.ai image-to-video client, ported from Open-Higgsfield-AI.
 *
 * The provider works in two steps: submit a job, then poll a prediction until it finishes. The
 * API key stays on the server; the browser never sees it.
 */

export type MuapiAspectRatio = '16:9' | '9:16';

export interface GenerateVideoFromImageInput {
  /** Publicly reachable image URL (the first frame). */
  imageUrl: string;
  /** What should happen in the shot. */
  prompt: string;
  aspectRatio?: MuapiAspectRatio;
}

export interface GeneratedVideo {
  requestId: string;
  /** Local MP4 path, ready for FFmpeg. */
  filePath: string;
  /** Provider URL the file was downloaded from. */
  sourceUrl: string;
  model: string;
}

interface MuapiJobPayload {
  request_id?: string;
  id?: string;
}

interface MuapiResultPayload {
  status?: string;
  error?: string;
  outputs?: unknown[];
  url?: string;
  output?: { url?: string };
}

const POLL_INTERVAL_MS = 2_000;
/** A downloaded clip smaller than this is treated as a truncated file. */
const MIN_CLIP_BYTES = 50_000;

export function muapiConfigured(): boolean {
  return Boolean(config.muapiApiKey);
}

function endpointUrl(model: string, suffix = ''): string {
  return `${config.muapiBaseUrl.replace(/\/+$/, '')}/api/v1/${model}${suffix}`;
}

function authHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': config.muapiApiKey,
  };
}

function resultUrl(payload: MuapiResultPayload): string | null {
  const first = Array.isArray(payload.outputs) ? payload.outputs[0] : null;
  if (typeof first === 'string' && first !== '') return first;
  if (typeof payload.url === 'string' && payload.url !== '') return payload.url;
  if (typeof payload.output?.url === 'string' && payload.output.url !== '') return payload.output.url;
  return null;
}

function isFinished(status: string): boolean {
  const normalised = status.toLowerCase();
  return normalised === 'completed' || normalised === 'succeeded' || normalised === 'success';
}

function isFailed(status: string): boolean {
  const normalised = status.toLowerCase();
  return normalised === 'failed' || normalised === 'error' || normalised === 'cancelled';
}

async function submit(input: GenerateVideoFromImageInput, model: string): Promise<string> {
  const response = await fetch(endpointUrl(model), {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      prompt: input.prompt,
      image_url: input.imageUrl,
      ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new AppError(502, `Muapi submit failed (${response.status}). ${detail}`, {
      retryable: response.status === 429 || response.status >= 500,
    });
  }

  const payload = (await response.json()) as MuapiJobPayload;
  const requestId = payload.request_id ?? payload.id;
  if (!requestId || typeof requestId !== 'string') {
    throw upstreamError('Muapi did not return a request id.');
  }
  return requestId;
}

async function poll(requestId: string, model: string): Promise<MuapiResultPayload> {
  const deadline = Date.now() + config.muapiTimeoutMs;

  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);

    const response = await fetch(endpointUrl(model, `/predictions/${encodeURIComponent(requestId)}/result`), {
      headers: { 'x-api-key': config.muapiApiKey },
    });

    // A single failed poll must not kill a long generation; only a run out of time does.
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) continue;
      const detail = (await response.text()).slice(0, 300);
      throw upstreamError(`Muapi polling failed (${response.status}). ${detail}`);
    }

    const payload = (await response.json()) as MuapiResultPayload;
    const status = String(payload.status ?? '').toLowerCase();
    if (isFinished(status)) return payload;
    if (isFailed(status)) {
      throw upstreamError(`Muapi generation failed: ${payload.error ?? 'unknown error'}`);
    }
  }

  throw new AppError(
    504,
    `Muapi generation timed out after ${Math.round(config.muapiTimeoutMs / 1000)}s (request ${requestId}).`,
    { retryable: false },
  );
}

async function download(sourceUrl: string, requestId: string): Promise<string> {
  const safeId = requestId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || String(Date.now());
  const target = path.join(paths.clips, `muapi-${safeId}.mp4`);

  const buffer = await withRetry(
    async () => {
      const response = await fetch(sourceUrl);
      if (!response.ok) {
        throw new AppError(502, `Muapi clip download failed (${response.status}).`, {
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      const data = Buffer.from(await response.arrayBuffer());
      if (data.byteLength < MIN_CLIP_BYTES) {
        throw new AppError(502, 'Muapi returned an incomplete clip.', { retryable: true });
      }
      return data;
    },
    { attempts: 3, baseDelayMs: 1_000, label: `Muapi download ${requestId}` },
  );

  const tempTarget = `${target}.part`;
  await fsp.writeFile(tempTarget, buffer);
  await fsp.rename(tempTarget, target);
  return target;
}

/**
 * Submit an image-to-video job, wait for the provider to finish, and save the MP4 in
 * `uploads/clips` so the existing FFmpeg render can use it like any other clip.
 */
export async function generateVideoFromImage(
  input: GenerateVideoFromImageInput,
): Promise<GeneratedVideo> {
  if (!muapiConfigured()) {
    throw unavailable('MUAPI_API_KEY is not configured. Add your Muapi key to backend/.env.');
  }

  const imageUrl = input.imageUrl.trim();
  if (!/^https?:\/\//i.test(imageUrl)) {
    throw badRequest('imageUrl must be a public http(s) URL.');
  }
  if (!input.prompt.trim()) {
    throw badRequest('prompt must not be empty.');
  }

  const model = config.muapiI2vModel;
  const requestId = await submit({ ...input, imageUrl, prompt: input.prompt.trim() }, model);
  const result = await poll(requestId, model);

  const sourceUrl = resultUrl(result);
  if (!sourceUrl) {
    throw upstreamError(`Muapi finished request ${requestId} without an output video URL.`);
  }

  const filePath = await download(sourceUrl, requestId);
  return { requestId, filePath, sourceUrl, model };
}
