#!/usr/bin/env node
/**
 * Weekly crawl for English Learning for Curious Minds (B2-C1,
 * Leonardo English, British-accent fascinating stories).
 *
 * Sources:
 *   - ListenLeap front-api show 0Hqh7seQDFP0K41GMa40aL
 *     (latest episodes, dates, durations, mirror audioUrl on
 *     static.listenleap.com, original downloadUrl = Transistor RSS
 *     enclosure via podtrac, introduction HTML carrying the
 *     leonardoenglish.com episode-page link)
 *   - leonardoenglish.com episode pages
 *     (official transcript in div.ep2-transcript, paragraphs prefixed
 *     with [HH:MM:SS]; key vocabulary is <strong>-highlighted)
 *   - Transistor RSS (programme cover / enclosure reference)
 *
 * MP3s are NEVER downloaded into this repo. Playback defaults to the
 * ListenLeap mirror (China-reachable), falling back to the original
 * Transistor/podtrac link. Timestamps must be aligned against the
 * MIRROR audio: mirror cuts can include ads/promos that the official
 * transcript does not, so align with scripts/align-batch.py
 * (EPISODES_DIR=public/data/curious-minds/episodes, audioUrl swapped
 * for mirrorUrl) or an equivalent faster-whisper pass, then fill zh
 * and mark "ready".
 *
 * Usage:
 *   node scripts/fetch-curious-minds.mjs            # latest 20
 *   node scripts/fetch-curious-minds.mjs --limit=30
 *
 * Existing catalog entries are always kept (union with the latest N),
 * their ready/skeleton status and mirrorUrl are preserved (mirrorUrl
 * is refreshed from ListenLeap when the record is still listed), and
 * existing per-episode JSON files are never overwritten. New episodes
 * land as skeletons: sentences split from the official transcript,
 * speaker Alastair Budge, empty zh, null timestamps, empty vocab.
 * Requests are serial with >=600ms delay.
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public/data/curious-minds');
const EP_DIR = join(OUT_DIR, 'episodes');
const SHOW_ID = '0Hqh7seQDFP0K41GMa40aL'; // Curious Minds on ListenLeap
const API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const RSS_URL = 'https://feeds.transistor.fm/leonardo-english-english-language-learning-for-curious-minds';
const COVER = 'covers/curious-minds.jpg'; // local copy of the official RSS artwork (800x800)
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

// Chinese category by slug/title keyword; default 趣味知识.
const CATEGORY_RULES = [
  [/memory|psychology|milgram|experiment|science|nuclear|fire|brain/i, '科学与心理'],
  [/economy|business|money|bank|italy/i, '经济与商业'],
  [/news|british-news/i, '英国见闻'],
  [/eunuch|workhouse|punch|george|nelson|edinburgh|victorian|history/i, '历史'],
  [/ali|chaplin|spaggiari|macgregor|lustig|eiffel|denard|earp|kim-jong/i, '人物故事'],
];
const categoryFor = (slug, title) =>
  CATEGORY_RULES.find(([re]) => re.test(`${slug} ${title}`))?.[1] ?? '趣味知识';

const decode = (s = '') => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
  .replace(/&amp;/g, '&');

const stripTags = (s = '') => decode(s.replace(/<[^>]+>/g, ' '))
  .replace(/[\s  ]+/g, ' ')
  .replace(/\s+([.,!?;:])/g, '$1')
  .trim();

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

/** Split a transcript paragraph into sentences (abbreviations,
 *  decimals, URLs and initials must not break sentences). */
