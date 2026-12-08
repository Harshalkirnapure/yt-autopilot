import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.js';
import { closeStore, getStore, initStore } from '../src/db/index.js';
import { buildServer } from '../src/server.js';

let app: FastifyInstance;

/** Mutating routes are authenticated; scripts use the bearer token. */
const AUTH = { authorization: 'Bearer test-token' };

/** Privacy writes the route would have sent to YouTube, so the audit trail can be checked. */
let privacyCalls: Array<{ youtubeVideoId: string; privacyStatus: string }> = [];

before(async () => {
  const store = await initStore();
  assert.equal(store.mode, 'memory', 'tests must run against the in-memory store');
  app = await buildServer({
    setPrivacy: async (youtubeVideoId, privacyStatus) => {
      privacyCalls.push({ youtubeVideoId, privacyStatus });
    },
  });
  await app.ready();
});

after(async () => {
  await app.close();
  await closeStore();
});

function setAuditPassed(value: boolean): void {
  (config as unknown as { ytAuditPassed: boolean }).ytAuditPassed = value;
}

async function makeVideo(options: { uploaded?: boolean; approved?: boolean } = {}) {
  const store = getStore();
  const video = await store.createVideo({ topic: 'Publish gate test' });

  return store.updateVideo(video.id, {
    video_path: 'C:/fake/rendered.mp4',
    seo_title: 'Test title',
    ...(options.uploaded
      ? {
          youtube_video_id: 'yt-gate-test',
          privacy_status: 'private',
          status: 'uploaded' as const,
          uploaded_at: new Date().toISOString(),
        }
      : {}),
    ...(options.approved ? { approved_at: new Date().toISOString() } : {}),
  });
}

