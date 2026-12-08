import { randomUUID } from 'node:crypto';
import { MongoClient, type Db, type Collection, type Document } from 'mongodb';
import { tokenEncryptionKey } from '../config.js';
import { notFound } from '../utils/errors.js';
import { decryptSecret, encryptSecret } from '../utils/tokenCipher.js';
import { applyApprovalRule } from './approval.js';
import type {
  AuditEntry,
  CreateVideoInput,
  FinishPipelineRunPatch,
  JobPatch,
  JobRow,
  LogRow,
  PipelineRunRow,
  RecordAuditInput,
  SaveTokensInput,
  StartPipelineRunInput,
  Store,
  TokenRow,
  UploadClaim,
  UploadClaimOptions,
  VideoPatch,
  VideoRow,
} from './types.js';
import { UPLOAD_CLAIM_TIMEOUT_MS } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_ROW_ID = '00000000-0000-0000-0000-000000000001';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PIPELINE_LOCK_KEY = 'pipeline';
const UPLOAD_QUOTA_LOCK_KEY = 'upload_quota';

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function nowIso(): string {
  return new Date().toISOString();
}

function toIso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function newId(): string {
  return randomUUID();
}

function docToVideo(doc: Document | null): VideoRow | null {
  if (!doc) return null;
  return {
    id: String(doc._id),
    topic: String(doc.topic ?? ''),
    niche: doc.niche ?? null,
    audience: doc.audience ?? null,
    language: doc.language ?? null,
    script: doc.script ?? null,
    audio_path: doc.audio_path ?? null,
    audio_duration: doc.audio_duration ?? null,
    video_path: doc.video_path ?? null,
    caption_path: doc.caption_path ?? null,
    thumbnail_path: doc.thumbnail_path ?? null,
    captions_uploaded: doc.captions_uploaded ?? null,
    caption_error: doc.caption_error ?? null,
    seo_title: doc.seo_title ?? null,
    seo_description: doc.seo_description ?? null,
    seo_tags: doc.seo_tags ?? null,
    youtube_video_id: doc.youtube_video_id ?? null,
    privacy_status: doc.privacy_status ?? null,
    status: (doc.status ?? 'draft') as VideoRow['status'],
    error: doc.error ?? null,
    uploaded_at: toIso(doc.uploaded_at),
    approved_at: toIso(doc.approved_at),
    approved_by: doc.approved_by ?? null,
    archived_at: toIso(doc.archived_at),
    created_at: toIso(doc.created_at) ?? nowIso(),
    updated_at: toIso(doc.updated_at) ?? nowIso(),
  };
}

function docToJob(doc: Document | null): JobRow | null {
  if (!doc) return null;
  return {
    id: String(doc._id),
    video_id: String(doc.video_id),
    status: (doc.status ?? 'queued') as JobRow['status'],
    progress: Number(doc.progress ?? 0),
    stage: doc.stage ?? null,
    error: doc.error ?? null,
    created_at: toIso(doc.created_at) ?? nowIso(),
    updated_at: toIso(doc.updated_at) ?? nowIso(),
  };
}

function docToLog(doc: Document): LogRow {
  return {
    id: String(doc._id),
    video_id: doc.video_id ?? null,
    step: doc.step ?? null,
    status: doc.status ?? null,
    message: doc.message ?? null,
    created_at: toIso(doc.created_at) ?? nowIso(),
  };
}

function docToPipelineRun(doc: Document | null): PipelineRunRow | null {
  if (!doc) return null;
  return {
    id: String(doc._id),
    trigger: String(doc.trigger_kind ?? doc.trigger ?? ''),
    status: (doc.status ?? 'running') as PipelineRunRow['status'],
    niche: doc.niche ?? null,
    audience: doc.audience ?? null,
    video_id: doc.video_id ?? null,
    job_id: doc.job_id ?? null,
    reason: doc.reason ?? null,
    error: doc.error ?? null,
    started_at: toIso(doc.started_at) ?? nowIso(),
    finished_at: toIso(doc.finished_at),
  };
}

function docToAudit(doc: Document): AuditEntry {
  return {
    id: String(doc._id),
    video_id: String(doc.video_id),
    action: doc.action as AuditEntry['action'],
    actor: String(doc.actor),
    actor_session: doc.actor_session ?? null,
    actor_ip: doc.actor_ip ?? null,
    youtube_video_id: doc.youtube_video_id ?? null,
    pipeline_run_id: doc.pipeline_run_id ?? null,
    privacy_status: doc.privacy_status ?? null,
    note: doc.note ?? null,
    created_at: toIso(doc.created_at) ?? nowIso(),
  };
}

