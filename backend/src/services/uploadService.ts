import path from 'node:path';
import { paths } from '../config.js';
import { getStore } from '../db/index.js';
import type { VideoRow } from '../db/types.js';
import { badRequest, conflict, notFound, tooManyRequests, unauthorized } from '../utils/errors.js';
import { errorMessage, logger } from '../utils/logger.js';
import { alertOnCaptionFailureStreak, notifyAdmin } from './alerts.js';
import { logStep } from './jobLog.js';
import {
  uploadLimit,
  uploadToYouTube,
  type UploadDependencies,
  type UploadPrivacy,
  type UploadResult,
} from './youtube.js';

/**
 * One upload path for both POST /api/upload (manual) and the automatic private upload right after
 * a render. Both modes validate the video, claim the daily quota slot, call uploadToYouTube (which
 * owns R2, thumbnail and caption handling), write the outcome to the video row and log it.
 *
 * `mode: 'manual'` throws HTTP errors for the route to return. `mode: 'auto'` is best effort: it
 * logs a skip (no alert) when there is nothing to do, and alerts on a real failure without failing
 * the render. Public publishing is never done here; it stays behind approval and YT_AUDIT_PASSED.
 */

/** In-process guard so a double-click is rejected before it can reserve a quota slot. */
const uploadsInFlight = new Set<string>();

export type UploadMode = 'manual' | 'auto';

export interface UploadVideoOptions {
  videoId: string;
  privacyStatus: UploadPrivacy;
  mode?: UploadMode;
  /** Deliberate escape hatch: re-upload a video that already has a YouTube id (manual only). */
  replace?: boolean;
  /** Test seam: a ready-made YouTube client; production never passes it. */
  deps?: UploadDependencies;
}

export type UploadVideoOutcome =
  | { status: 'uploaded'; result: UploadResult; video: VideoRow }
  | { status: 'skipped'; level: 'info' | 'warning'; message: string }
  | { status: 'failed'; message: string };

type SkipLevel = 'info' | 'warning';

/** Manual mode throws the HTTP error; auto mode logs a skip line and returns. */
async function skipUpload(
  videoId: string,
  mode: UploadMode,
  level: SkipLevel,
  autoMessage: string,
  httpError: Error,
): Promise<UploadVideoOutcome> {
  if (mode === 'manual') throw httpError;
  await logStep(videoId, 'upload', level, autoMessage);
  return { status: 'skipped', level, message: autoMessage };
}

