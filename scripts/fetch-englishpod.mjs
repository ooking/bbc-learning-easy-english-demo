#!/usr/bin/env node
/**
 * Refresh / backfill the EnglishPod course (A2-B1 situational dialogues).
 *
 * EnglishPod (Praxis Language Ltd.) is a commercial textbook series with
 * no free official feed or transcript we could verify, so the episode
 * list and audio come from the public ListenLeap front-api (no login):
 *   GET /front-api/podcast/getShowEpisodes?showId=<id>&pageCurrent=&pageSize=
 * Records carry audioUrl (ListenLeap mirror on static.listenleap.com);
 * downloadUrl (original direct link) is currently null for this show, so
 * audioUrl falls back to the mirror and mirrorUrl is the same URL. If a
 * downloadUrl appears later it is picked up as audioUrl automatically.
 *
 * The mirror audio is the short dialogue excerpt only (about 0.5-2.5
 * minutes), not the full hosted lesson. There is no weekly cadence to
 * follow: this script keeps the catalog's existing episodes, refreshes
 * their mirrorUrl/duration/title, and can backfill earlier lesson
 * numbers as skeletons (empty sentences/vocab, status "skeleton").
 * Fill skeletons by transcribing the mirror audio with faster-whisper
 * (base.en, see scripts/align-batch.py), translating, then flipping
 * status to "ready" in both the catalog and the per-episode JSON.
 * Existing ready entries and per-episode files are never overwritten
 * except for mirrorUrl/audioUrl refresh. Catalog durations are the
 * actual mirror-file lengths; ListenLeap's own duration field omits
 * the ~4-6s trailing music on some episodes, so the >3s duration
 * warning below is expected for those and is not a mismatch.
 *
 * MP3s are NEVER downloaded into this repo.
 *
 * Usage:
 *   node scripts/fetch-englishpod.mjs              # refresh existing 20
 *   node scripts/fetch-englishpod.mjs --backfill=20  # add next 20 earlier
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public/data/englishpod');
const EP_DIR = join(OUT_DIR, 'episodes');
const SHOW_ID = '1772822882003587072'; // EnglishPod on ListenLeap
const API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const backfill = Number(process.argv.find((a) => a.startsWith('--backfill='))?.slice(11) ?? 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

async function fetchAllRecords() {
  const records = [];
  for (let page = 1; ; page += 1) {
    const url = `${API}?showId=${SHOW_ID}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape page ${page}: ${JSON.stringify(json).slice(0, 200)}`);
    records.push(...list.records);
    console.log(`page ${page}: ${list.records.length} records (${records.length}/${list.total})`);
    if (records.length >= list.total || !list.records.length) break;
    await sleep(600); // serial requests, >=500ms apart
  }
  return records;
}

/** "Englishpod_0365 - Household Chores" -> {num: 365, title: "Household Chores"} */
function parseTitle(raw = '') {
  const m = raw.match(/Englishpod_(\d{4})\s*-\s*(.+)/i);
  return m ? { num: Number(m[1]), title: m[2].trim() } : null;
}

async function main() {
  await mkdir(EP_DIR, { recursive: true });
  const catalogPath = join(OUT_DIR, 'episodes.json');
  const catalog = (await exists(catalogPath))
    ? JSON.parse(await readFile(catalogPath, 'utf8'))
    : {
        programme: 'EnglishPod',
        source: 'https://app.listenleap.com/',
        rss: null,
        cover: 'covers/englishpod.jpg',
        updatedAt: null,
        count: 0,
        episodes: [],
      };

  const records = await fetchAllRecords();
  const byNum = new Map();
  for (const r of records) {
    const parsed = parseTitle(r.title);
    if (parsed && r.audioUrl) byNum.set(parsed.num, { ...parsed, rec: r });
  }

  const known = new Set(catalog.episodes.map((e) => e.id));
  let refreshed = 0;
  const durationDiffs = [];
  for (const ep of catalog.episodes) {
    const num = Number(ep.id.replace('englishpod-', ''));
    const hit = byNum.get(num);
    if (!hit) { console.log(`missing on ListenLeap: ${ep.id} ${ep.title}`); continue; }
    const mirrorUrl = hit.rec.audioUrl;
    const audioUrl = hit.rec.downloadUrl || mirrorUrl;
    if (ep.mirrorUrl !== mirrorUrl || ep.audioUrl !== audioUrl) refreshed += 1;
    ep.mirrorUrl = mirrorUrl;
    ep.audioUrl = audioUrl;
    const mirrorSec = hit.rec.duration ? hit.rec.duration / 1000 : null;
    if (mirrorSec && ep.duration && Math.abs(mirrorSec - ep.duration) > 3) {
      durationDiffs.push(`${ep.id} ${ep.title}: catalog ${ep.duration}s vs mirror ${mirrorSec.toFixed(1)}s`);
    }
    const epPath = join(EP_DIR, `${ep.id}.json`);
    if (await exists(epPath)) {
      const data = JSON.parse(await readFile(epPath, 'utf8'));
      if (data.mirrorUrl !== mirrorUrl || data.audioUrl !== audioUrl) {
        data.mirrorUrl = mirrorUrl;
        data.audioUrl = audioUrl;
        await writeFile(epPath, JSON.stringify(data, null, 2) + '\n');
      }
    }
  }

  if (backfill > 0) {
    const existingNums = catalog.episodes.map((e) => Number(e.id.replace('englishpod-', '')));
    const floor = existingNums.length ? Math.min(...existingNums) : Math.max(...byNum.keys()) + 1;
    const candidates = [...byNum.values()]
      .filter((h) => h.num < floor && !known.has(`englishpod-${String(h.num).padStart(4, '0')}`))
      .sort((a, b) => b.num - a.num)
      .slice(0, backfill);
    for (const { num, title, rec } of candidates) {
      const id = `englishpod-${String(num).padStart(4, '0')}`;
      const mirrorUrl = rec.audioUrl;
      const audioUrl = rec.downloadUrl || mirrorUrl;
      // publishTime is a placeholder (2023-01-01 for every record), so
      // date stays empty until a real publication date is verified.
      catalog.episodes.push({
        id,
        pid: String(rec.id),
        title,
        date: '',
        duration: rec.duration ? Math.round(rec.duration / 1000) : null,
        description: '',
        category: '情景对话',
        audioUrl,
        pageUrl: 'https://www.listenleap.com/en/podcast/englishpod-587072',
        status: 'skeleton',
        mirrorUrl,
      });
      const epPath = join(EP_DIR, `${id}.json`);
      if (!(await exists(epPath))) {
        await writeFile(epPath, JSON.stringify({
          id, pid: String(rec.id), title, date: '', status: 'skeleton',
          audioUrl, pageUrl: 'https://www.listenleap.com/en/podcast/englishpod-587072',
          vocab: [], sentences: [],
          duration: rec.duration ? Math.round(rec.duration / 1000) : null,
          mirrorUrl,
        }, null, 2) + '\n');
      }
      console.log(`skeleton ${id} ${title}`);
    }
    catalog.episodes.sort((a, b) => b.id.localeCompare(a.id));
  }

  catalog.count = catalog.episodes.length;
  catalog.updatedAt = new Date().toISOString();
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
  console.log(`catalog ${catalog.count} episodes, refreshed urls on ${refreshed}`);
  if (durationDiffs.length) console.log(`duration diffs >3s:\n  ${durationDiffs.join('\n  ')}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
