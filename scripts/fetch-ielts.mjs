#!/usr/bin/env node
/**
 * Refresh / backfill the six IELTS courses from ListenLeap's IELTS
 * category (https://app.listenleap.com/jxList?cid=IELTS):
 * IELTS Speaking for Success, IELTS Energy English 7+, IELTS Podcast,
 * IELTS with Fiona, IELTS in the Sun, My IELTS Classroom Podcast.
 * (Checked 2026-12-16: the category no longer lists the earlier
 * IELTS Listening/Reading/Writing/Speaking Tests compilations.)
 *
 * Episode list and audio come from the public ListenLeap front-api
 * (no login): GET /front-api/podcast/getShowEpisodes?showId=&pageCurrent=&pageSize=
 * Records carry audioUrl (ListenLeap mirror on static.listenleap.com),
 * downloadUrl (original direct link) and subtitlesUrl (ASR subtitle
 * JSON: sentence segments with word timings, partial machine Chinese).
 *
 * Existing ready entries and per-episode files are never overwritten
 * except for mirrorUrl/audioUrl refresh. --backfill=N adds the next N
 * episodes per course (after the ones already in the catalog, newest
 * first) as skeletons; fill them from the subtitlesUrl JSON,
 * proofread, translate sentence by sentence, then flip status to
 * "ready" in both the catalog and the per-episode JSON.
 *
 * MP3s are NEVER downloaded into this repo. Playback defaults to the
 * ListenLeap mirror, falling back to the original direct link.
 *
 * Usage:
 *   node scripts/fetch-ielts.mjs              # refresh existing
 *   node scripts/fetch-ielts.mjs --backfill=20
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
  { id: 'ielts-speaking-for-success', showId: '5ISJgLQXgXRzeumkV4eR40', programme: 'IELTS Speaking for Success', prefix: 'isf' },
  { id: 'ielts-energy-english', showId: '7kthTfR6pBrhhLhfHki3JO', programme: 'IELTS Energy English 7+', prefix: 'iee' },
  { id: 'ielts-podcast', showId: '3GWxZN0PdWj4PTrXbBSPxy', programme: 'IELTS Podcast', prefix: 'ipd' },
  { id: 'ielts-with-fiona', showId: 'i:1278879497', programme: 'IELTS with Fiona', prefix: 'iwf' },
  { id: 'ielts-in-the-sun', showId: 'i:1788759428', programme: 'IELTS in the Sun', prefix: 'iis' },
  { id: 'my-ielts-classroom', showId: 'i:1508915933', programme: 'My IELTS Classroom Podcast', prefix: 'mic' },
];

async function fetchRecords(showId, want) {
  const records = [];
  for (let page = 1; ; page += 1) {
    const url = `${API}?showId=${encodeURIComponent(showId)}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} show ${showId} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape: ${JSON.stringify(json).slice(0, 200)}`);
    records.push(...list.records);
    if (records.length >= Math.min(want, list.total) || !list.records.length) break;
    await sleep(700); // serial requests
  }
  return records; // newest first
}

async function refreshCourse(course) {
  const outDir = join(ROOT, 'public/data', course.id);
  const epDir = join(outDir, 'episodes');
  await mkdir(epDir, { recursive: true });
  const catalogPath = join(outDir, 'episodes.json');
  const catalog = (await exists(catalogPath))
    ? JSON.parse(await readFile(catalogPath, 'utf8'))
    : { programme: course.programme, source: 'https://app.listenleap.com/jxList?cid=IELTS', rss: null, cover: `covers/${course.id}.jpg`, episodes: [] };
  const want = catalog.episodes.length + backfill + 50;
  const records = await fetchRecords(course.showId, want);
  const byPid = new Map(records.map((r) => [String(r.id), r]));
  const known = new Set(catalog.episodes.map((e) => String(e.pid)));

  for (const ep of catalog.episodes) {
    const rec = byPid.get(String(ep.pid));
    if (!rec?.audioUrl) continue;
    ep.mirrorUrl = rec.audioUrl;
    if (rec.downloadUrl) ep.audioUrl = rec.downloadUrl;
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
    for (const rec of records) {
      if (added >= backfill) break;
      if (known.has(String(rec.id))) continue;
      const id = `${course.prefix}-${String(rec.id).slice(0, 12)}`;
      const meta = {
        id, pid: String(rec.id), title: rec.title,
        date: (rec.publishTime ?? '').slice(0, 10),
        duration: rec.duration ? Math.round(rec.duration / 1000) : null,
        description: '', category: '雅思',
        audioUrl: rec.downloadUrl || rec.audioUrl, mirrorUrl: rec.audioUrl,
        pageUrl: 'https://app.listenleap.com/jxList?cid=IELTS',
        status: 'skeleton',
      };
      catalog.episodes.push(meta);
      await writeFile(join(epDir, `${id}.json`), JSON.stringify({
        id, pid: meta.pid, title: meta.title, date: meta.date, status: 'skeleton',
        audioUrl: meta.audioUrl, mirrorUrl: meta.mirrorUrl, pageUrl: meta.pageUrl,
        duration: meta.duration, vocab: [], sentences: [],
      }, null, 2) + '\n');
      added += 1;
    }
    catalog.episodes.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }

  catalog.count = catalog.episodes.length;
  catalog.updatedAt = new Date().toISOString();
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
  console.log(`${course.id}: ${catalog.episodes.length} episodes (+${added} skeleton)`);
}

for (const course of COURSES) {
  await refreshCourse(course);
  await sleep(700);
}
