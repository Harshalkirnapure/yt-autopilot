import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { auditActor } from '../auth.js';
import { config, paths } from '../config.js';
import { getStore } from '../db/index.js';
import { alertOnCaptionFailureStreak } from '../services/alerts.js';
import { logStep } from '../services/jobLog.js';
import {
  buildAuthUrl,
  handleOAuthCallback,
  setVideoPrivacy,
  uploadLimit,
  uploadQuota,
  uploadToYouTube,
  youtubeConfigured,
  type UploadDependencies,
  type UploadPrivacy,
} from '../services/youtube.js';
import { badRequest, conflict, forbidden, notFound, tooManyRequests } from '../utils/errors.js';
import { errorMessage, logger } from '../utils/logger.js';
import { serializeVideo } from '../utils/urls.js';
import { optionalBoolean, optionalEnum, requireString } from '../utils/validate.js';

/** In-process guard so a double-click is rejected before it can reserve a quota slot. */
const uploadsInFlight = new Set<string>();

export interface UploadRouteOptions {
  /**
   * Test seam: a ready-made YouTube client for the upload, so a route-level test can drive
   * POST /api/upload without a channel. Production never sets it, so the route keeps using the
   * stored-token client.
   */
  uploadDependencies?: UploadDependencies;
  /**
   * Test seam for POST /api/youtube/publish/:videoId, so the publish/revert audit line can be
   * exercised without a connected channel. Production never sets it.
   */
  setPrivacy?: (youtubeVideoId: string, privacyStatus: 'public' | 'unlisted') => Promise<void>;
}

