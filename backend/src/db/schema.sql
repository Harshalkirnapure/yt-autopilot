-- YT AutoPilot — PostgreSQL / Supabase schema
-- Safe to run repeatedly (idempotent).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Videos
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic TEXT NOT NULL,
  niche TEXT,
  audience TEXT,
  language TEXT,
  script TEXT,
  audio_path TEXT,
  audio_duration DOUBLE PRECISION,
  video_path TEXT,
  caption_path TEXT,
  thumbnail_path TEXT,
  -- Caption-track outcome from the YouTube upload: NULL = never attempted, FALSE = rejected.
  captions_uploaded BOOLEAN,
  caption_error TEXT,
  seo_title TEXT,
  seo_description TEXT,
  seo_tags TEXT[],
  youtube_video_id TEXT,
  privacy_status TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'rendered', 'uploaded', 'published', 'failed')),
  error TEXT,
  uploaded_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  approved_by TEXT,
  -- Soft delete: the row (and its audit trail) stays, but the draft is out of the way. Deleting a
  -- video that has audit lines is refused by that table's RESTRICT foreign key.
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Added after the first release; keeps existing databases in step.
ALTER TABLE videos ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS captions_uploaded BOOLEAN;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS caption_error TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS videos_created_at_idx ON videos (created_at DESC);
CREATE INDEX IF NOT EXISTS videos_youtube_id_idx ON videos (youtube_video_id);

-- ---------------------------------------------------------------------------
-- Deduplication ledgers
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS used_clips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pexels_video_id TEXT UNIQUE NOT NULL,
  used_in_video_id UUID REFERENCES videos(id) ON DELETE SET NULL,
  used_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS used_clips_used_at_idx ON used_clips (used_at DESC);

CREATE TABLE IF NOT EXISTS used_topics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic TEXT NOT NULL,
  niche TEXT,
  video_id UUID REFERENCES videos(id) ON DELETE SET NULL,
  used_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS used_topics_topic_key ON used_topics (lower(topic));

-- ---------------------------------------------------------------------------
-- YouTube OAuth tokens (single rotating row)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  access_token TEXT,
  refresh_token TEXT,
  expiry_date TIMESTAMPTZ,
  channel_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Job logs (one row per pipeline step)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID REFERENCES videos(id) ON DELETE CASCADE,
  step TEXT,
  status TEXT,
  message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS job_logs_video_idx ON job_logs (video_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Render jobs (progress polling for GET /api/status/:jobId)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS render_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'active', 'completed', 'failed')),
  progress INTEGER NOT NULL DEFAULT 0,
  stage TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS render_jobs_video_idx ON render_jobs (video_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Scheduled pipeline runs (ledger for catch-up and "did today run?")
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pipeline_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Not "trigger": that is a keyword in enough dialects to be worth avoiding.
  trigger_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'skipped', 'failed')),
  niche TEXT,
  audience TEXT,
  video_id UUID REFERENCES videos(id) ON DELETE SET NULL,
  job_id UUID REFERENCES render_jobs(id) ON DELETE SET NULL,
  reason TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS pipeline_runs_started_at_idx ON pipeline_runs (started_at DESC);

-- ---------------------------------------------------------------------------
-- Approval audit trail (append-only)
-- ---------------------------------------------------------------------------
-- One row per human approval and per publish/revert, written in addition to the
-- two columns on `videos`: an approval that can be cleared by an edit leaves no
-- evidence of who approved what, and an auditor needs the history, not the
-- current value. Rows are never updated or deleted (see the trigger below).
CREATE TABLE IF NOT EXISTS approval_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('approve', 'publish', 'revert')),
  -- The approver/publisher's display name. It is derived from the credential that authenticated
  -- the request (APPROVER_NAME for API_TOKEN, or an APPROVER_TOKENS entry), never from a form.
  actor TEXT NOT NULL,
  -- Provenance of that name: `cookie:<uuid>` for a browser session, `token:<name>` for a bearer
  -- credential, plus the client IP. Together they tie the name to a credential and a network origin.
  actor_session TEXT,
  actor_ip TEXT,
  -- The YouTube video this decision was about, copied at the time so the trail
  -- still names it after a deliberate re-upload replaces `videos.youtube_video_id`.
  youtube_video_id TEXT,
  -- The pipeline run that produced the video, when one exists.
  pipeline_run_id UUID REFERENCES pipeline_runs(id) ON DELETE SET NULL,
  privacy_status TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- RESTRICT, not CASCADE: deleting the video would erase the evidence along with the thing it
  -- describes. A video with history is archived instead (`videos.archived_at`).
  CONSTRAINT approval_audit_video_id_fkey FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE RESTRICT
);

-- Added after the first release; keeps existing databases in step.
ALTER TABLE approval_audit ADD COLUMN IF NOT EXISTS actor_session TEXT;
ALTER TABLE approval_audit ADD COLUMN IF NOT EXISTS actor_ip TEXT;

-- Databases created before the constraint was RESTRICT still cascade; rebuild it so a DELETE of an
-- audited video is refused instead of quietly removing its trail. Drop-then-add keeps this idempotent.
ALTER TABLE approval_audit DROP CONSTRAINT IF EXISTS approval_audit_video_id_fkey;
ALTER TABLE approval_audit ADD CONSTRAINT approval_audit_video_id_fkey
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS approval_audit_video_idx ON approval_audit (video_id, created_at DESC);

CREATE OR REPLACE FUNCTION deny_audit_mutation() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'approval_audit is append-only: % is not allowed', TG_OP;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS approval_audit_append_only ON approval_audit;
CREATE TRIGGER approval_audit_append_only
  BEFORE UPDATE OR DELETE ON approval_audit
  FOR EACH ROW EXECUTE FUNCTION deny_audit_mutation();

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $fn$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS videos_set_updated_at ON videos;
CREATE TRIGGER videos_set_updated_at
  BEFORE UPDATE ON videos
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS oauth_tokens_set_updated_at ON oauth_tokens;
CREATE TRIGGER oauth_tokens_set_updated_at
  BEFORE UPDATE ON oauth_tokens
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS render_jobs_set_updated_at ON render_jobs;
CREATE TRIGGER render_jobs_set_updated_at
  BEFORE UPDATE ON render_jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
