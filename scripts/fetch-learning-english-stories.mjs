#!/usr/bin/env node
/**
 * Refresh the Learning English Stories (BBC, A2) course catalog.
 *
 * Source of truth: the official BBC podcast RSS
 *   https://podcasts.files.bbci.co.uk/p02pc9s1.rss
 * (programme https://www.bbc.co.uk/programmes/p02pc9s1, cover p0hxqksj).
 * The feed mixes several sub-series (293 items when checked 2026-12-16):
 * Classic Stories (~110, weekly, ~5 min), English At Work, Alice in
 * Wonderland / Father and Son / Gulliver's Travels / Frankenstein dramas
 * (10 unique episodes each, republished), Our Stories (5, Oct-Nov 2025)
 * and Christmas Stories (4). Since 2026-12-16 the course carries the
 * full ListenLeap set (92 episodes: Classic 78, Our 5, Christmas 4,
 * Alice in Wonderland 5), not just the latest 20 Classic Stories.
 * Only Our/Christmas Stories have BBC Learning English transcript
 * pages; the English sentences in the per-episode JSON come from the
 * ListenLeap ASR subtitle JSON (or local Whisper for the original 20),
 * proofread by hand, and the vocabulary is picked from the story.
 * MP3s are never committed.
 *
 * Playback: BBC mediaselector audio is unreachable from mainland China,
 * so episodes are matched to the ListenLeap mirror
 * (static.listenleap.com) by the BBC vpid embedded in its downloadUrl.
 * ListenLeap's copy of this show stops at 2026-04-17 and skips a few
 * episodes, so the catalog takes every mirrored episode of the four
 * story sub-series; newer unmirrored episodes are skipped rather than
 * shipped with China-unreachable audio. Previous catalog entries are
 * always kept. Re-run later to pick up newer episodes once ListenLeap
 * catches up (ready episodes are preserved).
 *
 * Usage: node scripts/fetch-learning-english-stories.mjs [--limit=200]
 *
 * Regenerates public/data/learning-english-stories/episodes.json,
 * preserving ready status and mirrorUrl, and writes a skeleton
 * per-episode JSON for new episodes. Existing per-episode files are
 * never overwritten.
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public/data/learning-english-stories');
const EP_DIR = join(OUT_DIR, 'episodes');
const RSS_URL = 'https://podcasts.files.bbci.co.uk/p02pc9s1.rss';
const PROGRAMME_PID = 'p02pc9s1';
const COVER = 'https://ichef.bbci.co.uk/images/ic/672x672/p0hxqksj.jpg';
const SUBSERIES = /^classic stories:/i;
const CATEGORY = '经典故事';
const CATEGORY_BY_PREFIX = [
  [/^classic stories:/i, '经典故事'],
  [/^our stories:/i, '我们的故事'],
  [/^christmas stories:/i, '圣诞故事'],
  [/^alice in wonderland:/i, '爱丽丝梦游仙境'],
];
const categoryOf = (title) =>
  CATEGORY_BY_PREFIX.find(([re]) => re.test(title))?.[1] ?? CATEGORY;
const LL_SHOW_ID = '0KuFCfATcIhZ8sSNdTKUwi'; // Learning English Stories on ListenLeap
const LL_API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8)) || 200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

const decode = (s = '') =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&');

const stripTags = (s = '') =>
  decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

const pick = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? decode(m[1]).trim() : '';
};

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

/** ListenLeap mirror records keyed by BBC vpid (serial, polite delay). */
async function fetchMirrors() {
  const byVpid = new Map();
  let fetched = 0;
  for (let page = 1; ; page += 1) {
    const url = `${LL_API}?showId=${LL_SHOW_ID}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape page ${page}`);
    for (const r of list.records) {
      const vpid = (r.downloadUrl ?? '').match(/vpid\/([a-z0-9]+)/)?.[1];
      if (vpid && r.audioUrl) byVpid.set(vpid, r.audioUrl);
    }
    fetched += list.records.length;
    console.log(`listenleap page ${page}: ${list.records.length} records`);
    if (fetched >= list.total || !list.records.length) break;
    await sleep(800);
  }
  return byVpid;
}

