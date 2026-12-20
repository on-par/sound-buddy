// Cloudflare Worker entry for the site (#502). Resolves /download at request
// time from the latest.json manifest — asset names are versioned, so no static
// link can stay fresh across releases. The manifest's artifactUrl is the zip
// (the auto-update contract); people downloading by hand get the .dmg that sits
// beside it in the same release, when a HEAD probe confirms it is there.
// Otherwise /download serves the zip, and the releases page if the manifest
// itself is unusable.
import {
  LATEST_MANIFEST_URL,
  GITHUB_RELEASES_PAGE_URL,
  resolveDownloadRedirect,
  deriveDmgUrl,
} from './lib/latest-manifest';

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ASSETS: AssetsBinding;
}

export const DOWNLOAD_PATH = '/download';

const MANIFEST_FETCH_TIMEOUT_MS = 10_000;
const DMG_PROBE_TIMEOUT_MS = 5_000;
const HTTP_OK_MIN = 200;
const HTTP_REDIRECT_MAX = 399;

function redirectTo(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      // A cached redirect would pin a stale artifactUrl past the next release.
      'Cache-Control': 'no-store',
    },
  });
}

/** True when the dmg asset answers a HEAD with 2xx/3xx. GitHub answers an existing release asset with a 302 to its storage host, so the redirect is not followed. */
async function dmgExists(fetchImpl: typeof fetch, dmgUrl: string): Promise<boolean> {
  try {
    const response = await fetchImpl(dmgUrl, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(DMG_PROBE_TIMEOUT_MS),
    });
    return response.status >= HTTP_OK_MIN && response.status <= HTTP_REDIRECT_MAX;
  } catch {
    return false;
  }
}

/** Resolves /download by fetching the stable manifest and redirecting to the release's dmg, or to the manifest's zip artifact when the dmg is not there. Degrades to the releases page on any manifest failure. */
export async function handleDownload(fetchImpl: typeof fetch): Promise<Response> {
  try {
    const response = await fetchImpl(LATEST_MANIFEST_URL, {
      redirect: 'follow',
      signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return redirectTo(GITHUB_RELEASES_PAGE_URL);
    }
    const data = await response.json();
    const { location, healthy } = resolveDownloadRedirect(data);
    if (!healthy) return redirectTo(location);
    const dmgUrl = deriveDmgUrl(location);
    if (dmgUrl !== null && (await dmgExists(fetchImpl, dmgUrl))) return redirectTo(dmgUrl);
    return redirectTo(location);
  } catch {
    return redirectTo(GITHUB_RELEASES_PAGE_URL);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === DOWNLOAD_PATH) return handleDownload(fetch);
    return env.ASSETS.fetch(request);
  },
};
