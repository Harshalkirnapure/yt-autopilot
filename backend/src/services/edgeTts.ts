import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config, paths } from '../config.js';
import { AppError, badRequest, unavailable, upstreamError } from '../utils/errors.js';
import { errorMessage, logger } from '../utils/logger.js';
import { withRetry, withTimeout } from '../utils/retry.js';
import { concatMp3, ffmpegBinary, probeDuration } from './ffmpeg.js';

export interface SpeechResult {
  filePath: string;
  provider: 'edge' | 'gemini' | 'google';
  durationSeconds: number | null;
  bytes: number;
  voice: string;
}

const MAX_CHUNK_CHARS = 2800;

/** Strips markdown, timestamps and stage cues so only spoken words reach the TTS engine. */
export function prepareText(script: string): string {
  return script
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:[^)]*\d+:\d+[^)]*)\)/g, ' ')
    .replace(/[*_#>`~]/g, '')
    .replace(/\r/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function chunkText(text: string, maxChars = MAX_CHUNK_CHARS): string[] {
  if (text.length <= maxChars) return [text];

  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let index = 0; index < sentence.length; index += maxChars) {
        chunks.push(sentence.slice(index, index + maxChars));
      }
      continue;
    }
    if ((current ? `${current} ${sentence}` : sentence).length > maxChars) {
      if (current) chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks.filter((chunk) => chunk.trim().length > 0);
}

interface EdgeTtsInstance {
  generate(text: string, voice?: string, options?: { rate?: string }): Promise<{ audio: Buffer }>;
}

type EdgeTtsConstructor = new (options?: { timeout?: number }) => EdgeTtsInstance;

async function synthesizeWithEdge(text: string, voice: string, outFile: string): Promise<void> {
  // @andresaya/edge-tts follows the current Microsoft endpoint; edge-tts-universal 1.4.0 still
  // points at speech.platform.bing.com, which now refuses every handshake.
  const packageName = '@andresaya/edge-tts';
  let pkg: Record<string, unknown>;
  try {
    pkg = (await import(packageName)) as unknown as Record<string, unknown>;
  } catch (error) {
    throw unavailable(`@andresaya/edge-tts is not installed: ${errorMessage(error)}`);
  }

  const constructor = (pkg.EdgeTTS ?? pkg.default) as EdgeTtsConstructor | undefined;
  if (typeof constructor !== 'function') {
    throw unavailable('@andresaya/edge-tts did not expose an EdgeTTS constructor.');
  }

  const chunks = chunkText(text);
  const partFiles: string[] = [];

  try {
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]!;
      const result = await withRetry(
        () => {
          // A fresh instance per attempt: a socket that already failed cannot be reused.
          const instance = new constructor({ timeout: 45_000 });
          return withTimeout(
            instance.generate(chunk, voice, { rate: config.ttsRate }),
            45_000,
            'Edge TTS did not respond within 45s (Microsoft endpoint unreachable).',
          );
        },
        {
          attempts: 3,
          baseDelayMs: 1200,
          label: `Edge TTS chunk ${index + 1}/${chunks.length}`,
        },
      );
      const buffer = Buffer.isBuffer(result.audio) ? result.audio : Buffer.from(result.audio ?? []);
      if (buffer.byteLength < 512) throw upstreamError('Edge TTS returned an empty audio buffer.');
      const partFile = `${outFile}.part-${index}.mp3`;
      await fsp.writeFile(partFile, buffer);
      partFiles.push(partFile);
    }

    await fsp.rm(outFile, { force: true });
    if (partFiles.length === 1) await fsp.rename(partFiles[0]!, outFile);
    else await concatMp3(partFiles, outFile);
  } finally {
    await Promise.all(partFiles.map((part) => fsp.rm(part, { force: true }).catch(() => undefined)));
  }
}

