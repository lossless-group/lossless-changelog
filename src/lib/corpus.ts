/**
 * corpus.ts — where the entry markdown comes from. The only module that reads it.
 *
 * Two layers, the same design as lossless-toolkit-site's corpus.ts:
 *
 *   1. BASELINE: the committed copy under `src/stream/<slug>/`, written by
 *      `pnpm sync` and bundled at build time through `import.meta.glob`. A
 *      cold instance renders from this at once, with no network.
 *   2. OVERLAY: each declared stream's changelog directory at the head the push
 *      ledger (github.ts) holds for it. Nothing is asked of GitHub until a push
 *      moves the ledger. Then only the moved streams are listed, at their new
 *      commit, and only entries whose blob sha differs are fetched. Listings
 *      and blobs are addressed by sha, so the whole fleet fetches each once.
 *      Deletions fall out because the remote listing is the list of record.
 *
 * A push reaches the site without a rebuild: lossless-hook-relay wakes
 * `/api/content-hook`, which records the touched streams' new head in the
 * ledger and purges the CDN, and the next render on any instance syncs them.
 * Re-running `pnpm sync` only shrinks what a cold instance has to fetch; it
 * is never required for freshness.
 *
 * Fetched entries get exactly the treatment scripts/sync-streams.mjs gives
 * them — the same path denylist, the same roll-up guard, the same provenance
 * stamp — so a live entry and a synced one are byte-identical.
 *
 * Never throws into a page. A stream that fails keeps its last good snapshot.
 */
import manifestRaw from "../config/streams.yaml?raw";
import { parse as parseYaml } from "yaml";
import { gh, headOf, ledgerStamp, remember, token } from "./github";

const BASELINE = import.meta.glob<string>("../stream/**/*.md", {
  eager: true,
  query: "?raw",
  import: "default",
});

interface StreamSource {
  slug: string;
  repo: string;
  ref: string;
  path: string;
  enabled?: boolean;
}

export const SOURCES: StreamSource[] = (parseYaml(manifestRaw).streams as StreamSource[]).filter(
  (s) => s.enabled !== false,
);

const env = (k: string): string | undefined => (import.meta.env as any)[k] ?? process.env[k];
// CONTENT_SOURCE=baseline pins the committed copy: offline dev, and builds.
const pinned = () => env("CONTENT_SOURCE") === "baseline";

/* ------------------------------------------------------------------ state -- */

interface Held {
  sha: string | undefined;
  text: string;
}

interface StreamState {
  files: Map<string, Held>;
  /** The commit `files` reflects. Unset: the committed baseline. */
  sha?: string;
}

const FROM_SHA = /^from_sha:\s*(\S+)/m;

const state = new Map<string, StreamState>();
for (const s of SOURCES) state.set(s.slug, { files: new Map() });
for (const [key, text] of Object.entries(BASELINE)) {
  const m = key.match(/\/stream\/([^/]+)\/(.+\.md)$/);
  const st = m && state.get(m[1]);
  if (st) st.files.set(m[2], { sha: text.match(FROM_SHA)?.[1], text });
}

/** Bumped whenever any stream's files change, so derived models rebuild. */
let version = 0;
export const corpusVersion = () => version;

/** Every held entry, keyed `../stream/<slug>/<name>.md` like the glob was. */
export function corpusFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [slug, st] of state) for (const [name, h] of st.files) out[`../stream/${slug}/${name}`] = h.text;
  return out;
}

/* ----------------------------------------------------------------- GitHub -- */

/**
 * One file's source text. A blob is addressed by its sha, so it is fetched
 * once for every instance (see github.ts) and memoized here per instance.
 */
const blobs = new Map<string, Promise<string>>();
function blobText(repo: string, sha: string): Promise<string> {
  const key = `${repo}@${sha}`;
  if (!blobs.has(key)) {
    blobs.set(
      key,
      remember(`blob:${key}`, async () => {
        const res = await gh(`/repos/${repo}/git/blobs/${sha}`, { raw: true });
        if (!res.ok) throw new Error(`GitHub ${res.status} reading blob ${sha}`);
        return res.text;
      }).catch((e) => {
        blobs.delete(key);
        throw e;
      }),
    );
  }
  return blobs.get(key)!;
}

/* ---------------------------------------------- sync-streams.mjs, mirrored -- */

