// Wake-up receiver for lossless-hook-relay, the same contract as
// lossless-toolkit-site and client-portals-site.
//
// The relay forwards { repo, ref, before, after, forced }, signed with
// RELAY_FORWARD_SECRET. We find the streams that read the pushed repo and
// branch and ask GitHub which of their changelog directories the push touched.
// The pushed head goes into the push ledger (lib/github.ts) for the repo's
// activity and for each touched stream, so every instance — not only the one
// this request landed on — syncs exactly those on its next render. Untouched
// streams keep their head and are never re-listed.
export const prerender = false;

import type { APIRoute } from 'astro';
import { waitUntil } from '@vercel/functions';
import { SOURCES } from '../../lib/corpus';
import { COUNTED_REPOS as COUNTED, countsPush } from '../../lib/activity';
import { verify } from '../../lib/hook-signature';
import { gh, recordHeads } from '../../lib/github';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const env = (k: string): string | undefined => (import.meta.env as any)[k] ?? process.env[k];

/** The changed paths of a push, or null when we can't tell (or the token is resting). */
async function changedPaths(repo: string, before?: string, after?: string): Promise<string[] | null> {
  if (!before || !after || /^0+$/.test(before) || /^0+$/.test(after)) return null;
  try {
    const res = await gh(`/repos/${repo}/compare/${before}...${after}`);
    if (!res.ok) return null;
    const files = (res.json().files ?? []) as { filename: string; previous_filename?: string }[];
    if (files.length >= 300) return null; // GitHub truncates compare at 300 files
    return files.flatMap((f) => [f.filename, f.previous_filename].filter((p): p is string => !!p));
  } catch {
    return null;
  }
}

/** Whether a path is an entry of a stream reading `dir` ("" is the repo root). */
const inDir = (path: string, dir: string) =>
  dir ? path.startsWith(dir.endsWith('/') ? dir : `${dir}/`) : !path.includes('/');

export const POST: APIRoute = async (context) => {
  if (context.cache.enabled) context.cache.set(false);
  const raw = await context.request.text();
  if (!verify(raw, context.request.headers.get('x-relay-signature-256'), env('RELAY_FORWARD_SECRET'))) {
    return json(401, { error: 'bad signature' });
  }

  let body: { repo?: string; ref?: string; before?: string; after?: string };
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: 'bad json' });
  }

  const repo = body.repo?.toLowerCase();
  const streams = SOURCES.filter(
    (s) => s.repo.toLowerCase() === repo && (!body.ref || body.ref === `refs/heads/${s.ref}`),
  );
  // A stats-only repo (streams.yaml `stats_only:`) has no streams but still
  // moves the totals.
  const counted = !!repo && countsPush(repo, body.ref);
  if (!repo || (!streams.length && !counted)) return new Response(null, { status: 204 });

  const paths = await changedPaths(body.repo!, body.before, body.after);
  const touched = paths ? streams.filter((s) => paths.some((p) => inDir(p, s.path))) : streams;

  const slugs = touched.map((s) => s.slug);
  const after = body.after && !/^0+$/.test(body.after) ? body.after : null;
  if (after) {
    const heads: Record<string, string> = Object.fromEntries(slugs.map((slug) => [`stream:${slug}`, after]));
    const countedRepo = counted ? COUNTED.find((r) => r.toLowerCase() === repo) : undefined;
    if (countedRepo) heads[`repo:${countedRepo}`] = after;
    if (Object.keys(heads).length) await recordHeads(heads);
  }
  if (context.cache.enabled) await context.cache.invalidate({ tags: ['content'] });

  // Warm the front door and each touched stream, so the first reader after a
  // push doesn't pay for the sync. A render that began before the ledger
  // moved can re-cache an old page, so purge once more a few seconds later.
  const origin = new URL(context.request.url).origin;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const warmAll = () =>
    Promise.allSettled(
      ['/', ...touched.map((s) => `/stream/${s.slug}/`)].map((p) =>
        fetch(origin + p, { headers: { 'user-agent': 'content-hook-warmer' } }),
      ),
    );
  const cache = context.cache;
  const warm = sleep(1500)
    .then(warmAll)
    .then(() => sleep(10_000))
    .then(async () => {
      if (cache.enabled) await cache.invalidate({ tags: ['content'] });
      await warmAll();
    });
  try {
    waitUntil(warm);
  } catch {
    /* not on Vercel: let it run */
  }

  return json(202, { purged: true, streams: slugs, cache: context.cache.enabled });
};
