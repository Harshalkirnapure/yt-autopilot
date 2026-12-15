import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { config } from '../config.js';
import { errorMessage, logger } from '../utils/logger.js';

/**
 * Cloudflare R2 keeps the generated media safe across host restarts: the free host disk is wiped on
 * every deploy/restart. The voiceover MP3 is stored after TTS, the custom thumbnail after it is
 * saved, the rendered MP4 and its caption sidecar after the render, and the upload downloads them
 * back before sending them to YouTube. After a successful upload the objects are deleted again.
 *
 * Every function is a no-op when R2 is not configured (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
 * R2_SECRET_ACCESS_KEY and R2_BUCKET all set), so local development and tests keep using disk only.
 */

let client: S3Client | null = null;

export function r2Configured(): boolean {
  return Boolean(config.r2AccountId && config.r2AccessKeyId && config.r2SecretAccessKey && config.r2Bucket);
}

function getClient(): S3Client {
  if (!client) {
    client = new S3Client({
      region: 'auto',
      endpoint: `https://${config.r2AccountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.r2AccessKeyId,
        secretAccessKey: config.r2SecretAccessKey,
      },
      // R2 accepts path-style requests on the account endpoint: /<bucket>/<key>.
      forcePathStyle: true,
    });
  }
  return client;
}

function objectKey(relative: string): string {
  const prefix = config.r2Prefix.replace(/^\/+|\/+$/g, '');
  return prefix ? `${prefix}/${relative}` : relative;
}

export const r2Keys = {
  audio: (videoId: string): string => objectKey(`audio/${videoId}.mp3`),
  video: (videoId: string): string => objectKey(`videos/${videoId}.mp4`),
  subtitle: (videoId: string): string => objectKey(`videos/${videoId}.srt`),
  thumbnail: (videoId: string, ext: string): string => objectKey(`thumbnails/${videoId}.${ext}`),
};

/** `png` or `jpg` (also `jpeg`); defaults to png when the path has no known extension. */
function thumbnailExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
  if (ext === 'jpg' || ext === 'jpeg') return 'jpg';
  return 'png';
}

async function putFile(localPath: string, key: string, contentType: string): Promise<void> {
  const stats = await fsp.stat(localPath);
  const stream = fs.createReadStream(localPath);
  try {
    await getClient().send(
      new PutObjectCommand({
        Bucket: config.r2Bucket,
        Key: key,
        Body: stream,
        ContentLength: stats.size,
        ContentType: contentType,
      }),
    );
  } finally {
    stream.destroy();
  }
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate.name === 'NoSuchKey' ||
    candidate.Code === 'NoSuchKey' ||
    candidate.$metadata?.httpStatusCode === 404
  );
}

/** Downloads one object to `localPath`. Returns false when the object does not exist in R2. */
async function getFile(key: string, localPath: string): Promise<boolean> {
  let body: unknown;
  try {
    const response = await getClient().send(
      new GetObjectCommand({ Bucket: config.r2Bucket, Key: key }),
    );
    body = response.Body;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
  if (!body) return false;

  await fsp.mkdir(path.dirname(localPath), { recursive: true });
  const partPath = `${localPath}.r2part-${Date.now()}`;
  try {
    await pipeline(body as Readable, fs.createWriteStream(partPath));
    await fsp.rename(partPath, localPath);
    return true;
  } catch (error) {
    await fsp.rm(partPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function removeFile(key: string): Promise<void> {
  await getClient().send(new DeleteObjectCommand({ Bucket: config.r2Bucket, Key: key }));
}

/* -------------------------------------------------------------------------- */
/* Pipeline hooks                                                              */
/* -------------------------------------------------------------------------- */

/** Best effort: a failed backup is logged and the pipeline continues with the local file. */
export async function storeAudioInR2(videoId: string, filePath: string): Promise<boolean> {
  if (!r2Configured()) return false;
  try {
    await putFile(filePath, r2Keys.audio(videoId), 'audio/mpeg');
    logger.info(`Stored voiceover MP3 in R2 for video ${videoId}.`);
    return true;
  } catch (error) {
    logger.warn(`Could not store the voiceover MP3 in R2 for video ${videoId}: ${errorMessage(error)}`);
    return false;
  }
}

/** Best effort: stores the rendered MP4 and its .srt caption sidecar. */
export async function storeRenderInR2(
  videoId: string,
  videoPath: string,
  subtitlePath?: string | null,
): Promise<boolean> {
  if (!r2Configured()) return false;
  try {
    await putFile(videoPath, r2Keys.video(videoId), 'video/mp4');
    if (subtitlePath && fs.existsSync(subtitlePath)) {
      await putFile(subtitlePath, r2Keys.subtitle(videoId), 'text/plain; charset=utf-8');
    }
    logger.info(`Stored rendered MP4 in R2 for video ${videoId}.`);
    return true;
  } catch (error) {
    logger.warn(`Could not store the rendered MP4 in R2 for video ${videoId}: ${errorMessage(error)}`);
    return false;
  }
}

/** Best effort: stores the custom thumbnail when it is saved. */
export async function storeThumbnailInR2(videoId: string, filePath: string): Promise<boolean> {
  if (!r2Configured()) return false;
  const ext = thumbnailExt(filePath);
  try {
    await putFile(filePath, r2Keys.thumbnail(videoId, ext), ext === 'jpg' ? 'image/jpeg' : 'image/png');
    logger.info(`Stored custom thumbnail in R2 for video ${videoId}.`);
    return true;
  } catch (error) {
    logger.warn(`Could not store the custom thumbnail in R2 for video ${videoId}: ${errorMessage(error)}`);
    return false;
  }
}

/** Puts the MP3 back on local disk when a restart removed it. */
export async function restoreAudioFromR2(videoId: string, localPath: string): Promise<boolean> {
  if (!r2Configured()) return false;
  if (fs.existsSync(localPath)) return true;
  try {
    const found = await getFile(r2Keys.audio(videoId), localPath);
    if (found) logger.info(`Restored voiceover MP3 from R2 for video ${videoId}.`);
    return found;
  } catch (error) {
    logger.warn(`Could not restore the voiceover MP3 from R2 for video ${videoId}: ${errorMessage(error)}`);
    return false;
  }
}

/** Before upload: downloads the MP4 from R2 to `localPath` when it is there. */
export async function restoreVideoFromR2(videoId: string, localPath: string): Promise<boolean> {
  if (!r2Configured()) return false;
  try {
    const found = await getFile(r2Keys.video(videoId), localPath);
    if (found) logger.info(`Downloaded rendered MP4 from R2 for upload of video ${videoId}.`);
    return found;
  } catch (error) {
    logger.warn(`Could not download the rendered MP4 from R2 for video ${videoId}: ${errorMessage(error)}`);
    return false;
  }
}

/** Before upload: downloads the caption sidecar from R2 when the local file is gone. */
export async function restoreSubtitleFromR2(videoId: string, localPath: string): Promise<boolean> {
  if (!r2Configured()) return false;
  if (fs.existsSync(localPath)) return true;
  try {
    return await getFile(r2Keys.subtitle(videoId), localPath);
  } catch (error) {
    logger.warn(`Could not download the caption file from R2 for video ${videoId}: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * Before upload: downloads the custom thumbnail from R2 back to local disk. Returns the local path
 * to use (the same extension, or the other one when only that copy exists). Null when no thumbnail
 * is available anywhere.
 */
export async function restoreThumbnailFromR2(
  videoId: string,
  localPath: string | null | undefined,
): Promise<string | null> {
  if (!localPath) return null;
  if (!r2Configured()) return fs.existsSync(localPath) ? localPath : null;

  const ext = thumbnailExt(localPath);
  const dir = path.dirname(localPath);
  const base = path.join(dir, videoId);
  const candidates =
    ext === 'png'
      ? [
          { key: r2Keys.thumbnail(videoId, 'png'), file: localPath },
          { key: r2Keys.thumbnail(videoId, 'jpg'), file: `${base}.jpg` },
        ]
      : [
          { key: r2Keys.thumbnail(videoId, 'jpg'), file: `${base}.jpg` },
          { key: r2Keys.thumbnail(videoId, 'png'), file: `${base}.png` },
        ];

  for (const candidate of candidates) {
    try {
      const found = await getFile(candidate.key, candidate.file);
      if (found) {
        logger.info(`Downloaded custom thumbnail from R2 for upload of video ${videoId}.`);
        return candidate.file;
      }
    } catch (error) {
      logger.warn(`Could not download the custom thumbnail from R2 for video ${videoId}: ${errorMessage(error)}`);
      break;
    }
  }

  return fs.existsSync(localPath) ? localPath : null;
}

/** After a successful upload: removes the MP3, MP4, caption sidecar and custom thumbnail from R2. */
export async function deleteMediaFromR2(videoId: string): Promise<void> {
  if (!r2Configured()) return;
  const keys = [
    r2Keys.video(videoId),
    r2Keys.audio(videoId),
    r2Keys.subtitle(videoId),
    r2Keys.thumbnail(videoId, 'png'),
    r2Keys.thumbnail(videoId, 'jpg'),
  ];
  const results = await Promise.allSettled(keys.map((key) => removeFile(key)));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    const reason = (failed[0] as PromiseRejectedResult).reason;
    logger.warn(`Could not delete all R2 objects for video ${videoId}: ${errorMessage(reason)}`);
  } else {
    logger.info(`Deleted the uploaded media from R2 for video ${videoId}.`);
  }
}
