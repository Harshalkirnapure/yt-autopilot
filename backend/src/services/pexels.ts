import { createWriteStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config, paths } from '../config.js';
import { AppError, unavailable, upstreamError } from '../utils/errors.js';
import { withRetry } from '../utils/retry.js';

export interface PexelsVideoFile {
  id: number;
  quality: string;
  file_type: string;
  width: number | null;
  height: number | null;
  link: string;
  fps?: number | null;
}

export interface PexelsVideo {
  id: number;
  duration: number;
  video_files: PexelsVideoFile[];
}

interface SearchPayload {
  videos?: PexelsVideo[];
}

export interface PexelsPhoto {
  /** Pexels photo id, used only for logging and the clip ledger. */
  id: number;
  /** Landscape image URL large enough for 1920x1080 after a crop. */
  url: string;
}

interface PhotoSearchPayload {
  photos?: Array<{
    id?: number;
    src?: { large2x?: string; large?: string; landscape?: string; original?: string };
  }>;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
/** Cached clips must be at least this large; smaller files are treated as truncated downloads. */
const MIN_CLIP_BYTES = 200_000;
const cache = new Map<string, { expiresAt: number; videos: PexelsVideo[] }>();

function scoreFile(file: PexelsVideoFile): number {
  const width = file.width ?? 0;
  const height = file.height ?? 0;
  let score = 0;
  if (width >= 1920) score += 20 - Math.abs(width - 1920) / 100;
  else if (width >= 1280) score += 10;
  if (height > 1080) score -= (height - 1080) / 10;
  if (height >= 720) score += 4;
  if (file.quality === 'hd') score += 5;
  return score;
}

export function pickBestFile(video: PexelsVideo): PexelsVideoFile | null {
  const files = (video.video_files ?? []).filter(
    (file) => file && file.file_type === 'video/mp4' && typeof file.link === 'string' && (file.width ?? 0) > 0,
  );
  if (files.length === 0) return null;
  return [...files].sort((a, b) => scoreFile(b) - scoreFile(a))[0] ?? null;
}

export async function searchPexelsVideos(query: string, perPage = 10): Promise<PexelsVideo[]> {
  if (!config.pexelsApiKey) {
    throw unavailable('PEXELS_API_KEY is not configured. Add a free Pexels API key to backend/.env.');
  }

  const trimmed = query.trim() || 'abstract background';
  const cacheKey = `${trimmed.toLowerCase()}|${perPage}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.videos;

  const url = new URL('https://api.pexels.com/videos/search');
  url.searchParams.set('query', trimmed);
  url.searchParams.set('per_page', String(Math.min(Math.max(perPage, 3), 20)));
  url.searchParams.set('orientation', 'landscape');
  url.searchParams.set('size', 'medium');

  // The HTTP check lives inside the retry so 429/5xx responses are retried too; fetch itself
  // only rejects on transport failures.
  const payload = await withRetry<SearchPayload>(
    async () => {
      const response = await fetch(url, {
        headers: { Authorization: config.pexelsApiKey },
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        throw new AppError(
          response.status === 401 ? 401 : 502,
          `Pexels search failed (${response.status}). ${detail}`,
          { retryable: response.status === 429 || response.status >= 500 },
        );
      }
      return (await response.json()) as SearchPayload;
    },
    { attempts: 3, baseDelayMs: 700, label: `Pexels search "${trimmed}"` },
  );

  const videos = (payload.videos ?? []).filter(
    (video) => video && typeof video.id === 'number' && video.duration >= 3 && pickBestFile(video) !== null,
  );

  cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, videos });
  return videos;
}

/**
 * One landscape still for the AI image-to-video path (`CLIP_SOURCE=muapi`). The still is the first
 * frame; Muapi animates it. Returns null when nothing usable comes back, so the caller can try the
 * next keyword.
 */
export async function searchPexelsPhoto(query: string): Promise<PexelsPhoto | null> {
  if (!config.pexelsApiKey) {
    throw unavailable('PEXELS_API_KEY is not configured. Add a free Pexels API key to backend/.env.');
  }

  const trimmed = query.trim() || 'abstract background';
  const url = new URL('https://api.pexels.com/v1/search');
  url.searchParams.set('query', trimmed);
  url.searchParams.set('per_page', '5');
  url.searchParams.set('orientation', 'landscape');

  const payload = await withRetry<PhotoSearchPayload>(
    async () => {
      const response = await fetch(url, { headers: { Authorization: config.pexelsApiKey } });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        throw new AppError(
          response.status === 401 ? 401 : 502,
          `Pexels photo search failed (${response.status}). ${detail}`,
          { retryable: response.status === 429 || response.status >= 500 },
        );
      }
      return (await response.json()) as PhotoSearchPayload;
    },
    { attempts: 3, baseDelayMs: 700, label: `Pexels photo search "${trimmed}"` },
  );

  for (const photo of payload.photos ?? []) {
    const link = photo?.src?.large2x ?? photo?.src?.landscape ?? photo?.src?.large ?? photo?.src?.original;
    if (typeof photo?.id === 'number' && typeof link === 'string' && link.startsWith('https://')) {
      return { id: photo.id, url: link };
    }
  }
  return null;
}

export async function downloadClip(video: PexelsVideo): Promise<string> {
  const file = pickBestFile(video);
  if (!file) throw upstreamError(`Pexels clip ${video.id} has no downloadable MP4 file.`);

  const target = path.join(paths.clips, `${video.id}.mp4`);
  const cached = await fsp.stat(target).catch(() => null);
  if (cached && cached.size >= MIN_CLIP_BYTES) return target;
  if (cached) await fsp.rm(target, { force: true });

  const tempTarget = `${target}.part`;

  // Streamed to disk on purpose: buffering a whole 1080p clip in memory kills a small host.
  await withRetry(
    async () => {
      const response = await fetch(file.link);
      if (!response.ok || !response.body) {
        throw new AppError(502, `Pexels clip download failed (${response.status}).`, {
          retryable: response.status >= 500 || response.status === 429,
        });
      }
      await fsp.rm(tempTarget, { force: true });
      await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(tempTarget));
      const written = await fsp.stat(tempTarget).catch(() => null);
      if (!written || written.size < MIN_CLIP_BYTES) {
        throw new AppError(502, 'Pexels returned an incomplete clip.', { retryable: true });
      }
    },
    { attempts: 3, baseDelayMs: 1000, label: `Pexels download ${video.id}` },
  );

  await fsp.rename(tempTarget, target);
  return target;
}