function splitSentences(text) {
  const guarded = text
    .replace(/\b(Mr|Mrs|Ms|Dr|St|e\.g|i\.e|etc)\./g, '$1')
    .replace(/\b(U\.S|U\.K|D\.C)\.(?=\s+[a-z0-9])/g, '$1')
    .replace(/(\d)\.(\d)/g, '$1$2')
    .replace(/\b([A-Z])\./g, '$1')
    .replace(/(\w)\.(com|org|net|co\.uk)\b/g, '$1$2');
  const parts = guarded.match(/[^.!?]+[.!?]+["'”’)]*\s*|[^.!?]+$/g) ?? [guarded];
  const out = [];
  for (const part of parts) {
    const s = part.replace(//g, '.').replace(/\s+([.,!?;:])/g, '$1').trim();
    if (!s) continue;
    if (out.length && /^[,;:]/.test(s)) out[out.length - 1] += s;
    else if (out.length && /^[a-z]/.test(s) && /[,;:]["'”’)]*$/.test(out[out.length - 1])) {
      out[out.length - 1] += ` ${s}`;
    } else out.push(s);
  }
  return out;
}

/** Parse the official transcript block of a leonardoenglish.com
 *  episode page into [{speaker, en, zh, start, end}] skeletons. */
function parseTranscript(html) {
  const block = html.match(/ep2-transcript[^>]*>([\s\S]*?)<\/div>/);
  if (!block) return [];
  const paras = [...block[1].matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
    .map((m) => stripTags(m[1]).replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, ''))
    .filter(Boolean);
  const sentences = [];
  for (const para of paras) {
    for (const en of splitSentences(para)) {
      sentences.push({ speaker: 'Alastair Budge', en, zh: '', start: null, end: null });
    }
  }
  return sentences;
}

function cleanDescription(intro) {
  let s = stripTags(intro);
  while (s.slice(0, 800).includes('---')) s = s.split('---').slice(1).join('---').trim();
  if (s.slice(0, 400).includes(' -- ') && /Challenge|Sale/.test(s.slice(0, 200))) {
    s = s.split(' -- ').slice(1).join(' -- ').trim();
  }
  return s.slice(0, 400);
}

function episodeId(title, slug) {
  const num = title.match(/^#(\d+)\b/)?.[1];
  return num ? `cm-${num}` : `cm-${slug}`;
}

async function main() {
  // Latest records from ListenLeap (serial, delayed).
  const records = [];
  for (let page = 1; records.length < limit; page += 1) {
    const url = `${API}?showId=${SHOW_ID}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'user-agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list?.records) throw new Error(`ListenLeap API unexpected shape page ${page}`);
    records.push(...list.records);
    console.log(`ListenLeap page ${page}: ${list.records.length} records (${records.length}/${list.total})`);
    if (records.length >= list.total || !list.records.length) break;
    await sleep(800);
  }
  const latest = records.slice(0, limit);

  // Existing catalog: keep every entry, preserve status + mirrorUrl.
  let existing = [];
  try {
    existing = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const existingById = new Map(existing.map((e) => [e.id, e]));
  const seen = new Set();

  await mkdir(EP_DIR, { recursive: true });
  const episodes = [];
  let skeletons = 0;
  for (const rec of latest) {
    const slug = (rec.introduction ?? '').match(/leonardoenglish\.com\/podcasts\/([a-z0-9-]+)/)?.[1]
      ?? rec.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const id = episodeId(rec.title, slug);
    if (seen.has(id)) continue;
    seen.add(id);
    const prev = existingById.get(id);
    const pageUrl = `https://www.leonardoenglish.com/podcasts/${slug}`;
    const ep = {
      id,
      pid: rec.id,
      title: rec.title.trim(),
      date: (rec.publishTime ?? '').slice(0, 10),
      duration: rec.duration ? Math.round(rec.duration / 1000) : (prev?.duration ?? null),
      description: cleanDescription(rec.introduction ?? ''),
      category: prev?.category ?? categoryFor(slug, rec.title),
      audioUrl: rec.downloadUrl ?? prev?.audioUrl ?? '',
      pageUrl,
      status: prev?.status ?? 'skeleton',
      ...(rec.audioUrl || prev?.mirrorUrl ? { mirrorUrl: rec.audioUrl ?? prev.mirrorUrl } : {}),
    };
    episodes.push(ep);

    const epPath = join(EP_DIR, `${id}.json`);
    if (await exists(epPath)) {
      // Never overwrite a translated/aligned file; only refresh mirrorUrl.
      if (ep.mirrorUrl) {
        const data = JSON.parse(await readFile(epPath, 'utf8'));
        if (data.mirrorUrl !== ep.mirrorUrl) {
          data.mirrorUrl = ep.mirrorUrl;
          await writeFile(epPath, JSON.stringify(data, null, 2) + '\n');
        }
      }
      continue;
    }
    await sleep(700);
    let sentences = [];
    try {
      sentences = parseTranscript(await fetchText(pageUrl));
    } catch (e) {
      console.warn(`WARN transcript fetch failed ${id}: ${e.message}`);
    }
    if (!sentences.length) console.warn(`WARN no sentences parsed: ${id} ${ep.title}`);
    await writeFile(epPath, JSON.stringify({
      id, pid: rec.id, title: ep.title, date: ep.date, status: 'skeleton',
      audioUrl: ep.audioUrl, pageUrl, vocab: [], sentences,
      duration: ep.duration,
      ...(ep.mirrorUrl ? { mirrorUrl: ep.mirrorUrl } : {}),
    }, null, 2) + '\n');
    skeletons += 1;
    console.log(`skeleton ${id} ${ep.date} ${ep.title} (${sentences.length} sentences)`);
  }
  // Union: keep older catalog entries not in the latest window.
  for (const ep of existing) if (!seen.has(ep.id)) episodes.push(ep);

  episodes.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify({
    programme: 'English Learning for Curious Minds',
    source: 'https://www.leonardoenglish.com/',
    rss: RSS_URL,
    cover: COVER,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  }, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes (${episodes.filter((e) => e.status === 'ready').length} ready), ${skeletons} new skeletons`);
}

main().catch((e) => { console.error(e); process.exit(1); });
