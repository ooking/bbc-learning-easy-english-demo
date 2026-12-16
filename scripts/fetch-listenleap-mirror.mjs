#!/usr/bin/env node
/**
 * Match Spotlight English episodes to the ListenLeap mirror CDN.
 *
 * Spreaker (api.spreaker.com) is unreachable from mainland China, so
 * playback defaults to ListenLeap's re-hosted copy on
 * static.listenleap.com (Range + CORS verified), falling back to
 * Spreaker on error — same pattern as Xiaoyuzhou -> BBC for the
 * Learning Easy English course.
 *
 * Source: public ListenLeap front-api (no login):
 *   GET /front-api/podcast/getShowEpisodes?showId=<id>&pageCurrent=&pageSize=
 * Records carry audioUrl (mirror) and downloadUrl (original
 * podtrac/spreaker link embedding the Spreaker episode id), so
 * matching is exact by Spreaker id, with title+date as fallback.
 *
 * Writes mirrorUrl into public/data/spotlight/episodes.json and each
 * per-episode JSON. Requests are serial with a small delay.
 *
 * Usage: node scripts/fetch-listenleap-mirror.mjs
 */
import { readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public/data/spotlight');
const EP_DIR = join(OUT_DIR, 'episodes');
const SHOW_ID = '4Ek2MUWDh5ZdiSY9UOuWXG'; // Spotlight English on ListenLeap
const API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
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
    await sleep(800);
  }
  return records;
}

async function main() {
  const catalog = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8'));
  const records = await fetchAllRecords();

  const bySid = new Map();
  const byTitleDate = new Map();
  for (const r of records) {
    const m = (r.downloadUrl ?? '').match(/spreaker\.com\/download\/episode\/(\d+)/)
      ?? (r.downloadUrl ?? '').match(/episodes\/(\d+)\/download/);
    if (m) bySid.set(m[1], r);
    if (r.title && r.publishTime) {
      byTitleDate.set(`${r.title.trim().toLowerCase()}|${r.publishTime.slice(0, 10)}`, r);
    }
  }

  let matched = 0;
  const unmatched = [];
  const durationDiffs = [];
  for (const ep of catalog.episodes) {
    const rec = bySid.get(String(ep.pid))
      ?? byTitleDate.get(`${ep.title.trim().toLowerCase()}|${ep.date}`);
    if (!rec?.audioUrl) { unmatched.push(`${ep.id} ${ep.date} ${ep.title}`); continue; }
    ep.mirrorUrl = rec.audioUrl;
    matched += 1;
    const mirrorSec = rec.duration ? rec.duration / 1000 : null;
    if (mirrorSec && ep.duration && Math.abs(mirrorSec - ep.duration) > 3) {
      durationDiffs.push(`${ep.id} ${ep.title}: catalog ${ep.duration}s vs mirror ${mirrorSec.toFixed(1)}s (diff ${(mirrorSec - ep.duration).toFixed(1)}s)`);
    }
    const epPath = join(EP_DIR, `${ep.id}.json`);
    if (await exists(epPath)) {
      const data = JSON.parse(await readFile(epPath, 'utf8'));
      if (data.mirrorUrl !== rec.audioUrl) {
        data.mirrorUrl = rec.audioUrl;
        await writeFile(epPath, JSON.stringify(data, null, 2) + '\n');
      }
    }
  }

  catalog.updatedAt = new Date().toISOString();
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify(catalog, null, 2) + '\n');
  console.log(`matched ${matched}/${catalog.episodes.length}`);
  if (unmatched.length) console.log(`unmatched:\n  ${unmatched.join('\n  ')}`);
  if (durationDiffs.length) console.log(`duration diffs >3s:\n  ${durationDiffs.join('\n  ')}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
