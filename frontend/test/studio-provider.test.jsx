import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api, triggerUnauthorized } from '../src/api.js';
import { STORAGE } from '../src/constants.js';
import { useStudio } from '../src/studio/StudioContext.jsx';
import { StudioProvider } from '../src/studio/StudioProvider.jsx';

// The provider's only I/O is api() plus the 401 handler, so the whole backend becomes a route map.
vi.mock('../src/api.js', () => {
  const state = { unauthorized: null };
  return {
    api: vi.fn(),
    setUnauthorizedHandler: (handler) => {
      state.unauthorized = handler;
    },
    // Stands in for api() seeing a 401: the provider registers this handler on mount.
    triggerUnauthorized: () => state.unauthorized?.(),
  };
});

const HEALTH = {
  store: 'postgres',
  features: { gemini: true, pexels: true, youtube: true },
  ffmpeg: { available: true },
  scheduler: { armed: true, schedule: '0 8 * * *' },
  defaults: {
    niche: 'Personal finance',
    audience: 'First-time savers',
    language: 'English',
    scriptLength: 700,
    voice: 'en-IN-NeerjaNeural',
  },
  quota: { used: 1, limit: 6, remaining: 5 },
};

const YOUTUBE = {
  configured: true,
  connected: true,
  channelId: 'UCabcdefghij',
  auditPassed: false,
  syntheticMediaDisclosure: true,
  quota: { used: 2, limit: 6, remaining: 4 },
};

/** Renders the pieces of the context these tests assert on, plus two buttons that run actions. */
function Probe() {
  const studio = useStudio();
  return (
    <div>
      <span data-testid="auth">{studio.authRequired ? 'gate' : 'open'}</span>
      <span data-testid="niche">{studio.settings.niche}</span>
      <span data-testid="chips">{studio.chips.map((chip) => chip.text).join(' | ')}</span>
      <span data-testid="topics">{studio.topics.map((topic) => topic.title).join(' | ')}</span>
      <span data-testid="source">{studio.topicSource}</span>
      <span data-testid="toasts">{studio.toasts.map((toast) => toast.message).join(' | ')}</span>
      <button type="button" onClick={() => void studio.run('topics', studio.generateTopics)}>
        generate topics
      </button>
      <button
        type="button"
        onClick={() =>
          void studio.run('upload', () =>
            studio.uploadVideo({ privacyStatus: 'private', confirmed: false }),
          )
        }
      >
        upload
      </button>
    </div>
  );
}

/** Resolves `METHOD /path` keys of `routes`; an unlisted request fails the test loudly. */
function respondWith(routes) {
  api.mockImplementation(async (path, options = {}) => {
    const key = `${options.method || 'GET'} ${path}`;
    const response = routes[key];
    if (response === undefined) throw new Error(`Unexpected request: ${key}`);
    return typeof response === 'function' ? response(options) : response;
  });
}

function signedIn(extra = {}) {
  return {
    'GET /api/session': { authenticated: true, approver: 'Harshal' },
    'GET /api/health': HEALTH,
    'GET /api/youtube/status': YOUTUBE,
    'GET /api/videos?limit=6': { videos: [] },
    ...extra,
  };
}

function renderStudio() {
  return render(
    <StudioProvider>
      <Probe />
    </StudioProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  api.mockReset();
});

afterEach(cleanup);

describe('StudioProvider', () => {
  it('restores the session and loads the workspace', async () => {
    respondWith(signedIn());
    renderStudio();

    await waitFor(() => expect(screen.getByTestId('auth').textContent).toBe('open'));
    await waitFor(() => expect(screen.getByTestId('niche').textContent).toBe('Personal finance'));

    const chips = screen.getByTestId('chips').textContent;
    expect(chips).toContain('Postgres');
    expect(chips).toContain('FFmpeg ready');
    expect(chips).toContain('YouTube connected');
    expect(chips).toContain('Uploads 2/6');
  });

  it('shows the sign-in gate when there is no session', async () => {
    respondWith({ 'GET /api/session': { authenticated: false } });
    renderStudio();

    await waitFor(() => expect(screen.getByTestId('auth').textContent).toBe('gate'));
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('opens the gate when a later call is unauthorized', async () => {
    respondWith(signedIn());
    renderStudio();

    await waitFor(() => expect(screen.getByTestId('auth').textContent).toBe('open'));

    act(() => triggerUnauthorized());
    expect(screen.getByTestId('auth').textContent).toBe('gate');
  });

  it('generates topics from the loaded channel settings', async () => {
    respondWith(
      signedIn({
        'POST /api/topics': {
          source: 'gemini',
          topics: [{ title: 'Emergency funds' }, { title: 'Credit scores' }],
        },
      }),
    );
    renderStudio();

    await waitFor(() => expect(screen.getByTestId('niche').textContent).toBe('Personal finance'));
    fireEvent.click(screen.getByRole('button', { name: 'generate topics' }));

    await waitFor(() =>
      expect(screen.getByTestId('topics').textContent).toBe('Emergency funds | Credit scores'),
    );
    expect(screen.getByTestId('source').textContent).toBe('AI generated');

    const [, options] = api.mock.calls.find(([path]) => path === '/api/topics');
    expect(options).toEqual({
      method: 'POST',
      body: { niche: 'Personal finance', audience: 'First-time savers', language: 'English' },
    });
  });

  it('refuses to upload before the reviewer confirms', async () => {
    localStorage.setItem(STORAGE.video, 'vid-1');
    respondWith(
      signedIn({
        'GET /api/videos/vid-1': { video: { id: 'vid-1', topic: 'Emergency funds' }, logs: [], jobs: [] },
      }),
    );
    renderStudio();

    await waitFor(() => expect(screen.getByTestId('auth').textContent).toBe('open'));
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/videos/vid-1'));

    fireEvent.click(screen.getByRole('button', { name: 'upload' }));

    await waitFor(() =>
      expect(screen.getByTestId('toasts').textContent).toContain(
        'Tick the review checkbox before uploading.',
      ),
    );
    expect(api.mock.calls.some(([path]) => path === '/api/upload')).toBe(false);
  });
});
