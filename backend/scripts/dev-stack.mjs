// One command for a local stack that behaves like production's storage and queue:
//
//   cd backend && npm run dev:stack
//
// It brings up the compose Postgres + Redis, applies the schema, then runs the API with
// RUN_WORKER=false plus a separate BullMQ worker. Renders therefore go through Redis instead of
// running inline, and every draft/approval/quota row is real SQL — the approval rule and the
// advisory locks in pgStore are exercised by `npm run test:db`, not by this script.
//
// The URLs always point at the compose containers (backend/.env is ignored for DATABASE_URL and
// REDIS_URL) so a hosted database in .env can never receive local dev data.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const backendRoot = path.resolve(import.meta.dirname, '..');
const composeFile = path.resolve(backendRoot, '..', 'docker-compose.yml');

const COMPOSE_DATABASE_URL = 'postgresql://yt:yt@localhost:5432/yt_autopilot';
const COMPOSE_REDIS_URL = 'redis://localhost:6379';

/** A shell override is honoured only when it is loopback, so `dev:stack` stays a local-stack tool. */
function localUrl(name, fallback) {
  const value = process.env[name]?.trim();
  if (!value) return fallback;

  let host;
  try {
    host = new URL(value).hostname;
  } catch {
    console.error(`${name} is not a valid URL: ${value}`);
    process.exit(1);
  }

  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
    console.error(
      `${name} points at "${host}", which is not this machine. dev:stack only runs against the ` +
        'compose stack, so unset it (or remove it from backend/.env) and retry.',
    );
    process.exit(1);
  }
  return value;
}

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

// `docker compose version` also proves the daemon-independent CLI exists; `up --wait` proves the
// daemon does.
const dockerCheck = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' });
if (dockerCheck.error?.code === 'ENOENT' || dockerCheck.status !== 0) {
  fail(
    [
      'Cannot find "docker compose". Install Docker Desktop (or the Docker engine + compose plugin),',
      'start it, and run this again. Without Docker, use the in-memory store instead:',
      '  cd backend && npm run dev',
      '',
      'Postgres only (the suite that covers the SQL approval rule and the advisory locks):',
      '  docker compose up -d postgres && cd backend && npm run test:db',
    ].join('\n'),
  );
}

const databaseUrl = localUrl('DATABASE_URL', COMPOSE_DATABASE_URL);
const redisUrl = localUrl('REDIS_URL', COMPOSE_REDIS_URL);

console.log('Starting the local stack (Postgres 16 + Redis 7) from docker-compose.yml …');
const up = spawnSync(
  'docker',
  ['compose', '-f', composeFile, 'up', '-d', '--wait', '--wait-timeout', '120'],
  { stdio: 'inherit' },
);
if (up.status !== 0) {
  fail(
    'docker compose up failed. Is Docker running? Ports 5432/6379 may also already be in use — stop ' +
      'the other Postgres or Redis, or change the port mapping in docker-compose.yml.',
  );
}

console.log('Applying the schema …');
const env = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  REDIS_URL: redisUrl,
  // The API must not render inline, otherwise the queue is never used.
  RUN_WORKER: 'false',
};
const migrate = spawnSync(process.execPath, ['--import', 'tsx', 'src/db/migrate.ts'], {
  cwd: backendRoot,
  env,
  stdio: 'inherit',
});
if (migrate.status !== 0) fail('The migration failed, so the stack was not started.');

console.log(
  [
    '',
    `  store  ${databaseUrl}`,
    `  queue  ${redisUrl}   (API has RUN_WORKER=false; renders go through BullMQ)`,
    '',
    'Press Ctrl+C to stop the API and worker. The containers keep running; `docker compose down`',
    'stops them and keeps the data volumes.',
    '',
  ].join('\n'),
);

const children = [];
let closing = false;

function shutdown(code, reason) {
  if (closing) return;
  closing = true;
  if (reason) console.log(`\n${reason}`);
  for (const child of children) {
    if (child.exitCode === null && !child.killed) child.kill();
  }
  process.exit(code);
}

/** The API and worker both write to stdout; a label keeps the interleaved lines readable. */
function forward(child, label) {
  for (const stream of [child.stdout, child.stderr]) {
    let buffered = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) process.stdout.write(`${label} ${line}\n`);
    });
  }
}

function start(label, args) {
  const child = spawn(process.execPath, args, { cwd: backendRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  forward(child, label);
  child.on('error', (error) => shutdown(1, `${label} could not start: ${error.message}`));
  child.on('exit', (code, signal) => {
    if (!closing) shutdown(code ?? 1, `${label} exited (${signal ?? `code ${code}`}); stopping the rest.`);
  });
  children.push(child);
  return child;
}

process.on('SIGINT', () => shutdown(0, 'Stopping the API and worker.'));
process.on('SIGTERM', () => shutdown(0, 'Stopping the API and worker.'));

// --watch restarts the API on a source edit; the worker is left alone so an in-flight render is not
// killed by an unrelated save.
start('[api]', ['--import', 'tsx', '--watch', 'src/server.ts']);
start('[worker]', ['--import', 'tsx', 'src/workers/renderWorker.ts']);
