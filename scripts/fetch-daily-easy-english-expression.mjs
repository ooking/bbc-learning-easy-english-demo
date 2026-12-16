#!/usr/bin/env node
/**
 * Periodically crawl Daily Easy English Expression Podcast
 * (Coach Shane, A1-A2 daily expressions).
 *
 * Sources (verified 2026-12-16):
 *   - Libsyn RSS https://rss.libsyn.com/shows/54133/destinations/197908.xml
 *     (episode list, dates, durations, enclosure = official audio,
 *     itunes:image = official cover). Episode numbers come from the
 *     title ("1202 — Let Up! | ..." / older "Daily Easy English
 *     #1183: Learn how to use ...").
 *   - ListenLeap mirror (China-reachable re-host on
 *     static.listenleap.com), matched by episode number parsed from
 *     the record title. Public front-api, no login:
 *     GET /front-api/podcast/getShowEpisodes?showId=<id>&pageCurrent=&pageSize=50
 *     Records carry audioUrl (mirror) and downloadUrl (original
 *     podtrac/libsyn link). The mirror lags the RSS by a day or so,
 *     so the newest episode may have no mirrorUrl yet; a later run
 *     fills it in. The official enclosure carries dynamically
 *     inserted ads (1201: 396s official vs 297s mirror/RSS), so
 *     timestamps must align to the mirror, never the official file.
 *     ListenLeap's duration metadata under-reports the mirror file
 *     by ~6s; the RSS duration matches the mirror file (~1s).
 *
 * There is NO public official transcript: RSS descriptions only
 * summarise the dialogue (older ones quote the target expression
 * and a short example), and the complete transcript sits inside
 * the paid Let's Master English Skool community. New episodes
 * therefore land as skeletons with empty `sentences`; fill them by
 * transcribing the mirror audio with faster-whisper (word
 * timestamps), proofreading proper nouns against the RSS
 * description, adding zh translations + vocab, then mark "ready"
 * in both the episode file and the catalog (this script also
 * promotes the catalog entry when the episode file says ready).
 *
 * MP3s are NEVER downloaded into this repo. The site streams
 * mirrorUrl when present, falling back to the official audioUrl.
 *
 * Usage:
 *   node scripts/fetch-daily-easy-english-expression.mjs            # latest 20
 *   node scripts/fetch-daily-easy-english-expression.mjs --limit=30
 *
 * Existing catalog entries are always kept (union with the latest
 * N), their ready status and mirrorUrl are preserved, and existing
 * per-episode JSON files are never overwritten (only a changed
 * mirrorUrl is patched in). Requests are serial with a delay.
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://rss.libsyn.com/shows/54133/destinations/197908.xml';
const SHOW_ID = '2inFmaAhRy479RLGm6XA1d'; // Daily Easy English Expression on ListenLeap
const MIRROR_API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const OUT_DIR = join(ROOT, 'public/data/daily-easy-english-expression');
const EP_DIR = join(OUT_DIR, 'episodes');
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Thematic Chinese categories for episodes already catalogued;
// new episodes default to 日常表达 until categorised by hand.
const CATEGORY_ZH = {
  1183: '坦率表达', 1184: '人际影响', 1185: '意愿态度', 1186: '沟通表达',
  1187: '成功势头', 1188: '交通出行', 1189: '获取物品', 1190: '情绪管理',
  1191: '用词辨析', 1192: '情绪表达', 1193: '财富机遇', 1194: '性格描述',
  1195: '坚持毅力', 1196: '居家日常', 1197: '放松减压', 1198: '金钱消费',
  1199: '物品状态', 1200: '短语动词', 1201: '沟通表达', 1202: '天气变化',
};

const decode = (s = '') =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&');

const stripTags = (s = '') =>
  decode(s.replace(/<[^>]+>/g, ' '))
    .replace(/[\s  ]+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .trim();

const pick = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? decode(m[1]).trim() : '';
};

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}
async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

/** Episode number from either title style, else null. */
function episodeNumber(title) {
  const m = title.match(/^0*(\d{1,4})\b/) ?? title.match(/#(\d{3,4})\b/);
  return m ? Number(m[1]) : null;
}

/** "1202 — Let Up! | Daily Easy English Expression" -> "1202 — Let Up!"
 *  'Daily Easy English #1183: Learn how to use "Make no bones about
 *  it~" with Coach Shane' -> "1183 — Make no bones about it" */
function cleanTitle(title, num) {
  const old = title.match(/Learn how to use\s+"([^"]+)"/i);
  if (old) return `${num} — ${old[1].replace(/~+$/, '').trim()}`;
  return title
    .replace(/\s*\|\s*Daily Easy English Expression\s*$/i, '')
    .replace(/^0*\d+\s+Daily Easy English (?:Lesson|Expression) PODCAST\s*[—–-]+\s*/i, `${num} — `)
    .trim();
}

