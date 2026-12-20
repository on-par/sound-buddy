import { describe, it, expect, afterEach, vi } from 'vitest';
import { handleDownload, DOWNLOAD_PATH } from './download-worker';
import { GITHUB_RELEASES_PAGE_URL } from './lib/latest-manifest';
import downloadWorker from './download-worker';

const validManifest = {
  schemaVersion: 1,
  version: '1.4.2',
  channel: 'stable',
  notesSummary: 'Bug fixes and performance improvements.',
  releaseUrl: 'https://github.com/on-par/sound-buddy-releases/releases/tag/v1.4.2',
  artifactUrl: 'https://github.com/on-par/sound-buddy-releases/releases/download/v1.4.2/Sound.Buddy-1.4.2-arm64-mac.zip',
  artifactSizeBytes: 123456789,
  sha256: 'a'.repeat(64),
  publishedAt: '2026-07-01T12:00:00Z',
};

const dmgUrl = 'https://github.com/on-par/sound-buddy-releases/releases/download/v1.4.2/Sound.Buddy-1.4.2-arm64.dmg';

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, ...init });
}

/** Fetch double: serves `manifest` for the manifest GET and delegates the dmg HEAD probe to `head`. */
function fetchWith(manifest: unknown, head: () => Promise<Response>) {
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === 'HEAD' ? head() : jsonResponse(manifest),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('handleDownload', () => {
  it.each([200, 302])('redirects to the dmg when its HEAD probe answers %i', async (status) => {
    const fetchImpl = fetchWith(validManifest, async () => new Response(null, { status }));

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(dmgUrl);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(fetchImpl).toHaveBeenCalledWith(dmgUrl, expect.objectContaining({ method: 'HEAD' }));
  });

  it.each([404, 500])('falls back to the zip when the dmg HEAD probe answers %i', async (status) => {
    const fetchImpl = fetchWith(validManifest, async () => new Response(null, { status }));

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(validManifest.artifactUrl);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('falls back to the zip when the dmg HEAD probe throws (network error or timeout)', async () => {
    const fetchImpl = fetchWith(validManifest, async () => {
      throw new Error('timed out');
    });

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(validManifest.artifactUrl);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('redirects to the artifactUrl without probing when no dmg URL can be derived', async () => {
    const artifactUrl = 'https://github.com/on-par/sound-buddy-releases/releases/download/v1.4.2/Sound.Buddy-1.4.2-x64-mac.zip';
    const fetchImpl = fetchWith({ ...validManifest, artifactUrl }, async () => new Response(null, { status: 200 }));

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(artifactUrl);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('falls back to the releases page when the manifest fetch is non-ok', async () => {
    const fetchImpl = vi.fn(async () => new Response('not found', { status: 404 }));

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(GITHUB_RELEASES_PAGE_URL);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('falls back to the releases page when the fetch rejects (network error)', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(GITHUB_RELEASES_PAGE_URL);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('falls back to the releases page when the response body is invalid JSON', async () => {
    const fetchImpl = vi.fn(async () => new Response('not json', { status: 200 }));

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(GITHUB_RELEASES_PAGE_URL);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('falls back to the releases page when the manifest JSON fails validation', async () => {
    const fetchImpl = fetchWith({ ...validManifest, sha256: 'bad' }, async () => new Response(null, { status: 200 }));

    const response = await handleDownload(fetchImpl);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(GITHUB_RELEASES_PAGE_URL);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('DOWNLOAD_PATH', () => {
  it('is /download', () => {
    expect(DOWNLOAD_PATH).toBe('/download');
  });
});

describe('default export fetch handler', () => {
  it('routes /download through handleDownload using the global fetch', async () => {
    vi.stubGlobal(
      'fetch',
      fetchWith(validManifest, async () => new Response(null, { status: 302 })),
    );
    const env = { ASSETS: { fetch: vi.fn() } };

    const response = await downloadWorker.fetch(new Request('https://soundbuddy.online/download'), env);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(dmgUrl);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it('delegates every other path to env.ASSETS.fetch untouched', async () => {
    const assetsResponse = new Response('asset body', { status: 200 });
    const assetsFetch = vi.fn(async () => assetsResponse);
    const env = { ASSETS: { fetch: assetsFetch } };
    const request = new Request('https://soundbuddy.online/anything-else');

    const response = await downloadWorker.fetch(request, env);

    expect(assetsFetch).toHaveBeenCalledWith(request);
    expect(response).toBe(assetsResponse);
  });

  it.each(['/about', '/no-such-page', '/download/extra', '/api/waitlist'])(
    'passes %s to the assets layer and keeps its 404 status instead of answering 200 itself',
    async (path) => {
      const notFound = new Response('<h1>Page not found</h1>', { status: 404 });
      const env = { ASSETS: { fetch: vi.fn(async () => notFound) } };

      const response = await downloadWorker.fetch(new Request(`https://soundbuddy.online${path}`), env);

      expect(response.status).toBe(404);
      expect(env.ASSETS.fetch).toHaveBeenCalledOnce();
    },
  );
});
