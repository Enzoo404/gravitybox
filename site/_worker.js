const REPO = "Enzoo404/gravitybox";
const RELEASES_LATEST_PAGE = `https://github.com/${REPO}/releases/latest`;
const GITHUB_API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const TAG_RE = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CACHE_KEY_URL = "https://gravitybox.zanenx.com/__cache/github-latest-v1";
const NEGATIVE_CACHE_TTL_SEC = 60;
const NEGATIVE_CACHE_SENTINEL = { __negative: true };

const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function withSecurityHeaders(response, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function safeDownloadUrl(raw, tag) {
  if (typeof raw !== "string" || !tag) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.origin !== "https://github.com" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const expectedPrefix = `/${REPO}/releases/download/${tag}/`;
    if (!parsed.pathname.startsWith(expectedPrefix) || parsed.pathname.length <= expectedPrefix.length) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function safeReleaseUrl(raw) {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.origin !== "https://github.com" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    if (!parsed.pathname.startsWith(`/${REPO}/releases/`)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function parseLatestRelease(data) {
  if (!data || typeof data !== "object" || data.draft || data.prerelease) return null;
  const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
  if (!TAG_RE.test(tag)) return null;
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const pick = (suffix) => {
    const item = assets.find(
      (a) => a && typeof a.name === "string" && a.name.toLowerCase().endsWith(suffix),
    );
    return item ? safeDownloadUrl(item.browser_download_url, tag) : null;
  };
  const releaseUrl = safeReleaseUrl(data.html_url) || RELEASES_LATEST_PAGE;
  return {
    ok: true,
    tag,
    version: tag.replace(/^v/, ""),
    publishedAt: typeof data.published_at === "string" ? data.published_at : null,
    releaseUrl,
    assets: {
      macDmg: pick("-arm64.dmg"),
      macDmgSha256: pick("-arm64.dmg.sha256"),
      winExe: pick("-win-x64-setup.exe"),
      winExeSha256: pick("-win-x64-setup.exe.sha256"),
      winZip: pick("-win-x64.zip"),
      winZipSha256: pick("-win-x64.zip.sha256"),
    },
  };
}

async function putCachedLatest(cache, cacheReq, payload, maxAgeSec, ctx) {
  if (!cache) return;
  const toStore = new Response(JSON.stringify(payload), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${maxAgeSec}`,
    },
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(cache.put(cacheReq, toStore));
  else await cache.put(cacheReq, toStore);
}

async function resolveLatestRelease(ctx) {
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheReq = new Request(CACHE_KEY_URL);
  if (cache) {
    const hit = await cache.match(cacheReq);
    if (hit) {
      try {
        const cached = await hit.json();
        if (cached && cached.__negative === true) return null;
        if (cached && cached.ok === true && typeof cached.tag === "string") return cached;
      } catch {}
    }
  }

  try {
    const res = await fetch(GITHUB_API_LATEST, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "GravityBox-Site/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await putCachedLatest(cache, cacheReq, NEGATIVE_CACHE_SENTINEL, NEGATIVE_CACHE_TTL_SEC, ctx);
      return null;
    }
    const parsed = parseLatestRelease(await res.json());
    if (!parsed) {
      await putCachedLatest(cache, cacheReq, NEGATIVE_CACHE_SENTINEL, NEGATIVE_CACHE_TTL_SEC, ctx);
      return null;
    }
    await putCachedLatest(cache, cacheReq, parsed, 600, ctx);
    return parsed;
  } catch {
    await putCachedLatest(cache, cacheReq, NEGATIVE_CACHE_SENTINEL, NEGATIVE_CACHE_TTL_SEC, ctx);
    return null;
  }
}

function isPublicImageAsset(pathname, response) {
  if (!response.ok) return false;
  const contentType = (response.headers.get("Content-Type") || "").toLowerCase();
  if (contentType.startsWith("image/")) return true;
  return (
    pathname === "/og-cover.png" ||
    pathname === "/brand-mark.png" ||
    /^\/brands\/[a-z0-9._-]+\.(?:png|webp|jpg|jpeg|svg)$/i.test(pathname)
  );
}

const DOWNLOAD_MAP = {
  "/download/mac": "macDmg",
  "/download/win": "winExe",
  "/download/win-zip": "winZip",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname, search } = url;

    // 1. Legacy /donate redirects to /#support (preserving ?lang / ?theme query params)
    if (pathname === "/donate" || pathname === "/donate/" || pathname === "/donate.html") {
      return withSecurityHeaders(
        new Response(null, {
          status: 301,
          headers: {
            Location: `${url.origin}/${search}#support`,
          },
        }),
      );
    }

    // 2. Edge-cached GitHub latest public release metadata
    if (pathname === "/api/latest") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return withSecurityHeaders(
          new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD" },
          }),
        );
      }
      const latest = await resolveLatestRelease(ctx);
      const body = latest || { ok: false, releaseUrl: RELEASES_LATEST_PAGE, assets: {} };
      return withSecurityHeaders(
        new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": latest
              ? "public, max-age=300, s-maxage=600, stale-while-revalidate=3600"
              : "public, max-age=60",
          },
        }),
      );
    }

    // 3. Permanent edge download shortlinks (/download/mac, /download/win, /download/win-zip)
    if (Object.prototype.hasOwnProperty.call(DOWNLOAD_MAP, pathname)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return withSecurityHeaders(
          new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD" },
          }),
        );
      }
      const latest = await resolveLatestRelease(ctx);
      const key = DOWNLOAD_MAP[pathname];
      const target = (latest && latest.assets && latest.assets[key]) || RELEASES_LATEST_PAGE;
      return withSecurityHeaders(
        new Response(null, {
          status: 302,
          headers: {
            Location: target,
            "Cache-Control": "no-store",
          },
        }),
      );
    }

    // 4. Serve static Pages assets with full security headers (allow cross-origin embedding for public images)
    const assetRes = await env.ASSETS.fetch(request);
    return withSecurityHeaders(
      assetRes,
      isPublicImageAsset(pathname, assetRes) ? { "Cross-Origin-Resource-Policy": "cross-origin" } : {},
    );
  },
};