/** itunes:duration "05:23" / "1:02:03" / plain seconds -> seconds. */
function parseDuration(s) {
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/** ListenLeap mirror records for the wanted episode numbers.
 *  Serial paging (newest first) until every wanted number is found
 *  or 2 pages are read; older catalog entries keep their stored
 *  mirrorUrl regardless. */
async function fetchMirrors(wanted) {
  const byNum = new Map();
  for (let page = 1; page <= 2; page += 1) {
    const url = `${MIRROR_API}?showId=${SHOW_ID}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'user-agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape page ${page}`);
    for (const r of list.records) {
      const num = episodeNumber(r.title ?? '');
      if (num && r.audioUrl && !byNum.has(num)) byNum.set(num, r);
    }
    console.log(`mirror page ${page}: ${list.records.length} records, ${[...wanted].filter((n) => byNum.has(n)).length}/${wanted.size} wanted matched`);
    if ([...wanted].every((n) => byNum.has(n)) || !list.records.length) break;
    await sleep(800);
  }
  return byNum;
}

async function main() {
  const rss = await fetchText(RSS_URL);
  const cover = rss.match(/<itunes:image href="([^"]+)"/)?.[1] ?? null;
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const xml = m[1];
    const rawTitle = pick(xml, 'title');
    const num = episodeNumber(rawTitle);
    return {
      num,
      title: num ? cleanTitle(rawTitle, num) : rawTitle,
      date: new Date(pick(xml, 'pubDate')).toISOString().slice(0, 10),
      duration: parseDuration(pick(xml, 'itunes:duration')),
      description: stripTags(pick(xml, 'description')).slice(0, 400),
      audioUrl: xml.match(/enclosure url="([^"]+)"/)?.[1] ?? '',
      pageUrl: pick(xml, 'link'),
    };
  }).filter((i) => i.num && i.audioUrl);
  console.log(`RSS: ${items.length} numbered episodes`);

  // Existing catalog: keep every entry, preserve status/mirrorUrl.
  let existing = [];
  try {
    existing = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const existingById = new Map(existing.map((e) => [e.id, e]));

  const selected = [];
  const seen = new Set();
  for (const item of items) {
    const id = `deee-${item.num}`;
    if (seen.has(id)) continue;
    if (selected.length >= limit && !existingById.has(id)) continue;
    seen.add(id);
    selected.push({ item, id });
  }
  // Union: existing entries that fell out of the RSS window stay.
  for (const ep of existing) {
    if (!seen.has(ep.id)) {
      seen.add(ep.id);
      selected.push({
        id: ep.id,
        item: {
          num: Number(ep.pid), title: ep.title, date: ep.date,
          duration: ep.duration, description: ep.description,
          audioUrl: ep.audioUrl, pageUrl: ep.pageUrl,
        },
      });
    }
  }

  const mirrors = await fetchMirrors(new Set(selected.map(({ item }) => item.num)));

  await mkdir(EP_DIR, { recursive: true });
  const episodes = [];
  let skeletons = 0;
  for (const { item, id } of selected) {
    const prev = existingById.get(id);
    const mirror = mirrors.get(item.num);
    const mirrorUrl = mirror?.audioUrl ?? prev?.mirrorUrl;
    const epPath = join(EP_DIR, `${id}.json`);
    let status = prev?.status ?? 'skeleton';
    if (await exists(epPath)) {
      const data = JSON.parse(await readFile(epPath, 'utf8'));
      if (data.status === 'ready') status = 'ready';
      if (mirrorUrl && data.mirrorUrl !== mirrorUrl) {
        data.mirrorUrl = mirrorUrl;
        await writeFile(epPath, JSON.stringify(data, null, 2) + '\n');
      }
    } else {
      await writeFile(epPath, JSON.stringify({
        id, pid: String(item.num), title: item.title, date: item.date,
        status: 'skeleton', audioUrl: item.audioUrl, pageUrl: item.pageUrl,
        vocab: [], sentences: [], duration: item.duration,
        ...(mirrorUrl ? { mirrorUrl } : {}),
      }, null, 2) + '\n');
      skeletons += 1;
      console.log(`skeleton ${id} ${item.date} ${item.title}`);
    }
    episodes.push({
      id,
      pid: String(item.num),
      title: item.title,
      date: item.date,
      duration: item.duration,
      description: item.description,
      category: prev?.category ?? CATEGORY_ZH[item.num] ?? '日常表达',
      audioUrl: item.audioUrl,
      pageUrl: item.pageUrl,
      status,
      ...(mirrorUrl ? { mirrorUrl } : {}),
    });
  }
  episodes.sort((a, b) => b.date.localeCompare(a.date) || Number(b.pid) - Number(a.pid));
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify({
    programme: 'Daily Easy English Expression Podcast',
    source: 'https://www.letsmasterenglish.com/',
    rss: RSS_URL,
    cover,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  }, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes (${episodes.filter((e) => e.status === 'ready').length} ready, ${episodes.filter((e) => e.mirrorUrl).length} mirrored), ${skeletons} new skeletons`);
}

main().catch((e) => { console.error(e); process.exit(1); });