const publish = (videoId: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/api/youtube/publish/${videoId}`, headers: AUTH, payload });

const approve = (videoId: string) =>
  app.inject({
    method: 'POST',
    url: `/api/videos/${videoId}/approve`,
    headers: AUTH,
    payload: { approved: true },
  });

test('publishing requires an explicit confirm flag', async () => {
  const video = await makeVideo({ uploaded: true, approved: true });
  const response = await publish(video.id, {});

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /confirm/i);
});

test('publishing is rejected for a video that was never uploaded', async () => {
  const video = await makeVideo();
  const response = await publish(video.id, { confirm: true });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /upload/i);
});

test('publishing an uploaded video fails without human approval', async () => {
  setAuditPassed(true);
  const video = await makeVideo({ uploaded: true });
  const response = await publish(video.id, { confirm: true });

  assert.equal(response.statusCode, 403);
  assert.match(response.json().error, /approve/i);
});

test('publishing an approved video fails without a passed compliance audit', async () => {
  setAuditPassed(false);
  const video = await makeVideo({ uploaded: true, approved: true });
  const response = await publish(video.id, { confirm: true });

  assert.equal(response.statusCode, 403);
  assert.match(response.json().error, /audit/i);
});

test('recording approval requires an uploaded video first', async () => {
  const video = await makeVideo();
  const response = await app.inject({
    method: 'POST',
    url: `/api/videos/${video.id}/approve`,
    headers: AUTH,
    payload: { approved: true },
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /upload/i);
});

test('editing the approved metadata voids the approval', async () => {
  const video = await makeVideo({ uploaded: true, approved: true });
  assert.ok(video.approved_at, 'fixture must start approved');

  const response = await app.inject({
    method: 'PATCH',
    url: `/api/videos/${video.id}`,
    headers: AUTH,
    payload: { seoTitle: 'A title the reviewer never saw' },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().video.seo_title, 'A title the reviewer never saw');
  assert.equal(response.json().video.approved_at, null, 'approval must be cleared on content edits');
});

test('an empty PATCH keeps an existing approval', async () => {
  const video = await makeVideo({ uploaded: true, approved: true });
  const response = await app.inject({
    method: 'PATCH',
    url: `/api/videos/${video.id}`,
    headers: AUTH,
    payload: {},
  });

  assert.equal(response.statusCode, 200);
  assert.ok(response.json().video.approved_at, 'no content changed, so the approval still stands');
});

test('the store enforces the approval rule for every writer', async () => {
  const store = getStore();
  const video = await makeVideo({ uploaded: true, approved: true });

  const bookkeeping = await store.updateVideo(video.id, { privacy_status: 'public', status: 'published' });
  assert.ok(bookkeeping.approved_at, 'publishing bookkeeping must keep the approval');

  const rerendered = await store.updateVideo(video.id, { video_path: 'C:/fake/new.mp4' });
  assert.equal(rerendered.approved_at, null, 'a new render clears the approval');

  await store.updateVideo(video.id, { approved_at: new Date().toISOString() });
  const revoiced = await store.updateVideo(video.id, { audio_path: 'C:/fake/new.mp3' });
  assert.equal(revoiced.approved_at, null, 'a new voiceover clears the approval');
});

/* -------------------------------------------------------------------------- */
/* Archiving (the soft delete that keeps the trail alive)                      */
/* -------------------------------------------------------------------------- */

test('archiving puts a draft away without deleting it, its approval or its trail', async () => {
  const video = await makeVideo({ uploaded: true });
  await approve(video.id);

  const archived = await app.inject({
    method: 'PATCH',
    url: `/api/videos/${video.id}`,
    headers: AUTH,
    payload: { archived: true },
  });
  assert.equal(archived.statusCode, 200);
  assert.ok(archived.json().video.archived_at, 'the draft is archived, not deleted');
  assert.ok(archived.json().video.approved_at, 'putting a draft away does not void its approval');

  const listed = await app.inject({ method: 'GET', url: '/api/videos?limit=100', headers: AUTH });
  assert.equal(
    listed.json().videos.some((row: { id: string }) => row.id === video.id),
    false,
    'an archived draft is not offered for new work',
  );

  const detail = await app.inject({ method: 'GET', url: `/api/videos/${video.id}`, headers: AUTH });
  assert.equal(detail.json().audit.length, 1, 'the trail is still reachable by id');

  const restored = await app.inject({
    method: 'PATCH',
    url: `/api/videos/${video.id}`,
    headers: AUTH,
    payload: { archived: false },
  });
  assert.equal(restored.json().video.archived_at, null, 'and it can be brought back');
});

/* -------------------------------------------------------------------------- */
/* Approval audit trail                                                       */
/* -------------------------------------------------------------------------- */

test('approving appends an audit line naming the approver, the video and the run', async () => {
  const store = getStore();
  const video = await makeVideo({ uploaded: true });
  const run = await store.startPipelineRun({ trigger: 'cron' });
  await store.finishPipelineRun(run.id, { status: 'completed', videoId: video.id });

  const response = await approve(video.id);
  assert.equal(response.statusCode, 200);

  const trail = await store.listAudit(video.id);
  assert.equal(trail.length, 1);
  const entry = trail[0];
  assert.equal(entry?.action, 'approve');
  assert.equal(entry?.actor, response.json().video.approved_by);
  assert.equal(entry?.youtube_video_id, 'yt-gate-test');
  assert.equal(entry?.pipeline_run_id, run.id, 'the run that produced the video is part of the record');
  assert.ok(entry?.created_at);
});

test('the audit line outlives the content edit that clears the approval', async () => {
  const store = getStore();
  const video = await makeVideo({ uploaded: true });
  await approve(video.id);

  const edited = await app.inject({
    method: 'PATCH',
    url: `/api/videos/${video.id}`,
    headers: AUTH,
    payload: { seoTitle: 'Changed after approval' },
  });
  assert.equal(edited.json().video.approved_at, null, 'the row no longer claims an approval');

  const trail = await store.listAudit(video.id);
  assert.equal(trail.length, 1, 'the approval that happened is still evidence');
  assert.equal(trail[0]?.action, 'approve');

  const detail = await app.inject({ method: 'GET', url: `/api/videos/${video.id}`, headers: AUTH });
  assert.equal(detail.json().audit.length, 1, 'and the trail is served with the draft');
});

test('publishing and reverting each append their own audit line', async () => {
  setAuditPassed(true);
  privacyCalls = [];
  const store = getStore();
  const video = await makeVideo({ uploaded: true });
  await approve(video.id);

  const published = await publish(video.id, { confirm: true, privacyStatus: 'public' });
  assert.equal(published.statusCode, 200);
  const reverted = await publish(video.id, { confirm: true, privacyStatus: 'unlisted' });
  assert.equal(reverted.statusCode, 200);

  assert.deepEqual(
    privacyCalls.map((call) => call.privacyStatus),
    ['public', 'unlisted'],
    'the route still talks to YouTube for both changes',
  );

  const trail = await store.listAudit(video.id);
  assert.deepEqual(
    trail.map((entry) => entry.action),
    ['revert', 'publish', 'approve'],
    'newest first, and nothing overwritten',
  );
  assert.equal(trail[0]?.privacy_status, 'unlisted');
  assert.equal(trail[1]?.privacy_status, 'public');
  assert.equal(trail[1]?.youtube_video_id, 'yt-gate-test');
  assert.ok(trail[1]?.actor);
});

test('a blocked publish writes nothing to the trail', async () => {
  setAuditPassed(false);
  const store = getStore();
  const video = await makeVideo({ uploaded: true });
  const response = await publish(video.id, { confirm: true });

  assert.equal(response.statusCode, 403);
  assert.deepEqual(await store.listAudit(video.id), [], 'a refusal is not evidence of a publication');
});

test('uploading requires an explicit confirm flag', async () => {
  const video = await makeVideo();
  const response = await app.inject({
    method: 'POST',
    url: '/api/upload',
    headers: AUTH,
    payload: { videoId: video.id, privacyStatus: 'private' },
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /confirm/i);
});
