import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseEncryptionKey } from './utils/tokenCipher.js';

/** backend/ directory, both when running from src (tsx) and from dist (node). */
const backendRoot = path.resolve(import.meta.dirname, '..');

const uploadsRoot = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.resolve(backendRoot, '..', 'uploads');

/**
 * The studio is a Vite app, so only a build is servable. `frontend/index.html` is the Vite *entry*
 * document: its module entry is `/src/main.jsx`, which is JSX and cannot be executed by a browser.
 * Serving that source folder would therefore look like a blank page, so the build state is tracked
 * explicitly and reported instead (`frontend.ready`).
 */
const frontendSourceDir = path.resolve(backendRoot, '..', 'frontend');
const frontendDir = process.env.FRONTEND_DIR
  ? path.resolve(process.env.FRONTEND_DIR)
  : path.join(frontendSourceDir, 'dist');

export const frontend = {
  /** What Fastify serves when `ready`: FRONTEND_DIR, else the Vite build output. */
  dir: frontendDir,
  /** Where the build comes from; only used to say how to produce it. */
  sourceDir: frontendSourceDir,
  /** `index.html` is present, i.e. there is a page a browser can actually run. */
  ready: fs.existsSync(path.join(frontendDir, 'index.html')),
} as const;

export const paths = {
  backend: backendRoot,
  frontend: frontendDir,
  uploads: uploadsRoot,
  audio: path.join(uploadsRoot, 'audio'),
  clips: path.join(uploadsRoot, 'clips'),
  videos: path.join(uploadsRoot, 'videos'),
  thumbnails: path.join(uploadsRoot, 'thumbnails'),
  temp: path.join(uploadsRoot, 'temp'),
} as const;

// Only the media folders are created here on purpose: conjuring an empty frontend/dist would hide a
// missing build behind a directory that still has no index.html.
for (const dir of [paths.uploads, paths.audio, paths.clips, paths.videos, paths.thumbnails, paths.temp]) {
  fs.mkdirSync(dir, { recursive: true });
}

