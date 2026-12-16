#!/usr/bin/env node
/**
 * Refresh / backfill the ListenLeap "日常用语" (Everyday Phrases) courses:
 * US Family Parent-Child English 8000 Sentences, Business English 900
 * Sentences, and US Elementary School English 1A/1B/2A/2B.
 *
 * These are sentence-drill / graded-reader audio courses with no public
 * RSS or official feed we could verify, so the episode list and audio
 * come from the public ListenLeap front-api (no login):
 *   GET /front-api/podcast/getShowEpisodes?showId=<id>&pageCurrent=&pageSize=
 * Records carry audioUrl (ListenLeap mirror on static.listenleap.com),
 * subtitlesUrl (ASR subtitle JSON: sentence segments with word timings
 * and a machine Chinese translation), and no downloadUrl (original
 * direct link), so audioUrl falls back to the mirror and mirrorUrl is
 * the same URL. If a downloadUrl appears later it is picked up as
 * audioUrl automatically.
 *
 * There is no weekly cadence to follow (static textbook material):
 * this script keeps each catalog's existing episodes, refreshes their
 * mirrorUrl/duration/title, and can backfill the next episodes in
 * course order as skeletons (empty sentences/vocab, status
 * "skeleton"). Fill skeletons from the subtitlesUrl JSON (English
 * segments + timestamps), proofread, translate, then flip status to
 * "ready" in both the catalog and the per-episode JSON.
 * Existing ready entries and per-episode files are never overwritten
 * except for mirrorUrl/audioUrl refresh.
 *
 * MP3s are NEVER downloaded into this repo.
 *
 * Usage:
 *   node scripts/fetch-everyday-phrases.mjs              # refresh existing
 *   node scripts/fetch-everyday-phrases.mjs --backfill=20  # add next 20/course
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const backfill = Number(process.argv.find((a) => a.startsWith('--backfill='))?.slice(11) ?? 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

const COURSES = [
  { id: 'us-family-parent-child-english', showId: '2009211917347983360', programme: 'US Family Parent-Child English 8000 Sentences' },
  { id: 'business-english-900', showId: '2011334963118608384', programme: 'Business English 900 Sentences' },
  { id: 'us-elementary-english-1a', showId: '2009531056771960832', programme: 'US Elementary School English 1A' },
  { id: 'us-elementary-english-1b', showId: '2009538545265545216', programme: 'US Elementary School English 1B' },
  { id: 'us-elementary-english-2a', showId: '2009546485808631808', programme: 'US Elementary School English 2A' },
  { id: 'us-elementary-english-2b', showId: '2009554610448109568', programme: 'US Elementary School English 2B' },
];

async function fetchAllRecords(showId) {
  const records = [];
  for (let page = 1; ; page += 1) {
    const url = `${API}?showId=${showId}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} show ${showId} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape: ${JSON.stringify(json).slice(0, 200)}`);
    records.push(...list.records);
    if (records.length >= list.total || !list.records.length) break;
    await sleep(600); // serial requests, >=500ms apart
  }
  return records.reverse(); // API lists newest/last first; course order is reverse
}

const epId = (courseId, rec, index) => `${courseId}-${String(index + 1).padStart(3, '0')}`;

async function refreshCourse(course) {
  const outDir = join(ROOT, 'public/data', course.id);
  const epDir = join(outDir, 'episodes');
  await mkdir(epDir, { recursive: true });
  const catalogPath = join(outDir, 'episodes.json');
  const catalog = (await exists(catalogPath))
    ? JSON.parse(await readFile(catalogPath, 'utf8'))
    : { programme: course.programme, source: 'https://app.listenleap.com/jxList?cid=Everyday%20Phrases', rss: null, cover: `covers/${course.id}.jpg`, episodes: [] };
  const records = await fetchAllRecords(course.showId);
  const byPid = new Map(records.map((r, i) => [String(r.id), { rec: r, index: i }]));
  const known = new Set(catalog.episodes.map((e) => String(e.pid)));

  for (const ep of catalog.episodes) {
    const hit = byPid.get(String(ep.pid));
    if (!hit?.rec?.audioUrl) continue;
    ep.mirrorUrl = hit.rec.audioUrl;
    if (!ep.audioUrl || ep.audioUrl === ep.mirrorUrl) ep.audioUrl = hit.rec.downloadUrl || hit.rec.audioUrl;
    const epPath = join(epDir, `${ep.id}.json`);
    if (await exists(epPath)) {
      const data = JSON.parse(await readFile(epPath, 'utf8'));
      if (data.mirrorUrl !== ep.mirrorUrl || data.audioUrl !== ep.audioUrl) {
        data.mirrorUrl = ep.mirrorUrl; data.audioUrl = ep.audioUrl;
        await writeFile(epPath, JSON.stringify(data, null, 2) + '\n');
      }
    }
  }

  let added = 0;
  if (backfill > 0) {
    for (const [i, rec] of records.entries()) {
      if (added >= backfill) break;
      if (known.has(String(rec.id))) continue;
      const id = epId(course.id, rec, i);
      const meta = {
        id, pid: String(rec.id), title: rec.title, date: '',
        duration: rec.duration ? Math.round(rec.duration / 1000) : null,
        description: '', category: '',
        audioUrl: rec.downloadUrl || rec.audioUrl, mirrorUrl: rec.audioUrl,
        pageUrl: 'https://app.listenleap.com/jxList?cid=Everyday%20Phrases',
        status: 'skeleton',
      };
      catalog.episodes.push(meta);
      await writeFile(join(epDir, `${id}.json`), JSON.stringify({
        id, pid: meta.pid, title: meta.title, date: '', status: 'skeleton',
        audioUrl: meta.audioUrl, mirrorUrl: meta.mirrorUrl, pageUrl: meta.pageUrl,
        duration: meta.duration, vocab: [], sentences: [],
      }, null, 2) + '\n');
      added += 1;
    }
    // keep course order (by position in the full record list)
    const order = new Map(records.map((r, i) => [String(r.id), i]));
    catalog.episodes.sort((a, b) => (order.get(String(a.pid)) ?? 0) - (order.get(String(b.pid)) ?? 0));
  }

  catalog.count = catalog.episodes.length;
  catalog.updatedAt = new Date().toISOString();
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
  console.log(`${course.id}: ${catalog.episodes.length} episodes (${records.length} on ListenLeap, +${added} skeleton)`);
}

for (const course of COURSES) {
  await refreshCourse(course);
  await sleep(600);
}