function docToToken(doc: Document | null): TokenRow | null {
  if (!doc) return null;
  return {
    id: String(doc._id),
    access_token: doc.access_token ?? null,
    refresh_token: doc.refresh_token ?? null,
    expiry_date: toIso(doc.expiry_date),
    channel_id: doc.channel_id ?? null,
    updated_at: toIso(doc.updated_at) ?? nowIso(),
  };
}

export class MongoStore implements Store {
  readonly mode = 'mongo' as const;

  private client: MongoClient;
  private db!: Db;
  private videos!: Collection<any>;
  private usedClips!: Collection<any>;
  private usedTopics!: Collection<any>;
  private oauthTokens!: Collection<any>;
  private jobLogs!: Collection<any>;
  private renderJobs!: Collection<any>;
  private pipelineRuns!: Collection<any>;
  private approvalAudit!: Collection<any>;
  private locks!: Collection<any>;

  constructor(uri: string) {
    this.client = new MongoClient(uri);
  }

  async connect(): Promise<void> {
    await this.client.connect();
    const dbName = process.env.MONGO_DB_NAME || 'yt_autopilot';
    this.db = this.client.db(dbName);
    this.videos = this.db.collection<any>('videos');
    this.usedClips = this.db.collection<any>('used_clips');
    this.usedTopics = this.db.collection<any>('used_topics');
    this.oauthTokens = this.db.collection<any>('oauth_tokens');
    this.jobLogs = this.db.collection<any>('job_logs');
    this.renderJobs = this.db.collection<any>('render_jobs');
    this.pipelineRuns = this.db.collection<any>('pipeline_runs');
    this.approvalAudit = this.db.collection<any>('approval_audit');
    this.locks = this.db.collection<any>('locks');

    await this.videos.createIndex({ created_at: -1 });
    await this.usedTopics.createIndex({ topic: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } }).catch(() => undefined);
    await this.usedClips.createIndex({ pexels_video_id: 1 }, { unique: true });
    await this.renderJobs.createIndex({ video_id: 1, created_at: -1 });
    await this.jobLogs.createIndex({ video_id: 1, created_at: -1 });
    await this.pipelineRuns.createIndex({ started_at: -1 });
    await this.approvalAudit.createIndex({ video_id: 1, created_at: -1 });
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  // ---------- videos ----------
  async createVideo(input: CreateVideoInput): Promise<VideoRow> {
    const now = new Date();
    const id = newId();
    const doc = {
      _id: id,
      topic: input.topic,
      niche: input.niche ?? null,
      audience: input.audience ?? null,
      language: input.language ?? null,
      script: null,
      audio_path: null,
      audio_duration: null,
      video_path: null,
      caption_path: null,
      thumbnail_path: null,
      captions_uploaded: null,
      caption_error: null,
      seo_title: null,
      seo_description: null,
      seo_tags: null,
      youtube_video_id: null,
      privacy_status: null,
      status: 'draft',
      error: null,
      uploaded_at: null,
      approved_at: null,
      approved_by: null,
      archived_at: null,
      created_at: now,
      updated_at: now,
    };
    await this.videos.insertOne(doc);
    return docToVideo(doc as unknown as Document)!;
  }

  async getVideo(id: string): Promise<VideoRow | null> {
    if (!isUuid(id)) return null;
    const doc = await this.videos.findOne({ _id: id });
    return docToVideo(doc);
  }

