/**
 * github.ts — the one door to the GitHub API, shared by corpus.ts,
 * activity.ts and the content hook.
 *
 * The rule: content moves only when a push lands, and only what changed is
 * fetched. Nothing here re-asks GitHub on a timer.
 * (context-v/issues/Content-Refreshes-On-Timers-Drain-The-GitHub-Token.md at
 * the anchor monorepo.)
 *
 * Everything below lives in Vercel's Runtime Cache, shared by every instance
 * (a per-instance map off Vercel):
 *
 *   1. The PUSH LEDGER. A relay wake-up carries the pushed head (`after`) but
 *      reaches only one instance. The hook writes that head here, then bumps
 *      one stamp. Every instance reads the stamp on each sync — a cache read,
 *      not a GitHub call — and reads the heads only when the stamp moved. A
 *      head the ledger has never seen (a fresh cache) is resolved from GitHub
 *      once for the whole fleet.
 *   2. `remember()`. Anything addressed by a sha (a listing at a commit, a
 *      blob, a commit's line counts, the commits between two heads) can never
 *      change, so it is fetched once for every instance.
 *   3. A floor. Below FLOOR remaining requests in the hour, every instance
 *      stops asking until the window resets and serves what it holds.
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
const YEAR = 365 * 86_400; // Runtime Cache TTLs are in seconds.

const read = async <T>(key: string): Promise<T | null> => {
  try {
    return ((await cache.get(key)) as T | null) ?? null;
  } catch {
    return null;
  }
};
const write = (key: string, value: unknown) => cache.set(key, value, { ttl: YEAR }).catch(() => {});

/* ------------------------------------------------------------------ floor -- */

/** Keep this many requests in the hour for everything else that uses the token. */
const FLOOR = 500;
let pausedUntil = 0;

async function resting(): Promise<boolean> {
  if (Date.now() < pausedUntil) return true;
  const until = await read<number>("paused-until");
  if (until && Date.now() < until) {
    pausedUntil = until;
    return true;
  }
  return false;
}

function watchLimit(res: Response) {
  const remaining = Number(res.headers.get("x-ratelimit-remaining"));
  const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
  if (!Number.isFinite(remaining) || !reset || remaining >= FLOOR || reset <= pausedUntil) return;
  pausedUntil = reset;
  console.warn(`[github] ${remaining} requests left; resting until ${new Date(reset).toISOString()}`);
  cache.set("paused-until", reset, { ttl: Math.max(60, Math.ceil((reset - Date.now()) / 1000)) }).catch(() => {});
}

/* ----------------------------------------------------------------- GitHub -- */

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
  text: string;
  json<T = any>(): T;
}

/** GET a GitHub API path. Throws while the token is resting. */
export async function gh(path: string, opts: { raw?: boolean; accept?: string } = {}): Promise<GhResult> {
  if (await resting()) throw new Error("rate limit floor reached; resting");
  return limited(async () => {
    const headers: Record<string, string> = {
      Accept: opts.accept ?? (opts.raw ? "application/vnd.github.raw" : "application/vnd.github+json"),
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "lossless-changelog",
    };
    const t = token();
    if (t) headers.Authorization = `Bearer ${t}`;
    const res = await fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(15_000) });
    watchLimit(res);
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, json: () => JSON.parse(text) };
  });
}

/**
 * Compute something that can never change once its key is fixed (a value
 * addressed by a sha), once for every instance.
 */
export async function remember<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const hit = await read<{ v: T }>(key);
  if (hit) return hit.v;
  const v = await compute();
  write(key, { v });
  return v;
}

/* ----------------------------------------------------------- push ledger -- */

/** The ledger's stamp: when any head in it last moved. */
export const ledgerStamp = () => read<number>("ledger:stamp").then((s) => s ?? 0);

/**
 * Record pushed heads, then move the stamp so every instance re-reads them.
 * Called only by the content hook.
 */
export async function recordHeads(heads: Record<string, string>) {
  await Promise.all(Object.entries(heads).map(([key, sha]) => cache.set(`head:${key}`, sha, { ttl: YEAR })));
  await cache.set("ledger:stamp", Date.now(), { ttl: YEAR });
}

/**
 * The head a ledger key stands at. A key the ledger has never seen is
 * resolved from GitHub once, for the whole fleet, and recorded. Keys reading
 * the same repo and branch share one resolution (kept an hour, so a stream
 * added later doesn't inherit an old one).
 */
export async function headOf(key: string, repo: string, ref: string): Promise<string> {
  const known = await read<string>(`head:${key}`);
  if (known) return known;
  const seedKey = `seed:${repo}@${ref}`;
  let sha = await read<string>(seedKey);
  if (!sha) {
    let pending = seeding.get(seedKey);
    if (!pending) {
      pending = resolve(repo, ref).finally(() => seeding.delete(seedKey));
      seeding.set(seedKey, pending);
    }
    sha = await pending;
    cache.set(seedKey, sha, { ttl: 3600 }).catch(() => {});
  }
  // Don't overwrite a head a hook recorded meanwhile.
  if (!(await read<string>(`head:${key}`))) write(`head:${key}`, sha);
  return sha;
}

const seeding = new Map<string, Promise<string>>();
async function resolve(repo: string, ref: string): Promise<string> {
  const res = await gh(`/repos/${repo}/commits/${encodeURIComponent(ref)}`, { accept: "application/vnd.github.sha" });
  if (!res.ok) throw new Error(`GitHub ${res.status} resolving ${repo}@${ref}`);
  return res.text.trim();
}
