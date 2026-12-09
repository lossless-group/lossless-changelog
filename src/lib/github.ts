/**
 * github.ts — the one door to the GitHub API, shared by corpus.ts and activity.ts.
 *
 * Every Vercel instance used to start with empty memory: no ETags, no fetched
 * blobs, no commit details. A cold instance re-listed all 48 streams, re-read
 * every branch head unconditionally, and fetched every commit made since the
 * baseline scan, one request each — about 1,300 requests per cold start once
 * the baseline was two weeks old, from a token whose 5,000 an hour is shared
 * with every other site and the operator's own `gh`. A few cold starts an
 * hour spent all of it.
 *
 * Three things here stop that, and all of them live in Vercel's Runtime
 * Cache, so they are shared by every instance (in-memory off Vercel):
 *
 *   1. ETags. A GET remembers its ETag and body. The next GET, from any
 *      instance, is conditional, and a 304 — free against the rate limit —
 *      is answered from the stored body.
 *   2. `remember()`. Anything addressed by a sha (a blob's text, a commit's
 *      line counts, the commits between two heads) can never change, so it
 *      is fetched once for the whole fleet.
 *   3. A floor. When fewer than FLOOR requests remain in the hour, every
 *      instance stops asking until the window resets and serves what it holds.
 */
import { getCache } from "@vercel/functions";

const env = (k: string): string | undefined => (import.meta.env as any)[k] ?? process.env[k];
export const token = () => env("GITHUB_TOKEN") ?? env("GITHUB_API_TOKEN");

type Cache = ReturnType<typeof getCache>;
const memory = new Map<string, unknown>();
/** The shared cache, or a per-instance map when none can be had. */
const cache: Pick<Cache, "get" | "set"> = (() => {
  try {
    return getCache({ namespace: "lossless-changelog-github" });
  } catch {
    return {
      get: async (k: string) => memory.get(k) ?? null,
      set: async (k: string, v: unknown) => void memory.set(k, v),
    } as Pick<Cache, "get" | "set">;
  }
})();
const MONTH = 30 * 86_400; // Runtime Cache TTLs are in seconds.

/** Keep this many requests in the hour for everything else that uses the token. */
const FLOOR = 500;
let pausedUntil = 0;

/** Whether the token is resting near its limit. Checks the fleet-wide flag too. */
export async function resting(): Promise<boolean> {
  if (Date.now() < pausedUntil) return true;
  try {
    const until = (await cache.get("paused-until")) as number | null;
    if (until && Date.now() < until) {
      pausedUntil = until;
      return true;
    }
  } catch {
    /* cache unavailable: fall back to this instance's own view */
  }
  return false;
}

function watchLimit(res: Response) {
  const remaining = Number(res.headers.get("x-ratelimit-remaining"));
  const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
  if (!Number.isFinite(remaining) || !reset || remaining >= FLOOR) return;
  if (reset <= pausedUntil) return;
  pausedUntil = reset;
  console.warn(`[github] ${remaining} requests left; resting until ${new Date(reset).toISOString()}`);
  cache
    .set("paused-until", reset, { ttl: Math.max(60, Math.ceil((reset - Date.now()) / 1000)) })
    .catch(() => {});
}

// At most 8 requests in flight per instance.
let active = 0;
const queue: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 8) await new Promise<void>((r) => queue.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    queue.shift()?.();
  }
}

export interface GhResult {
  status: number;
  ok: boolean;
  /** True when GitHub answered 304 and the body came from the shared cache. */
  unchanged: boolean;
  /** The ETag this body carries, whether fresh or from the shared cache. */
  etag?: string;
  text: string;
  json<T = any>(): T;
}

interface Stored {
  etag: string;
  text: string;
}

const result = (status: number, text: string, etag?: string, unchanged = false): GhResult => ({
  status,
  ok: status >= 200 && status < 300,
  unchanged,
  etag,
  text,
  json: () => JSON.parse(text),
});

/**
 * GET a GitHub API path. Conditional whenever any instance has fetched it
 * before. Throws while the token is resting, so callers keep what they hold.
 */
export async function gh(
  path: string,
  opts: { raw?: boolean; accept?: string; conditional?: boolean } = {},
): Promise<GhResult> {
  if (await resting()) throw new Error("rate limit floor reached; resting");
  const accept = opts.accept ?? (opts.raw ? "application/vnd.github.raw" : "application/vnd.github+json");
  const key = `etag:${accept}:${path}`;
  const conditional = opts.conditional !== false;

  let stored: Stored | null = null;
  if (conditional) {
    try {
      stored = (await cache.get(key)) as Stored | null;
    } catch {
      stored = null;
    }
  }

  return limited(async () => {
    const headers: Record<string, string> = {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "lossless-changelog",
    };
    const t = token();
    if (t) headers.Authorization = `Bearer ${t}`;
    if (stored?.etag) headers["If-None-Match"] = stored.etag;

    const res = await fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(15_000) });
    watchLimit(res);

    if (res.status === 304 && stored) return result(200, stored.text, stored.etag, true);
    const text = await res.text();
    const etag = res.headers.get("etag") ?? undefined;
    if (conditional && res.ok && etag) {
      cache.set(key, { etag, text } satisfies Stored, { ttl: MONTH }).catch(() => {});
    }
    return result(res.status, text, etag);
  });
}

/**
 * Compute something that can never change once its key is fixed (a value
 * addressed by a sha), once for every instance. `null` results are kept too.
 */
export async function remember<T>(key: string, compute: () => Promise<T>): Promise<T> {
  try {
    const hit = (await cache.get(key)) as { v: T } | null;
    if (hit) return hit.v;
  } catch {
    /* cache unavailable: compute */
  }
  const v = await compute();
  cache.set(key, { v }, { ttl: MONTH }).catch(() => {});
  return v;
}