  async updateVideo(id: string, patch: VideoPatch): Promise<VideoRow> {
    if (!isUuid(id)) throw notFound(`Video ${id} not found.`);
    const safePatch = applyApprovalRule(patch);
    const update: Record<string, unknown> = {};
    const fieldMap: Record<string, string> = {
      topic: 'topic',
      niche: 'niche',
      audience: 'audience',
      language: 'language',
      script: 'script',
      audio_path: 'audio_path',
      audio_duration: 'audio_duration',
      video_path: 'video_path',
      caption_path: 'caption_path',
      thumbnail_path: 'thumbnail_path',
      captions_uploaded: 'captions_uploaded',
      caption_error: 'caption_error',
      seo_title: 'seo_title',
      seo_description: 'seo_description',
      seo_tags: 'seo_tags',
      youtube_video_id: 'youtube_video_id',
      privacy_status: 'privacy_status',
      status: 'status',
      error: 'error',
      uploaded_at: 'uploaded_at',
      approved_at: 'approved_at',
      approved_by: 'approved_by',
      archived_at: 'archived_at',
    };
    for (const key of Object.keys(safePatch) as Array<keyof VideoPatch>) {
      const value = safePatch[key];
      if (value === undefined) continue;
      const col = fieldMap[key];
      if (!col) continue;
      update[col] = value instanceof Date ? value : (typeof value === 'string' && /_at$/.test(col) ? new Date(value) : value);
    }
    if (Object.keys(update).length === 0) {
      const existing = await this.getVideo(id);
      if (!existing) throw notFound(`Video ${id} not found.`);
      return existing;
    }
    update.updated_at = new Date();
    const res = await this.videos.findOneAndUpdate(
      { _id: id },
      { $set: update },
      { returnDocument: 'after' },
    );
    const doc = res?.value ?? await this.videos.findOne({ _id: id });
    if (!doc) throw notFound(`Video ${id} not found.`);
    return docToVideo(doc)!;
  }

  async listVideos(limit = 20): Promise<VideoRow[]> {
    const docs = await this.videos.find({ archived_at: null }).sort({ created_at: -1 }).limit(limit).toArray();
    return docs.map((d) => docToVideo(d)!);
  }

  async recentTopics(limit = 40): Promise<string[]> {
    const fromVideos = await this.videos.find({}, { projection: { topic: 1, created_at: 1 } }).toArray();
    const fromTopics = await this.usedTopics.find({}, { projection: { topic: 1, used_at: 1 } }).toArray();
    const combined = [
      ...fromVideos.map((d) => ({ topic: d.topic, created_at: d.created_at })),
      ...fromTopics.map((d) => ({ topic: d.topic, created_at: d.used_at })),
    ];
    combined.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    return combined.slice(0, limit).map((r) => r.topic);
  }

  async addUsedTopic(topic: string, niche?: string | null, videoId?: string | null): Promise<void> {
    try {
      await this.usedTopics.insertOne({
        _id: newId(),
        topic,
        niche: niche ?? null,
        video_id: videoId ?? null,
        used_at: new Date(),
      });
    } catch (e: unknown) {
      // duplicate topic (case-insensitive) -> ignore
      if ((e as { code?: number })?.code === 11000) return;
      // fallback: check manually
      const existing = await this.usedTopics.findOne({ topic: { $regex: new RegExp(`^${escapeRegex(topic)}$`, 'i') } });
      if (existing) return;
      throw e;
    }
  }

  async isClipUsed(pexelsVideoId: string): Promise<boolean> {
    const doc = await this.usedClips.findOne({ pexels_video_id: pexelsVideoId });
    return !!doc;
  }

  async markClipUsed(pexelsVideoId: string, videoId: string): Promise<void> {
    try {
      await this.usedClips.insertOne({
        _id: newId(),
        pexels_video_id: pexelsVideoId,
        used_in_video_id: videoId,
        used_at: new Date(),
      });
    } catch (e: unknown) {
      if ((e as { code?: number })?.code === 11000) return;
      throw e;
    }
  }

  async countUsedClips(): Promise<number> {
    return this.usedClips.countDocuments();
  }

  // ---------- tokens ----------
  async saveTokens(tokens: SaveTokensInput): Promise<void> {
    const key = tokenEncryptionKey();
    const access = encryptSecret(tokens.accessToken, key);
    const refresh = tokens.refreshToken == null ? null : encryptSecret(tokens.refreshToken, key);
    const existing = await this.oauthTokens.findOne({ _id: TOKEN_ROW_ID });
    if (existing) {
      await this.oauthTokens.updateOne(
        { _id: TOKEN_ROW_ID },
        {
          $set: {
            access_token: access,
            expiry_date: tokens.expiryDate ? new Date(tokens.expiryDate) : existing.expiry_date,
            channel_id: tokens.channelId ?? existing.channel_id,
            updated_at: new Date(),
          },
          $setOnInsert: {},
        },
      );
      if (refresh !== null) {
        await this.oauthTokens.updateOne({ _id: TOKEN_ROW_ID }, { $set: { refresh_token: refresh } });
      }
    } else {
      await this.oauthTokens.insertOne({
        _id: TOKEN_ROW_ID,
        access_token: access,
        refresh_token: refresh,
        expiry_date: tokens.expiryDate ? new Date(tokens.expiryDate) : null,
        channel_id: tokens.channelId ?? null,
        updated_at: new Date(),
      });
    }
  }