export async function uploadRoutes(
  app: FastifyInstance,
  options: UploadRouteOptions = {},
): Promise<void> {
  const uploadDependencies = options.uploadDependencies ?? {};
  const setPrivacy = options.setPrivacy ?? setVideoPrivacy;

  app.get('/api/youtube/auth', async (request, reply) => {
    const url = await buildAuthUrl();
    const query = request.query as { redirect?: string };
    if (query.redirect === '1' || query.redirect === 'true') {
      return reply.redirect(url);
    }
    return { url };
  });

  app.get('/api/youtube/callback', async (request, reply) => {
    const query = request.query as { code?: string; error?: string };

    if (query.error) {
      // Without this line a refused consent screen leaves no trace: Google redirects back with
      // `error=` instead of `code=` and nothing is stored.
      const message = `YouTube connection was refused by Google: ${query.error}`;
      logger.warn(message);
      await logStep(null, 'youtube', 'failed', message);
      return reply.redirect(`/?youtube=error&reason=${encodeURIComponent(query.error)}`);
    }
    if (!query.code) {
      return reply.code(400).send({ error: 'Missing OAuth authorization code.' });
    }

    try {
      const result = await handleOAuthCallback(query.code);
      await logStep(
        null,
        'youtube',
        'success',
        `YouTube channel connected${result.channelId ? ` (${result.channelId})` : ''}.`,
      );
      return reply.redirect('/?youtube=connected');
    } catch (error) {
      const message = errorMessage(error);
      logger.error(`YouTube OAuth callback failed: ${message}`);
      await logStep(null, 'youtube', 'failed', message);
      return reply.redirect(`/?youtube=error&reason=${encodeURIComponent(message)}`);
    }
  });

  app.get('/api/youtube/status', async () => {
    const tokens = await getStore().getTokens();
    return {
      configured: youtubeConfigured(),
      connected: Boolean(tokens?.refresh_token || tokens?.access_token),
      channelId: tokens?.channel_id ?? null,
      auditPassed: config.ytAuditPassed,
      // Shown in the review step: has every upload declared altered/synthetic content?
      syntheticMediaDisclosure: config.ytDiscloseSyntheticMedia,
      redirectUri: config.ytRedirectUri,
      quota: await uploadQuota(),
    };
  });

  app.post('/api/upload', async (request) => {
    const body = request.body;
    const videoId = requireString(body, 'videoId', { maxLength: 64, label: 'videoId' });
    // Compliance: nothing is published here. Public visibility is a separate, audited step.
    const privacyStatus: UploadPrivacy =
      optionalEnum<UploadPrivacy>(body, 'privacyStatus', ['private', 'unlisted']) ?? 'private';
    const confirmed = optionalBoolean(body, 'confirm');
    if (confirmed !== true) throw badRequest('Set "confirm": true to confirm the upload.');
    // Deliberate escape hatch: re-upload a video that already has a YouTube id.
    const replace = optionalBoolean(body, 'replace') ?? false;

    const store = getStore();
    const video = await store.getVideo(videoId);
    if (!video) throw notFound(`Video ${videoId} not found.`);
    if (!video.video_path) throw badRequest('Render the MP4 before uploading.');
    if (!video.seo_title) throw badRequest('Generate SEO metadata before uploading.');

    // A double-click or a retry after a timeout must never create a second YouTube video or spend
    // a second slot of the daily quota.
    if (video.youtube_video_id && !replace) {
      throw conflict(
        `This video is already uploaded as ${video.youtube_video_id}. Send "replace": true to upload it again as a new YouTube video.`,
      );
    }
    if (uploadsInFlight.has(videoId)) {
      throw conflict('An upload for this video is already in progress. Wait for it to finish.');
    }

    uploadsInFlight.add(videoId);
    let reservedAt: string | null = null;
    let uploaded = false;

    try {
      // Atomic claim: duplicate / in-flight / quota are decided in one store operation, so two
      // concurrent requests cannot both take the last quota slot.
      const claim = await store.claimUploadSlot(videoId, { limit: uploadLimit(), replace });
      if (claim.status === 'already_uploaded') {
        throw conflict(
          `This video is already uploaded as ${claim.youtubeVideoId}. Send "replace": true to upload it again as a new YouTube video.`,
        );
      }
      if (claim.status === 'in_progress') {
        throw conflict(
          `An upload for this video is already in progress (started ${claim.since}). Wait for it to finish instead of retrying.`,
        );
      }
      if (claim.status === 'quota_exhausted') {
        throw tooManyRequests(
          `YouTube upload quota guard reached (${claim.used}/${claim.limit} uploads in the last 24h). Try again after the quota resets.`,
        );
      }
      reservedAt = claim.reservedAt;

      const result = await uploadToYouTube({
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
      }, uploadDependencies);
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

      return {
        youtubeVideoId: result.youtubeVideoId,
        privacyStatus: result.privacyStatus,
        url: result.url,
        thumbnailApplied: result.thumbnailApplied,
        captionsUploaded: result.captionsUploaded,
        captionError: result.captionError,
        syntheticMediaDisclosure: result.syntheticMediaDisclosed,
        video: serializeVideo(updated),
        approvalRequired: true,
      };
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
  });

  app.post('/api/youtube/publish/:videoId', async (request) => {
    const { videoId } = request.params as { videoId: string };
    const confirmed = optionalBoolean(request.body, 'confirm');
    const privacyStatus =
      optionalEnum<'public' | 'unlisted'>(request.body, 'privacyStatus', ['public', 'unlisted']) ?? 'public';

    if (confirmed !== true) throw badRequest('Set "confirm": true to publish.');

    const store = getStore();
    const video = await store.getVideo(videoId);
    if (!video) throw notFound(`Video ${videoId} not found.`);
    if (!video.youtube_video_id) throw badRequest('Upload the video before publishing it.');
    if (!video.approved_at) {
      throw forbidden('A human must approve this video before it can be published.');
    }
    if (!config.ytAuditPassed) {
      throw forbidden(
        'The YouTube compliance audit has not been passed. Keep uploads private or unlisted and set YT_AUDIT_PASSED=true only after Google approves the app.',
      );
    }

    // Resolved before the privacy change: an unattributable request must fail before it acts.
    const who = auditActor(request);

    await setPrivacy(video.youtube_video_id, privacyStatus);
    const updated = await store.updateVideo(videoId, {
      privacy_status: privacyStatus,
      status: privacyStatus === 'public' ? 'published' : 'uploaded',
    });

    // Public is a publication; anything less public is a revert (YouTube "made for kids" aside, the
    // only way back off a public video is another privacy change). Both are appended, never edited.
    const action = privacyStatus === 'public' ? 'publish' : 'revert';
    await store.recordAudit({
      videoId,
      action,
      actor: who.actor,
      actorSession: who.actorSession,
      actorIp: who.actorIp,
      youtubeVideoId: video.youtube_video_id,
      privacyStatus,
      note: `Privacy set to ${privacyStatus}.`,
    });

    await logStep(videoId, 'publish', 'success', `Privacy set to ${privacyStatus}.`);
    return { privacyStatus, video: serializeVideo(updated) };
  });
}
