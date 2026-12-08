import type { FastifyInstance } from 'fastify';
import { authRoutes } from './auth.js';
import { healthRoutes } from './health.js';
import { renderRoutes } from './render.js';
import { scriptRoutes } from './script.js';
import { seoRoutes } from './seo.js';
import { thumbnailRoutes } from './thumbnail.js';
import { topicRoutes } from './topics.js';
import { ttsRoutes } from './tts.js';
import { uploadRoutes } from './upload.js';
import { videoRoutes } from './videos.js';
import type { RenderFn } from '../services/renderService.js';
import type { UploadDependencies } from '../services/youtube.js';

export interface RouteOptions {
  /** Test seam forwarded to POST /api/upload; see UploadRouteOptions. */
  uploadDependencies?: UploadDependencies;
  /** Test seam forwarded to the publish route; see UploadRouteOptions. */
  setPrivacy?: (youtubeVideoId: string, privacyStatus: 'public' | 'unlisted') => Promise<void>;
  /** Test seam forwarded to POST /api/render; see RenderFn. */
  render?: RenderFn;
}

export async function registerRoutes(app: FastifyInstance, options: RouteOptions = {}): Promise<void> {
  await app.register(authRoutes);
  await app.register(healthRoutes);
  await app.register(topicRoutes);
  await app.register(videoRoutes);
  await app.register(scriptRoutes);
  await app.register(ttsRoutes);
  await app.register(seoRoutes);
  await app.register(thumbnailRoutes);
  await app.register(renderRoutes, { render: options.render });
  await app.register(uploadRoutes, {
    uploadDependencies: options.uploadDependencies,
    setPrivacy: options.setPrivacy,
  });
}