  async getTokens(): Promise<TokenRow | null> {
    const doc = await this.oauthTokens.findOne({}, { sort: { updated_at: -1 } });
    if (!doc) return null;
    const key = tokenEncryptionKey();
    const row = docToToken(doc);
    if (!row) return null;
    return {
      ...row,
      access_token: row.access_token === null ? null : decryptSecret(row.access_token, key),
      refresh_token: row.refresh_token === null ? null : decryptSecret(row.refresh_token, key),
    };
  }

  // ---------- jobs ----------
  async createJob(videoId: string, stage = 'queued'): Promise<JobRow> {
    const now = new Date();
    const id = newId();
    const doc = {
      _id: id,
      video_id: videoId,
      status: 'queued',
      progress: 0,
      stage,
      error: null,
      created_at: now,
      updated_at: now,
    };
    await this.renderJobs.insertOne(doc);
    return docToJob(doc as unknown as Document)!;
  }

  async getJob(id: string): Promise<JobRow | null> {
    if (!isUuid(id)) return null;
    const doc = await this.renderJobs.findOne({ _id: id });
    return docToJob(doc);
  }

  async updateJob(id: string, patch: JobPatch): Promise<JobRow> {
    if (!isUuid(id)) throw notFound(`Job ${id} not found.`);
    const update: Record<string, unknown> = {};
    if (patch.status !== undefined) update.status = patch.status;
    if (patch.progress !== undefined) update.progress = patch.progress;
    if (patch.stage !== undefined) update.stage = patch.stage;
    if (patch.error !== undefined) update.error = patch.error;
    if (Object.keys(update).length === 0) {
      const existing = await this.getJob(id);
      if (!existing) throw notFound(`Job ${id} not found.`);
      return existing;
    }
    update.updated_at = new Date();
    const res = await this.renderJobs.findOneAndUpdate({ _id: id }, { $set: update }, { returnDocument: 'after' });
    const doc = res?.value ?? await this.renderJobs.findOne({ _id: id });
    if (!doc) throw notFound(`Job ${id} not found.`);
    return docToJob(doc)!;
  }

  async listJobs(videoId: string, limit = 1): Promise<JobRow[]> {
    if (!isUuid(videoId)) return [];
    const docs = await this.renderJobs.find({ video_id: videoId }).sort({ created_at: -1 }).limit(limit).toArray();
    return docs.map((d) => docToJob(d)!);
  }

  async listUnfinishedJobs(cutoff: string, limit = 100): Promise<JobRow[]> {
    const docs = await this.renderJobs
      .find({ status: { $in: ['queued', 'active'] }, updated_at: { $lt: new Date(cutoff) } })
      .sort({ updated_at: 1 })
      .limit(limit)
      .toArray();
    return docs.map((d) => docToJob(d)!);
  }

  async log(videoId: string | null, step: string, status: string, message: string): Promise<void> {
    await this.jobLogs.insertOne({
      _id: newId(),
      video_id: videoId,
      step,
      status,
      message: (message ?? '').slice(0, 4000),
      created_at: new Date(),
    });
  }

  async listLogs(videoId: string | null, limit = 30): Promise<LogRow[]> {
    const filter = videoId === null ? { video_id: null } : { video_id: videoId };
    const docs = await this.jobLogs.find(filter).sort({ created_at: -1 }).limit(limit).toArray();
    return docs.map(docToLog);
  }

  async countUploadsToday(): Promise<number> {
    const windowStart = new Date(Date.now() - DAY_MS);
    return this.videos.countDocuments({ uploaded_at: { $gte: windowStart } });
  }

  // ---------- pipeline runs ----------
  async startPipelineRun(input: StartPipelineRunInput): Promise<PipelineRunRow> {
    const now = new Date();
    const id = newId();
    const doc = {
      _id: id,
      trigger_kind: input.trigger,
      status: 'running',
      niche: input.niche ?? null,
      audience: input.audience ?? null,
      video_id: null,
      job_id: null,
      reason: null,
      error: null,
      started_at: now,
      finished_at: null,
    };
    await this.pipelineRuns.insertOne(doc);
    return docToPipelineRun(doc as unknown as Document)!;
  }