export async function uploadVideo(options: UploadVideoOptions): Promise<UploadVideoOutcome> {
  const { videoId, privacyStatus, mode = 'manual', replace = false, deps } = options;
  const store = getStore();
  let reservedAt: string | null = null;
  let uploaded = false;

  try {
    const video = await store.getVideo(videoId);
    if (!video) {
      return await skipUpload(
        videoId,
        mode,
        'info',
        `Auto-upload skipped: video ${videoId} not found.`,
        notFound(`Video ${videoId} not found.`),
      );
    }
    if (!video.video_path) {
      return await skipUpload(
        videoId,
        mode,
        'info',
        'Auto-upload skipped: the video has not been rendered.',
        badRequest('Render the MP4 before uploading.'),
      );
    }
    if (!video.seo_title) {
      return await skipUpload(
        videoId,
        mode,
        'warning',
        'Auto-upload skipped: the video has no SEO title.',
        badRequest('Generate SEO metadata before uploading.'),
      );
    }

    // A double-click or a retry after a timeout must never create a second YouTube video or spend
    // a second slot of the daily quota.
    if (video.youtube_video_id && !replace) {
      return await skipUpload(
        videoId,
        mode,
        'info',
        `Auto-upload skipped: already uploaded as ${video.youtube_video_id}.`,
        conflict(
          `This video is already uploaded as ${video.youtube_video_id}. Send "replace": true to upload it again as a new YouTube video.`,
        ),
      );
    }
    if (uploadsInFlight.has(videoId)) {
      return await skipUpload(
        videoId,
        mode,
        'info',
        'Auto-upload skipped: an upload is already in progress.',
        conflict('An upload for this video is already in progress. Wait for it to finish.'),
      );
    }

    // Auto mode skips quietly when the channel is not connected; manual mode lets the claim run
    // and gets the same error from uploadToYouTube, which also releases the reservation.
    if (mode === 'auto') {
      const tokens = await store.getTokens();
      if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
        return await skipUpload(
          videoId,
          mode,
          'info',
          'Auto-upload skipped: the YouTube channel is not connected.',
          unauthorized('The YouTube channel is not connected. Open /api/youtube/auth first.'),
        );
      }
    }

    uploadsInFlight.add(videoId);
    try {
      // Atomic claim: duplicate / in-flight / quota are decided in one store operation, so two
      // concurrent requests cannot both take the last quota slot.
      const claim = await store.claimUploadSlot(videoId, { limit: uploadLimit(), replace });
      if (claim.status === 'already_uploaded') {
        return await skipUpload(
          videoId,
          mode,
          'info',
          `Auto-upload skipped: already uploaded as ${claim.youtubeVideoId}.`,
          conflict(
            `This video is already uploaded as ${claim.youtubeVideoId}. Send "replace": true to upload it again as a new YouTube video.`,
          ),
        );
      }
      if (claim.status === 'in_progress') {
        return await skipUpload(
          videoId,
          mode,
          'info',
          'Auto-upload skipped: an upload is already in progress.',
          conflict(
            `An upload for this video is already in progress (started ${claim.since}). Wait for it to finish instead of retrying.`,
          ),
        );
      }
      if (claim.status === 'quota_exhausted') {
        return await skipUpload(
          videoId,
          mode,
          'warning',
          'Auto-upload skipped: the YouTube upload quota guard is full.',
          tooManyRequests(
            `YouTube upload quota guard reached (${claim.used}/${claim.limit} uploads in the last 24h). Try again after the quota resets.`,
          ),
        );
      }
      reservedAt = claim.reservedAt;

      // R2 download, thumbnail and caption handling all live inside uploadToYouTube.
      const result = await uploadToYouTube(
        {
          videoId,
          filePath: video.video_path,
          title: video.seo_title,
          description: video.seo_description ?? '',
          tags: video.seo_tags ?? [],
          privacyStatus,
          thumbnailPath: video.thumbnail_path,
          // Written by the render from the same cues as the burned captions.
          subtitlePath: path.join(paths.videos, `${videoId}.srt`),
          quotaClaimed: true,
        },
        deps,
      );
      uploaded = true;

      const updated = await store.updateVideo(videoId, {
        youtube_video_id: result.youtubeVideoId,
        privacy_status: result.privacyStatus,
        status: 'uploaded',
        uploaded_at: new Date().toISOString(),
        error: null,
        // Kept on the row: a caption track that silently stops uploading must be visible later, in
        // the API and the review step, not only in this process's log.
        captions_uploaded: result.captionsUploaded,
        caption_error: result.captionError,
      });

      if (mode === 'auto') {
        await logStep(
          videoId,
          'upload',
          'success',
          `Auto-uploaded as private right after render: ${result.url}` +
            `${result.thumbnailApplied ? ' (thumbnail set)' : ''}` +
            `${result.captionsUploaded ? ' (caption track uploaded)' : ''}.`,
        );
      } else {
        const disclosure = result.syntheticMediaDisclosed
          ? 'Altered/synthetic media disclosed to YouTube.'
          : 'WARNING: YT_DISCLOSE_SYNTHETIC_MEDIA is off, so no altered/synthetic disclosure was sent.';
        await logStep(
          videoId,
          'upload',
          'success',
          `Uploaded as ${result.privacyStatus}: ${result.url}${result.thumbnailApplied ? ' (thumbnail set)' : ''}` +
            `${result.captionsUploaded ? ' (caption track uploaded)' : ''}. ${disclosure}`,
        );
      }

      if (!result.captionsUploaded) {
        await logStep(
          videoId,
          'caption',
          'warning',
          `Caption track not uploaded: ${result.captionError ?? 'unknown error'}`,
        );
        // Best effort: an alert must never turn a successful upload into a failed request.
        const streak = await store.captionFailureStreak();
        await alertOnCaptionFailureStreak(streak, result.captionError).catch((alertError: unknown) =>
          logger.warn(`Could not raise the caption failure alert: ${errorMessage(alertError)}`),
        );
      }

      return { status: 'uploaded', result, video: updated };
    } catch (error) {
      // Give the quota slot back only when no YouTube video was created: a failed insert must not
      // burn one of the day's uploads, and a successful one must never be forgotten.
      if (reservedAt && !uploaded) {
        await store
          .releaseUploadSlot(videoId, reservedAt)
          .catch((releaseError: unknown) =>
            logger.warn(`Could not release the upload quota slot for ${videoId}: ${errorMessage(releaseError)}`),
          );
      }
      throw error;
    } finally {
      uploadsInFlight.delete(videoId);
    }
  } catch (error) {
    if (mode === 'manual') throw error;
    const message = errorMessage(error);
    await logStep(videoId, 'upload', 'failed', `Auto-upload after render failed: ${message}`);
    await notifyAdmin(`Auto-upload after render failed for video ${videoId}: ${message}`, 'error');
    logger.warn(`Auto-upload after render failed for video ${videoId}: ${message}`);
    return { status: 'failed', message };
  }
}
