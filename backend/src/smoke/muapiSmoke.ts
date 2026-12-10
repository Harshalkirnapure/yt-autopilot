import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from '../config.js';
import { generateVideoFromImage, muapiConfigured } from '../services/muapi.js';
import { errorMessage } from '../utils/logger.js';

/**
 * Opt-in live check of the Muapi image-to-video path: one real generation, then proof that the
 * MP4 was written to disk. `npm test` must stay offline and key-free, so this runs on its own
 * (`npm run smoke:muapi`) and exits 0 with a SKIP line when MUAPI_API_KEY is missing.
 *
 * Usage:
 *   npm run smoke:muapi
 *   npm run smoke:muapi -- "https://example.com/frame.jpg" "Camera slowly pushes in"
 */

const DEFAULT_IMAGE_URL = 'https://images.pexels.com/photos/1108099/pexels-photo-1108099.jpeg';
const DEFAULT_PROMPT =
  'A calm cinematic shot: the camera slowly pushes in while warm sunlight shifts across the scene.';

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  if (!muapiConfigured()) {
    console.log('SKIP  Muapi smoke test not run: MUAPI_API_KEY is not set.');
    console.log('      Add the key to backend/.env, then run "npm run smoke:muapi".');
    return;
  }

  const imageUrl = (process.argv[2] ?? process.env.MUAPI_SMOKE_IMAGE_URL ?? DEFAULT_IMAGE_URL).trim();
  const prompt = (process.argv[3] ?? process.env.MUAPI_SMOKE_PROMPT ?? DEFAULT_PROMPT).trim();

  console.log(`INFO  Model ${config.muapiI2vModel} · timeout ${Math.round(config.muapiTimeoutMs / 1000)}s`);
  console.log(`STEP  Submitting image-to-video for ${imageUrl}`);
  console.log('      A real generation usually takes 1-5 minutes; the script waits.');

  const startedAt = Date.now();
  const result = await generateVideoFromImage({ imageUrl, prompt, aspectRatio: '16:9' });

  console.log(`INFO  Request ${result.requestId} finished in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  console.log(`INFO  Source ${result.sourceUrl}`);

  const stat = fs.statSync(result.filePath, { throwIfNoEntry: false });
  check(stat !== undefined, `The generation succeeded but ${result.filePath} does not exist.`);
  check(stat.size > 0, `The saved clip is empty: ${result.filePath}`);
  check(
    result.filePath.toLowerCase().endsWith('.mp4'),
    `The saved file is not an MP4: ${result.filePath}`,
  );

  console.log(
    `PASS  Saved uploads/${path.relative(paths.uploads, result.filePath)} (${Math.round(stat.size / 1024)} KB)`,
  );
  console.log('PASS  Muapi image-to-video path works. The clip is in backend/uploads/clips for FFmpeg.');
}

main().catch((error: unknown) => {
  console.error(`\nFAIL  ${errorMessage(error)}`);
  process.exitCode = 1;
});