  async finishPipelineRun(id: string, patch: FinishPipelineRunPatch): Promise<PipelineRunRow> {
    if (!isUuid(id)) throw notFound(`Pipeline run ${id} not found.`);
    const update: Record<string, unknown> = {
      status: patch.status,
      finished_at: new Date(),
    };
    if (patch.videoId !== undefined) update.video_id = patch.videoId;
    if (patch.jobId !== undefined) update.job_id = patch.jobId;
    if (patch.reason !== undefined) update.reason = patch.reason;
    if (patch.error !== undefined) update.error = patch.error;
    const res = await this.pipelineRuns.findOneAndUpdate({ _id: id }, { $set: update }, { returnDocument: 'after' });
    const doc = res?.value ?? await this.pipelineRuns.findOne({ _id: id });
    if (!doc) throw notFound(`Pipeline run ${id} not found.`);
    return docToPipelineRun(doc)!;
  }

  async latestPipelineRun(): Promise<PipelineRunRow | null> {
    const docs = await this.pipelineRuns.find({}).sort({ started_at: -1 }).limit(1).toArray();
    return docs.length ? docToPipelineRun(docs[0]) : null;
  }

  async latestCompletedPipelineRun(): Promise<PipelineRunRow | null> {
    const docs = await this.pipelineRuns.find({ status: 'completed', finished_at: { $ne: null } }).sort({ finished_at: -1 }).limit(1).toArray();
    return docs.length ? docToPipelineRun(docs[0]) : null;
  }

  async listStalePipelineRuns(cutoff: string, limit = 100): Promise<PipelineRunRow[]> {
    const docs = await this.pipelineRuns.find({ status: 'running', started_at: { $lt: new Date(cutoff) } }).sort({ started_at: 1 }).limit(limit).toArray();
    return docs.map(docToPipelineRun).filter(Boolean) as PipelineRunRow[];
  }

  async acquirePipelineLock(): Promise<(() => Promise<void>) | null> {
    const now = new Date();
    const expires = new Date(now.getTime() + 60 * 60 * 1000);
    try {
      await this.locks.insertOne({ _id: PIPELINE_LOCK_KEY, expiresAt: expires, acquiredAt: now });
    } catch (e: unknown) {
      if ((e as { code?: number })?.code !== 11000) throw e;
      const doc = await this.locks.findOne({ _id: PIPELINE_LOCK_KEY });
      if (doc && new Date(doc.expiresAt).getTime() < Date.now()) {
        await this.locks.deleteOne({ _id: PIPELINE_LOCK_KEY });
        try {
          await this.locks.insertOne({ _id: PIPELINE_LOCK_KEY, expiresAt: expires, acquiredAt: now });
        } catch {
          return null;
        }
      } else {
        return null;
      }
    }
    return async () => {
      await this.locks.deleteOne({ _id: PIPELINE_LOCK_KEY }).catch(() => undefined);
    };
  }

  // ---------- caption streak ----------
  async captionFailureStreak(): Promise<number> {
    // newest accepted track boundary
    const lastSuccess = await this.videos.find({ uploaded_at: { $ne: null }, captions_uploaded: true }).sort({ uploaded_at: -1 }).limit(1).toArray();
    const boundary = lastSuccess.length ? lastSuccess[0].uploaded_at : null;
    const filter: Record<string, unknown> = {
      uploaded_at: { $ne: null },
      captions_uploaded: false,
    };
    if (boundary) filter.uploaded_at = { $gt: boundary, $ne: null };
    return this.videos.countDocuments(filter);
  }

  async listStaleUploadReservations(cutoff: string, limit = 100): Promise<VideoRow[]> {
    const docs = await this.videos
      .find({ uploaded_at: { $ne: null, $lt: new Date(cutoff) }, youtube_video_id: null })
      .sort({ uploaded_at: 1 })
      .limit(limit)
      .toArray();
    return docs.map((d) => docToVideo(d)!);
  }

