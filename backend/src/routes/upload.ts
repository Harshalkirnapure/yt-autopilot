import type { FastifyInstance } from 'fastify';
import { auditActor } from '../auth.js';
import { config } from '../config.js';
import { getStore } from '../db/index.js';
import { logStep } from '../services/jobLog.js';
import { uploadVideo } from '../services/uploadService.js';
import {
  buildAuthUrl,
  handleOAuthCallback,
  setVideoPrivacy,
  uploadQuota,
  youtubeConfigured,
  type UploadDependencies,
  type UploadPrivacy,
} from '../services/youtube.js';
import { badRequest, forbidden, notFound } from '../utils/errors.js';
import { errorMessage, logger } from '../utils/logger.js';
import { serializeVideo } from '../utils/urls.js';
import { optionalBoolean, optionalEnum, requireString } from '../utils/validate.js';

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

    const outcome = await uploadVideo({
      videoId,
      privacyStatus,
      mode: 'manual',
      replace,
      deps: uploadDependencies,
    });
    if (outcome.status !== 'uploaded') {
      // Manual mode throws instead of returning a skip or failure.
      throw new Error(outcome.message);
    }

    const { result, video: updated } = outcome;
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