function envString(name: string, fallback = ''): string {
  const value = process.env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function envNumber(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') return fallback;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

const apiTokenFile = path.join(backendRoot, '.api-token');

/**
 * There is no unauthenticated mode: without API_TOKEN a random token is generated once and
 * kept in a gitignored file, so restarts don't invalidate sessions and nothing is exposed.
 */
function resolveApiToken(): { token: string; source: 'env' | 'file' } {
  const fromEnv = envString('API_TOKEN');
  if (fromEnv) return { token: fromEnv, source: 'env' };

  try {
    const existing = fs.readFileSync(apiTokenFile, 'utf8').trim();
    if (existing.length >= 32) return { token: existing, source: 'file' };
  } catch {
    /* first run: no token file yet */
  }

  const token = randomBytes(24).toString('hex');
  fs.writeFileSync(apiTokenFile, `${token}\n`, { mode: 0o600 });
  return { token, source: 'file' };
}

const apiToken = resolveApiToken();

const approverName = envString('APPROVER_NAME', process.env.USERNAME ?? process.env.USER ?? 'owner');

export interface ApproverCredential {
  /** Immutable display name recorded when this token approves or publishes. */
  name: string;
  /** The credential itself (sent as `Authorization: Bearer` or pasted at sign-in). */
  token: string;
}

/**
 * `APPROVER_TOKENS="priya=<token>,raj=<token>"`: one credential per person, because a single shared
 * token can only ever name one approver. Names must be unique and must differ from `APPROVER_NAME`
 * (which is the operator identity behind `API_TOKEN`), otherwise two people would share a name and
 * the audit trail would be ambiguous. Tokens shorter than 16 characters are rejected: a weak
 * credential is not an identity. Malformed input throws at startup rather than at first use.
 */
export function parseApproverTokens(raw: string, primaryName = ''): ApproverCredential[] {
  const credentials: ApproverCredential[] = [];
  const taken = new Set(primaryName.trim().toLowerCase() ? [primaryName.trim().toLowerCase()] : []);

  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (trimmed === '') continue;

    const separator = trimmed.indexOf('=');
    if (separator <= 0) {
      throw new Error(`APPROVER_TOKENS entry "${trimmed}" must look like name=token.`);
    }

    const name = trimmed.slice(0, separator).trim();
    const token = trimmed.slice(separator + 1).trim();
    if (name === '') {
      throw new Error('APPROVER_TOKENS: every entry needs a name, as name=token.');
    }
    if (token.length < 16) {
      throw new Error(`APPROVER_TOKENS: the token for "${name}" must be at least 16 characters.`);
    }

    const key = name.toLowerCase();
    if (taken.has(key)) {
      throw new Error(
        `APPROVER_TOKENS: "${name}" is configured twice (or matches APPROVER_NAME), so two people would share one recorded name.`,
      );
    }
    taken.add(key);
    credentials.push({ name, token });
  }

  return credentials;
}

const port = envNumber('PORT', 3000);
const publicBaseUrl = envString('PUBLIC_BASE_URL', `http://localhost:${port}`);

export const config = {
  nodeEnv: envString('NODE_ENV', 'development'),
  port,
  // Loopback by default: the API is a single-user studio, not a network service.
  host: envString('HOST', '127.0.0.1'),
  publicBaseUrl,

  // Access control
  apiToken: apiToken.token,
  apiTokenSource: apiToken.source,
  apiTokenFile,
  // Identity recorded for the shared API_TOKEN. Per-person tokens are `approverTokens` below.
  approverName,
  approverTokens: parseApproverTokens(envString('APPROVER_TOKENS'), approverName),

  // Persistence
  // Cloudflare R2 (S3-compatible) keeps the generated MP3/MP4 safe across host restarts.
  r2AccountId: envString('R2_ACCOUNT_ID'),
  r2AccessKeyId: envString('R2_ACCESS_KEY_ID'),
  r2SecretAccessKey: envString('R2_SECRET_ACCESS_KEY'),
  r2Bucket: envString('R2_BUCKET'),
  r2Prefix: envString('R2_PREFIX', 'yt-autopilot'),
  databaseUrl: envString('DATABASE_URL'),
  mongoUrl: envString('MONGODB_URI'),
  databaseSsl: envBool('DATABASE_SSL', false),
  // Encrypts the YouTube OAuth access/refresh tokens in `oauth_tokens` (required in production).
  tokenEncryptionKey: envString('TOKEN_ENCRYPTION_KEY'),
  redisUrl: envString('REDIS_URL'),
  runWorker: envBool('RUN_WORKER', true),

  // AI
  geminiApiKey: envString('GEMINI_API_KEY'),
  // 2.5 Flash is retired for new API keys (404), so the default is the current Flash model.
  geminiModel: envString('GEMINI_MODEL', 'gemini-3.5-flash'),
  geminiBaseUrl: envString('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com'),

  // Text to speech
  ttsProvider: envString('TTS_PROVIDER', 'edge').toLowerCase(),
  googleTtsKey: envString('GOOGLE_TTS_KEY'),
  googleTtsVoice: envString('GOOGLE_TTS_VOICE'),
  defaultVoice: envString('TTS_VOICE', 'en-IN-NeerjaNeural'),
  ttsRate: envString('TTS_RATE', '+0%'),
  // Gemini TTS fallback (same GEMINI_API_KEY); returns PCM that FFmpeg converts to MP3.
  geminiTtsModel: envString('GEMINI_TTS_MODEL', 'gemini-2.5-flash-preview-tts'),
  geminiTtsVoice: envString('GEMINI_TTS_VOICE', 'Kore'),

  // Visuals
  pexelsApiKey: envString('PEXELS_API_KEY'),
  // Image-to-video generation (Muapi.ai, ported from Open-Higgsfield-AI)
  muapiApiKey: envString('MUAPI_API_KEY'),
  muapiBaseUrl: envString('MUAPI_BASE_URL', 'https://api.muapi.ai'),
  muapiI2vModel: envString('MUAPI_I2V_MODEL', 'veo3.1-fast-image-to-video'),
  muapiTimeoutMs: envNumber('MUAPI_TIMEOUT_MS', 15 * 60 * 1000),
  // Which visual source the render uses: "pexels" (stock clips) or "muapi" (AI image-to-video).
  clipSource: envString('CLIP_SOURCE', 'pexels').toLowerCase(),

  // YouTube
  ytClientId: envString('YT_CLIENT_ID'),
  ytClientSecret: envString('YT_CLIENT_SECRET'),
  ytRedirectUri: envString('YT_REDIRECT_URI', `${publicBaseUrl}/api/youtube/callback`),
  ytAuditPassed: envBool('YT_AUDIT_PASSED', false),
  // The narration is synthesised and the visuals are assembled, so YouTube's altered/synthetic
  // disclosure (status.containsSyntheticMedia) is on unless explicitly turned off.
  ytDiscloseSyntheticMedia: envBool('YT_DISCLOSE_SYNTHETIC_MEDIA', true),
  ytCategoryId: envString('YT_CATEGORY_ID', '22'),
  // BCP-47 code of the uploaded caption track (the narration is English unless you change TTS).
  ytCaptionLanguage: envString('YT_CAPTION_LANGUAGE', 'en'),
  // Consecutive uploads without a caption track before the admin is alerted (and on each multiple).
  captionFailureAlertThreshold: envNumber('CAPTION_FAILURE_ALERT_THRESHOLD', 3),
  maxUploadsPerDay: envNumber('MAX_UPLOADS_PER_DAY', 6),
  // Upload every rendered video to YouTube as private straight after the render finishes, so a
  // host restart/deploy cannot lose it. Public publishing still needs approval and the audit flag.
  autoUploadPrivate: envBool('AUTO_UPLOAD_PRIVATE', true),

  // Admin alerts
  telegramBotToken: envString('TELEGRAM_BOT_TOKEN'),
  telegramChatId: envString('TELEGRAM_CHAT_ID'),

  // Scheduler
  schedulerEnabled: envBool('SCHEDULER_ENABLED', false),
  cronSchedule: envString('CRON_SCHEDULE', '0 18 * * *'),
  cronTimezone: envString('CRON_TIMEZONE', 'Asia/Kolkata'),
  // A boot with no run inside this window is treated as a missed schedule (see catchUpScheduledRun).
  catchUpAfterHours: envNumber('PIPELINE_CATCH_UP_HOURS', 24),
  // A run only closes its ledger row when it finishes (minutes, not hours; the render it enqueues is
  // tracked separately), so a row still `running` after this long belongs to a dead process.
  pipelineStaleRunMs: envNumber('PIPELINE_STALE_RUN_MINUTES', 120) * 60 * 1000,
  // A channel with no completed run for this long has silently stopped (cron dead, process down,
  // every run failing) and the status chip turns red (PIPELINE_SILENT_HOURS, default 30).
  pipelineSilentMs: envNumber('PIPELINE_SILENT_HOURS', 30) * 60 * 60 * 1000,
  defaultNiche: envString('DEFAULT_NICHE', 'personal finance'),
  defaultAudience: envString('DEFAULT_AUDIENCE', 'young professionals in India'),
  defaultLanguage: envString('DEFAULT_LANGUAGE', 'English (India), conversational'),
  defaultScriptLength: envNumber('DEFAULT_SCRIPT_LENGTH', 700),

  // Media
  ffmpegPath: envString('FFMPEG_PATH'),
  ffprobePath: envString('FFPROBE_PATH'),
  renderTimeoutMs: envNumber('RENDER_TIMEOUT_MS', 30 * 60 * 1000),
  /** x264 thread cap: a small host (Render free has 512 MB) is killed by the default thread count. */
  ffmpegThreads: Math.max(1, envNumber('FFMPEG_THREADS', 1)),
  /**
   * Output frame for rendered videos. The 1080p/30/veryfast default is slow on a 0.1-CPU host
   * (~2-3 min per clip); 720p at 24 fps with a faster preset cuts the render by about 3x.
   */
  renderHeight: Math.min(1080, Math.max(360, Math.round(envNumber('RENDER_HEIGHT', 1080) / 2) * 2)),
  renderFps: Math.min(60, Math.max(15, Math.round(envNumber('RENDER_FPS', 30)))),
  renderPreset: envString('RENDER_PRESET', 'veryfast'),
  renderCrf: envString('RENDER_CRF', '20'),
  maxUploadsPerDayHardLimit: 6,
} as const;

/**
 * Production must never fall back to the in-memory store. It loses every draft, log and approval on
 * restart, and its topic/clip dedupe ledgers reset, so the same topic and footage could be published
 * again. Development and tests keep the in-memory convenience; production has to fail loudly.
 */
export function assertProductionStoreConfig(input: { nodeEnv: string; databaseUrl: string }): void {
  const isProduction = input.nodeEnv.trim().toLowerCase() === 'production';
  if (!isProduction || input.databaseUrl.trim() !== '') return;

  throw new Error(
    'Refusing to start: NODE_ENV=production requires DATABASE_URL or MONGODB_URI. ' +
      'The in-memory store is development-only and would lose every video, log and approval on restart, ' +
      'while resetting the topic and clip dedupe ledgers. Set DATABASE_URL or MONGODB_URI (see backend/.env.example) ' +
      'or unset NODE_ENV to run in development.',
  );
}

let cachedTokenKey: Buffer | null | undefined;

/**
 * The AES-256-GCM key for the stored OAuth tokens, or null when none is configured (development and
 * tests). Parsed once; a malformed key throws here with the expected format.
 */
export function tokenEncryptionKey(): Buffer | null {
  if (cachedTokenKey === undefined) {
    const raw = config.tokenEncryptionKey.trim();
    cachedTokenKey = raw === '' ? null : parseEncryptionKey(raw);
  }
  return cachedTokenKey;
}

/**
 * Production must not keep refresh tokens in plaintext: one database dump or backup would hand over
 * permanent access to the channel. Elsewhere the key is optional so local runs need no setup, but a
 * key that is present must be usable.
 */
export function assertTokenEncryptionConfig(input: {
  nodeEnv: string;
  tokenEncryptionKey: string;
}): void {
  const isProduction = input.nodeEnv.trim().toLowerCase() === 'production';
  const raw = input.tokenEncryptionKey.trim();

  if (raw === '') {
    if (!isProduction) return;
    throw new Error(
      'Refusing to start: NODE_ENV=production requires TOKEN_ENCRYPTION_KEY, otherwise the YouTube ' +
        'OAuth access and refresh tokens are stored in plaintext. Generate one with ' +
        '"openssl rand -base64 32" and set it in backend/.env (see backend/.env.example). Existing ' +
        'plaintext rows stay readable and are encrypted the next time the tokens are written.',
    );
  }

  parseEncryptionKey(raw);
}

/**
 * Renders run inside the API process when there is no Redis queue. That is fine locally but worth a
 * loud warning: the render shares the API's event loop and dies with it on restart/deploy.
 */
export function inlineRenderWarning(input: { redisUrl: string; nodeEnv: string }): string | null {
  if (input.redisUrl.trim() !== '') return null;

  const productionNote =
    input.nodeEnv.trim().toLowerCase() === 'production'
      ? ' In production a restart or deploy will kill the render mid-flight.'
      : '';

  return (
    'REDIS_URL is not set: render jobs run inline inside the API process instead of the BullMQ queue,' +
    ` so a crash, restart or deploy loses the in-progress render.${productionNote}`
  );
}

export interface ConfigStatus {
  database: string;
  redis: string;
  gemini: boolean;
  pexels: boolean;
  muapi: boolean;
  r2: boolean;
  youtube: boolean;
  tts: string;
  alerts: boolean;
}

export function configStatus(): ConfigStatus {
  return {
    database: config.mongoUrl ? 'mongo' : config.databaseUrl ? 'postgres' : 'memory',
    redis: config.redisUrl ? 'configured' : 'inline',
    gemini: Boolean(config.geminiApiKey),
    pexels: Boolean(config.pexelsApiKey),
    muapi: Boolean(config.muapiApiKey),
    r2: Boolean(config.r2AccountId && config.r2AccessKeyId && config.r2SecretAccessKey && config.r2Bucket),
    youtube: Boolean(config.ytClientId && config.ytClientSecret),
    tts: config.ttsProvider === 'google' ? 'google' : config.ttsProvider === 'gemini' ? 'gemini' : 'edge',
    alerts: Boolean(config.telegramBotToken && config.telegramChatId),
  };
}