  // ---------- audit ----------
  async recordAudit(input: RecordAuditInput): Promise<AuditEntry> {
    if (!isUuid(input.videoId)) throw notFound(`Video ${input.videoId} not found.`);
    const video = await this.videos.findOne({ _id: input.videoId });
    if (!video) throw notFound(`Video ${input.videoId} not found.`);
    // resolve pipeline run: use provided or newest for video
    let pipelineRunId = input.pipelineRunId ?? null;
    if (pipelineRunId === null) {
      const runs = await this.pipelineRuns.find({ video_id: input.videoId }).sort({ started_at: -1 }).limit(1).toArray();
      if (runs.length) pipelineRunId = String(runs[0]._id);
    }
    const id = newId();
    const doc = {
      _id: id,
      video_id: input.videoId,
      action: input.action,
      actor: input.actor,
      actor_session: input.actorSession,
      actor_ip: input.actorIp,
      youtube_video_id: input.youtubeVideoId ?? null,
      pipeline_run_id: pipelineRunId,
      privacy_status: input.privacyStatus ?? null,
      note: input.note ?? null,
      created_at: new Date(),
    };
    await this.approvalAudit.insertOne(doc);
    return docToAudit(doc as unknown as Document);
  }

  async listAudit(videoId: string, limit = 20): Promise<AuditEntry[]> {
    if (!isUuid(videoId)) return [];
    const docs = await this.approvalAudit.find({ video_id: videoId }).sort({ created_at: -1 }).limit(limit).toArray();
    return docs.map(docToAudit);
  }

  // ---------- upload claim ----------
  async claimUploadSlot(videoId: string, options: UploadClaimOptions): Promise<UploadClaim> {
    if (!isUuid(videoId)) throw notFound(`Video ${videoId} not found.`);
    const { limit, replace = false } = options;
    const now = options.now ?? new Date();
    const windowStart = new Date(now.getTime() - DAY_MS);
    // serialize via lock doc
    const release = await this.acquireLock(UPLOAD_QUOTA_LOCK_KEY);
    try {
      const existing = await this.videos.findOne({ _id: videoId });
      if (!existing) throw notFound(`Video ${videoId} not found.`);
      const videoRow = docToVideo(existing)!;

      if (existing.youtube_video_id && !replace) {
        return { status: 'already_uploaded', youtubeVideoId: existing.youtube_video_id };
      }
      if (!existing.youtube_video_id && existing.uploaded_at && now.getTime() - new Date(existing.uploaded_at).getTime() < UPLOAD_CLAIM_TIMEOUT_MS) {
        return { status: 'in_progress', since: toIso(existing.uploaded_at)! };
      }
      const used = await this.videos.countDocuments({ _id: { $ne: videoId }, uploaded_at: { $gte: windowStart } });
      if (used >= limit) {
        return { status: 'quota_exhausted', used, limit };
      }
      const reservedAt = now.toISOString();
      await this.videos.updateOne({ _id: videoId }, { $set: { uploaded_at: new Date(reservedAt), updated_at: new Date() } });
      const updated = await this.videos.findOne({ _id: videoId });
      return { status: 'claimed', video: docToVideo(updated)!, reservedAt };
    } finally {
      await release();
    }
  }

  async releaseUploadSlot(videoId: string, reservedAt: string): Promise<void> {
    if (!isUuid(videoId)) return;
    await this.videos.updateOne(
      {
        _id: videoId,
        youtube_video_id: null,
        uploaded_at: new Date(reservedAt),
      },
      { $set: { uploaded_at: null, updated_at: new Date() } },
    );
  }

  async ping(): Promise<boolean> {
    await this.db.command({ ping: 1 });
    return true;
  }

  // ---------- lock helpers ----------
  private async acquireLock(key: string): Promise<() => Promise<void>> {
    const now = new Date();
    const expires = new Date(now.getTime() + 5 * 60 * 1000);
    // spin until acquired
    for (let i = 0; i < 50; i++) {
      try {
        await this.locks.insertOne({ _id: key, expiresAt: expires, acquiredAt: now });
        return async () => {
          await this.locks.deleteOne({ _id: key }).catch(() => undefined);
        };
      } catch (e: unknown) {
        if ((e as { code?: number })?.code !== 11000) throw e;
        // check expiry
        const doc = await this.locks.findOne({ _id: key });
        if (doc && new Date(doc.expiresAt).getTime() < Date.now()) {
          await this.locks.deleteOne({ _id: key });
          continue;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    throw new Error(`Could not acquire lock ${key}`);
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