// Exclusion layer 2 (path denylist) and layer 3 (roll-up guard). Keep in step
// with scripts/sync-streams.mjs.
const DENY = [
  /(^|\/)splash\//,
  /(^|\/)dist\//,
  /(^|\/)node_modules\//,
  /(^|\/)generated-content\//,
  /(^|\/)changelog--(code|laerdal)\//,
  /(^|\/)skills\//,
];
const ROLLUP_KEYS = /^(from|from_path):/m;

function frontmatterOf(text: string): string | null {
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  return end === -1 ? null : text.slice(0, end + 4);
}

function stamp(s: StreamSource, name: string, sha: string, raw: string): string {
  const head = `from: ${s.slug}\nfrom_path: ${name}\nfrom_repo: ${s.repo}\nfrom_ref: ${s.ref}\nfrom_sha: ${sha}\n`;
  return raw.startsWith("---") ? raw.replace(/^---\n/, `---\n${head}`) : `---\n${head}---\n\n${raw}`;
}

/* ------------------------------------------------------------------- sync -- */

interface Listed {
  name: string;
  path: string;
  sha: string;
}

/** The stream's markdown entries at one commit. Fetched once for the fleet. */
function listing(s: StreamSource, head: string): Promise<Listed[]> {
  const dir = s.path.replace(/\/$/, "");
  return remember(`listing:${s.repo}@${head}:${dir}`, async () => {
    const res = await gh(`/repos/${s.repo}/contents/${dir}?ref=${head}`);
    if (!res.ok) throw new Error(`GitHub ${res.status} listing ${s.repo}@${head.slice(0, 7)}/${dir}`);
    const body = res.json();
    if (!Array.isArray(body)) throw new Error(`${s.slug}: expected a directory listing`);
    return (body as { type: string; name: string; path: string; sha: string }[])
      .filter((f) => f.type === "file" && f.name.endsWith(".md") && !DENY.some((re) => re.test(f.path)))
      .map(({ name, path, sha }) => ({ name, path, sha }));
  });
}

async function syncStream(s: StreamSource, st: StreamState, head: string): Promise<boolean> {
  // Build the whole next snapshot before touching the held one: a failed fetch
  // abandons this stream's sync and keeps the previous snapshot whole.
  const next = new Map<string, Held>();
  await Promise.all(
    (await listing(s, head)).map(async (f) => {
      const held = st.files.get(f.name);
      if (held && held.sha === f.sha) {
        next.set(f.name, held);
        return;
      }
      const raw = await blobText(s.repo, f.sha);
      const fm = frontmatterOf(raw);
      if (fm && ROLLUP_KEYS.test(fm)) return;
      next.set(f.name, { sha: f.sha, text: stamp(s, f.name, f.sha, raw) });
    }),
  );

  const changed =
    next.size !== st.files.size || [...next].some(([name, h]) => st.files.get(name)?.sha !== h.sha);
  if (changed) st.files = next;
  st.sha = head;
  return changed;
}

/** The ledger stamp this instance last brought every stream up to. */
let seen = -1;
let inflight: Promise<void> | null = null;

/**
 * Bring every stream whose ledger head moved up to that head. When no push has
 * landed since this instance last synced, this is one cache read and no
 * GitHub call. Concurrent callers share one sync. Never throws.
 */
export function syncCorpus(): Promise<void> {
  if (pinned() || !token()) return Promise.resolve();
  inflight ??= (async () => {
    const stamp = await ledgerStamp();
    if (stamp === seen) return;
    let changed = 0;
    let rested = false;
    await Promise.all(
      SOURCES.map(async (s) => {
        const st = state.get(s.slug)!;
        try {
          const head = await headOf(`stream:${s.slug}`, s.repo, s.ref);
          if (head !== st.sha && (await syncStream(s, st, head))) changed++;
        } catch (e) {
          rested ||= /resting/.test((e as Error).message);
          console.warn(`[corpus] ${s.slug}: ${(e as Error).message}`);
        }
      }),
    );
    // A stream that failed is retried when the next push moves the ledger. One
    // that was only waiting on the floor is retried on the next render, which
    // costs nothing until the floor lifts.
    if (!rested) seen = stamp;
    if (changed) {
      version++;
      console.log(`[corpus] ${changed} streams moved`);
    }
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