async function synthesizeWithGoogle(text: string, voice: string, outFile: string): Promise<void> {
  if (!config.googleTtsKey) {
    throw unavailable('GOOGLE_TTS_KEY is not configured, so Google Cloud TTS is unavailable.');
  }

  const languageCode = (voice.match(/^[a-z]{2}-[A-Z]{2}/)?.[0] ?? 'en-US') as string;
  const chunks = chunkText(text, 4500);
  const partFiles: string[] = [];

  try {
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]!;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45_000);
      let response: Response;
      try {
        response = await fetch(
          `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(config.googleTtsKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              input: { text: chunk },
              voice: {
                languageCode,
                ...(config.googleTtsVoice ? { name: config.googleTtsVoice } : {}),
              },
              audioConfig: { audioEncoding: 'MP3', speakingRate: 1.0 },
            }),
            signal: controller.signal,
          },
        );
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        throw new AppError(response.status === 403 ? 401 : 502, `Google TTS failed (${response.status}). ${detail}`, {
          retryable: response.status >= 500 || response.status === 429,
        });
      }

      const payload = (await response.json()) as { audioContent?: string };
      if (!payload.audioContent) throw upstreamError('Google TTS returned no audio content.');

      const partFile = `${outFile}.part-${index}.mp3`;
      await fsp.writeFile(partFile, Buffer.from(payload.audioContent, 'base64'));
      partFiles.push(partFile);
    }

    await fsp.rm(outFile, { force: true });
    if (partFiles.length === 1) await fsp.rename(partFiles[0]!, outFile);
    else await concatMp3(partFiles, outFile);
  } finally {
    await Promise.all(partFiles.map((part) => fsp.rm(part, { force: true }).catch(() => undefined)));
  }
}

function pcmToMp3(pcmPath: string, outFile: string, sampleRate: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegBinary,
      [
        '-y', '-v', 'error',
        '-f', 's16le',
        '-ar', String(sampleRate),
        '-ac', '1',
        '-i', pcmPath,
        '-codec:a', 'libmp3lame',
        '-b:a', '128k',
        outFile,
      ],
      { windowsHide: true },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-800);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new AppError(500, `Could not convert the Gemini audio to MP3: ${stderr.trim()}`));
    });
  });
}

/**
 * Gemini TTS: uses the GEMINI_API_KEY that the script and SEO steps already need, so it keeps
 * working when Microsoft's Edge endpoint blocks or throttles the request. It returns raw PCM, which
 * FFmpeg turns into the same MP3 the rest of the pipeline expects.
 */
async function synthesizeWithGemini(text: string, outFile: string): Promise<void> {
  if (!config.geminiApiKey) {
    throw unavailable('GEMINI_API_KEY is not configured, so Gemini TTS is unavailable.');
  }

  const base = config.geminiBaseUrl.replace(/\/+$/, '');
  const url = `${base}/v1beta/models/${encodeURIComponent(config.geminiTtsModel)}:generateContent`;
  const chunks = chunkText(text, 3000);
  const pcmParts: Buffer[] = [];
  let sampleRate = 24_000;

  for (const chunk of chunks) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.geminiApiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: chunk }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: config.geminiTtsVoice } },
            },
          },
        }),
        signal: controller.signal,
      });
    } catch (error) {
      throw new AppError(502, `Could not reach Gemini TTS: ${errorMessage(error)}`, { retryable: true });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new AppError(502, `Gemini TTS failed (${response.status}). ${detail}`, {
        retryable: response.status === 429 || response.status >= 500,
      });
    }

    const payload = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
      }>;
    };
    const inline = payload.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data) throw upstreamError('Gemini TTS returned no audio content.');

    const rate = Number(/rate=(\d+)/.exec(inline.mimeType ?? '')?.[1]);
    if (Number.isFinite(rate) && rate > 0) sampleRate = rate;
    pcmParts.push(Buffer.from(inline.data, 'base64'));
  }

  const pcmPath = `${outFile}.pcm`;
  await fsp.writeFile(pcmPath, Buffer.concat(pcmParts));
  try {
    await fsp.rm(outFile, { force: true });
    await pcmToMp3(pcmPath, outFile, sampleRate);
  } finally {
    await fsp.rm(pcmPath, { force: true }).catch(() => undefined);
  }
}

export interface SynthesizeInput {
  script: string;
  voice?: string;
  videoId: string;
}

export async function synthesizeSpeech(input: SynthesizeInput): Promise<SpeechResult> {
  const text = prepareText(input.script);
  if (text.length < 20) throw badRequest('The script is too short to turn into a voiceover.');

  const voice = (input.voice ?? config.defaultVoice).trim() || config.defaultVoice;
  const outFile = path.join(paths.audio, `${input.videoId}.mp3`);

  const order: Array<'edge' | 'gemini' | 'google'> =
    config.ttsProvider === 'google'
      ? ['google', 'gemini', 'edge']
      : config.ttsProvider === 'gemini'
        ? ['gemini', 'edge', 'google']
        : ['edge', 'gemini', 'google'];

  let lastError: unknown;

  for (const provider of order) {
    if (provider === 'google' && !config.googleTtsKey) continue;
    if (provider === 'gemini' && !config.geminiApiKey) continue;
    try {
      if (provider === 'edge') await synthesizeWithEdge(text, voice, outFile);
      else if (provider === 'gemini') await synthesizeWithGemini(text, outFile);
      else await synthesizeWithGoogle(text, voice, outFile);

      const stats = await fsp.stat(outFile);
      if (stats.size < 1024) throw upstreamError('The generated MP3 is empty.');
      const durationSeconds = await probeDuration(outFile).catch(() => null);
      const usedVoice = provider === 'gemini' ? config.geminiTtsVoice : voice;

      return { filePath: outFile, provider, durationSeconds, bytes: stats.size, voice: usedVoice };
    } catch (error) {
      lastError = error;
      logger.warn(`${provider} TTS failed for video ${input.videoId}: ${errorMessage(error)}`);
      await fsp.rm(outFile, { force: true }).catch(() => undefined);
    }
  }

  throw lastError instanceof Error ? lastError : upstreamError('Text-to-speech failed for every provider.');
}