async function main() {
  const rss = await fetchText(RSS_URL);
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  const mirrors = await fetchMirrors();

  const episodes = [];
  let skippedNoMirror = 0;
  for (const item of items) { // RSS order is newest first
    if (episodes.length >= limit) break;
    // Normalise the one "Classic stories:" lowercase-s title in the feed.
    const title = stripTags(pick(item, 'title')).replace(SUBSERIES, 'Classic Stories:');
    if (!CATEGORY_BY_PREFIX.some(([re]) => re.test(title))) continue;
    const pageUrl = pick(item, 'link').replace('http://', 'https://');
    const pid = pageUrl.match(/programmes\/([a-z0-9]+)/)?.[1];
    if (!pid) continue;
    const enclosure = item.match(/<enclosure[^>]*url="([^"]+)"/)?.[1] ?? '';
    const vpid = enclosure.match(/vpid\/([a-z0-9]+)/)?.[1] ?? null;
    const mirrorUrl = vpid ? mirrors.get(vpid) : undefined;
    if (!mirrorUrl) { skippedNoMirror += 1; continue; }
    const date = new Date(pick(item, 'pubDate')).toISOString().slice(0, 10);
    const duration = Number(pick(item, 'itunes:duration')) || null;
    // Description: keep the story blurb, drop newsletter/social promo.
    const description = stripTags(pick(item, 'description'))
      .split(/SUBSCRIBE TO OUR NEWSLETTER|FIND BBC LEARNING ENGLISH HERE|LIKE PODCASTS\?|THE READING ROOM:|SKILLS:/)[0]
      .trim();
    episodes.push({
      id: `les-${pid}`,
      pid,
      title,
      date,
      duration,
      description,
      category: categoryOf(title),
      audioUrl: decode(enclosure).replace('http://', 'https://').replace('/proto/http/', '/proto/https/'),
      pageUrl,
      status: 'catalog', // catalog | skeleton | ready
      mirrorUrl,
    });
  }
  console.log(`selected ${episodes.length} mirrored Classic Stories episodes `
    + `(skipped ${skippedNoMirror} newer unmirrored)`);

  // Preserve ready status / mirrorUrl from the previous catalog and from
  // per-episode files already processed locally.
  const prevMirror = new Map();
  try {
    const prev = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8'));
    for (const e of prev.episodes) if (e.mirrorUrl) prevMirror.set(e.id, e.mirrorUrl);
  } catch { /* first run */ }

  await mkdir(EP_DIR, { recursive: true });
  let made = 0;
  for (const ep of episodes) {
    if (!ep.mirrorUrl && prevMirror.has(ep.id)) ep.mirrorUrl = prevMirror.get(ep.id);
    const file = join(EP_DIR, `${ep.id}.json`);
    if (await exists(file)) {
      try {
        const local = JSON.parse(await readFile(file, 'utf8'));
        ep.status = local.status ?? 'skeleton';
        if (local.mirrorUrl) ep.mirrorUrl = local.mirrorUrl;
        if (local.duration) ep.duration = Math.round(local.duration);
      } catch { /* keep catalog status */ }
    } else {
      // Skeleton: sentences/vocab are filled from a Whisper transcription
      // of the mirror audio (no official BBC transcript exists), then
      // translated, then status set to "ready".
      await writeFile(file, JSON.stringify({
        id: ep.id, pid: ep.pid, title: ep.title, date: ep.date,
        status: 'skeleton',
        audioUrl: ep.audioUrl, pageUrl: ep.pageUrl,
        vocab: [], sentences: [], duration: ep.duration,
        mirrorUrl: ep.mirrorUrl,
      }, null, 2) + '\n');
      ep.status = 'skeleton';
      made += 1;
    }
  }

  // Keep previous catalog entries the RSS/mirror pass no longer selects
  // (e.g. episodes dropped from the RSS window) so ready content is
  // never lost by a refresh.
  try {
    const prev = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8'));
    const have = new Set(episodes.map((e) => e.id));
    for (const e of prev.episodes) if (!have.has(e.id)) episodes.push(e);
    episodes.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  } catch { /* first run */ }

  const catalog = {
    programme: 'Learning English Stories',
    pid: PROGRAMME_PID,
    source: `https://www.bbc.co.uk/programmes/${PROGRAMME_PID}/episodes/downloads`,
    rss: RSS_URL,
    cover: COVER,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  };
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify(catalog, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes `
    + `(${episodes.filter((e) => e.status === 'ready').length} ready, ${made} new skeletons)`);
}

main().catch((err) => { console.error(err); process.exit(1); });
