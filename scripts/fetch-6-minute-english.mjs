#!/usr/bin/env node
/**
 * Periodically crawl BBC 6 Minute English (B1–B2 course).
 *
 * Sources:
 *   - BBC podcast RSS https://podcasts.files.bbci.co.uk/p02pc9tn.rss
 *     (episode list, dates, durations, vpid in the enclosure URL)
 *   - BBC Learning English episode pages
 *     https://www.bbc.co.uk/learningenglish/english/features/6-minute-english_<year>/ep-<YYMMDD>
 *     (introduction, vocabulary list, official transcript with speakers).
 *     Page links are resolved from the year's index page by title, because
 *     the ep- code occasionally differs from the broadcast date
 *     (e.g. 2026-11-12 lives at ep-261122, and ep-261112 is a 404).
 *   - ListenLeap mirror (China-reachable CDN static.listenleap.com),
 *     showId 3CF9ANEicXGxEROA3cOryE via
 *     GET /front-api/podcast/getShowEpisodes?showId=&pageCurrent=&pageSize=
 *     Records carry audioUrl (mirror) and downloadUrl (BBC mediaselector
 *     URL embedding the vpid), so matching is exact by vpid.
 *     Requests are serial with a small delay.
 *
 * IMPORTANT: the official transcript is NOT word-for-word (the page says
 * so; interview clips from other BBC programmes are edited). It must not
 * be aligned directly. A new episode therefore lands as a skeleton whose
 * sentences come from the official transcript only as a starting point:
 * before marking it "ready", transcribe the audio with Whisper
 * (faster-whisper base.en, word timestamps), rebuild the sentences from
 * the transcription, use the official transcript only to proofread
 * proper nouns / vocabulary, fill in the Chinese translation and the
 * vocabulary `zh`, and set transcriptSource: "whisper".
 *
 * MP3s are NEVER downloaded into this repo. Playback uses the ListenLeap
 * mirrorUrl when present, falling back to the BBC mediaselector audioUrl.
 *
 * Usage:
 *   node scripts/fetch-6-minute-english.mjs            # latest 20
 *   node scripts/fetch-6-minute-english.mjs --limit=30
 *
 * Existing catalog entries are always kept (union with the latest N);
 * their status / category / description / mirrorUrl are preserved and
 * existing per-episode JSON files are never overwritten except to
 * refresh mirrorUrl.
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://podcasts.files.bbci.co.uk/p02pc9tn.rss';
const OUT_DIR = join(ROOT, 'public/data/6-minute-english');
const EP_DIR = join(OUT_DIR, 'episodes');
const LL_SHOW_ID = '3CF9ANEicXGxEROA3cOryE'; // 6 Minute English on ListenLeap
const LL_API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

const decode = (s = '') =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&rsquo;/g, '’').replace(/&lsquo;/g, '‘')
    .replace(/&auml;/g, 'ä').replace(/&ouml;/g, 'ö').replace(/&uuml;/g, 'ü')
    .replace(/&Auml;/g, 'Ä').replace(/&Ouml;/g, 'Ö').replace(/&Uuml;/g, 'Ü')
    .replace(/&eacute;/g, 'é').replace(/&egrave;/g, 'è').replace(/&ccedil;/g, 'ç')
    .replace(/&ntilde;/g, 'ñ').replace(/&szlig;/g, 'ß').replace(/&aring;/g, 'å')
    .replace(/&oslash;/g, 'ø').replace(/&aelig;/g, 'æ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&');

const stripTags = (s = '') =>
  decode(s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .replace(/ +([.,!?;:’'])/g, '$1')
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

/** Split a transcript turn into sentences (quotes/abbreviations safe). */
function splitSentences(text) {
  const guarded = text
    .replace(/\b(Mr|Mrs|Ms|Dr|St|Prof|e\.g|i\.e|etc)\./g, '$1')
    .replace(/\b(U\.S|U\.K|D\.C)\.(?=\s+[a-z0-9])/g, '$1')
    .replace(/(\d)\.(\d)/g, '$1$2')
    .replace(/\b([A-Z])\./g, '$1');
  const parts = guarded.match(/[^.!?]+[.!?]+["'”’)]*\s*|[^.!?]+$/g) ?? [guarded];
  const out = [];
  for (const part of parts) {
    const s = part.replace(//g, '.').trim();
    if (!s) continue;
    if (out.length && /^[a-z]/.test(s) && /[,;:]["'”’)]*$/.test(out[out.length - 1])) {
      out[out.length - 1] += ` ${s}`;
    } else {
      out.push(s);
    }
  }
  return out;
}

/** Parse a Learning English episode page: intro, vocabulary, transcript turns. */
function parseEpisodePage(html) {
  const introM = html.match(/Introduction<\/strong>([\s\S]*?)(?:This week)/);
  const intro = introM ? stripTags(introM[1]) : '';

  const ti = html.indexOf('TRANSCRIPT');
  const vocab = [];
  if (ti > 0) {
    const seg = html.slice(html.lastIndexOf('Vocabulary', ti), ti);
    for (const m of seg.matchAll(/<strong>([^<]+)<\/strong>\s*<br\s*\/?>([^<]+)/g)) {
      const term = decode(m[1]).trim();
      if (term.toLowerCase() === 'vocabulary') continue;
      vocab.push({ term, definition: decode(m[2]).trim(), zh: '' });
    }
  }

  const sentences = [];
  if (ti > 0) {
    let seg = html.slice(ti);
    for (const marker of ['What do you think', '<h3>Next</h3>', 'Latest 6 Minute English']) {
      const end = seg.indexOf(marker);
      if (end > 0) seg = seg.slice(0, end);
    }
    seg = seg
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<a [^>]*>[\s\S]*?<\/a>/gi, ' ')
      .replace(/<strong>([^<]{1,40})<br\s*\/?><\/strong>/g, '\n@@SPEAKER@@$1\n')
      .replace(/<strong>([^<]{1,40})<\/strong>\s*<br\s*\/?>/g, '\n@@SPEAKER@@$1\n')
      .replace(/<br\s*\/?>/gi, '\n');
    const text = decode(seg.replace(/<[^>]+>/g, ''));
    let speaker = null;
    let buf = [];
    const turns = [];
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\s+/g, ' ').trim();
      if (line.startsWith('@@SPEAKER@@')) {
        if (speaker && buf.length) turns.push({ speaker, text: buf.join(' ') });
        speaker = line.replace('@@SPEAKER@@', '').trim();
        buf = [];
      } else if (line && speaker && !line.startsWith('Note:')) {
        buf.push(line);
      }
    }
    if (speaker && buf.length) turns.push({ speaker, text: buf.join(' ') });
    for (const turn of turns) {
      const cleaned = turn.text.replace(/ +([.,!?;:’'])/g, '$1');
      for (const en of splitSentences(cleaned)) {
        sentences.push({ speaker: turn.speaker, en, zh: '', start: null, end: null });
      }
    }
  }
  return { intro, vocab, sentences };
}

/** title (lowercase) -> episode page URL, from the year index pages. */
async function fetchPageLinks(years) {
  const links = new Map();
  for (const year of years) {
    try {
      const html = await fetchText(
        `https://www.bbc.co.uk/learningenglish/english/features/6-minute-english_${year}`);
      for (const m of html.matchAll(
        /href="(\/learningenglish\/english\/features\/6-minute-english_\d+\/ep-\d+)">([^<]+)<\/a>/g)) {
        links.set(decode(m[2]).trim().toLowerCase(), `https://www.bbc.co.uk${m[1]}`);
      }
    } catch (e) {
      console.warn(`WARN index ${year}: ${e.message}`);
    }
    await sleep(2000);
  }
  return links;
}

/** vpid -> ListenLeap mirror record, paging until all wanted vpids found. */
async function fetchMirrors(wantedVpids) {
  const byVpid = new Map();
  for (let page = 1; ; page += 1) {
    const url = `${LL_API}?showId=${LL_SHOW_ID}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape page ${page}`);
    for (const r of list.records) {
      const vpid = (r.downloadUrl ?? '').match(/vpid\/([a-z0-9]+)\.mp3/)?.[1];
      if (vpid && r.audioUrl) byVpid.set(vpid, r);
    }
    const found = [...wantedVpids].filter((v) => byVpid.has(v)).length;
    console.log(`ListenLeap page ${page}: ${list.records.length} records, mirrors ${found}/${wantedVpids.size}`);
    if (found >= wantedVpids.size || !list.records.length
        || byVpid.size >= list.total) break;
    await sleep(2000);
  }
  return byVpid;
}

async function main() {
  const rss = await fetchText(RSS_URL);
  const cover = (rss.match(/<itunes:image href="([^"]+)"/)?.[1] ?? '')
    .replace('http://', 'https://').replace('/3000x3000/', '/672x672/') || null;
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const xml = m[1];
    const enclosure = xml.match(/enclosure url="([^"]+)"/)?.[1] ?? '';
    const vpid = enclosure.match(/vpid\/([a-z0-9]+)\.mp3/)?.[1] ?? null;
    const date = new Date(pick(xml, 'pubDate')).toISOString().slice(0, 10);
    return {
      pid: pick(xml, 'guid').split(':').pop(),
      vpid,
      title: pick(xml, 'title'),
      date,
      duration: Number(pick(xml, 'itunes:duration')) || null,
      description: stripTags(pick(xml, 'description'))
        .split(/6 Minute English now/)[0].trim().slice(0, 600),
      id: `6me-${date.slice(2).replaceAll('-', '')}`,
    };
  }).filter((i) => i.vpid);
  console.log(`RSS: ${items.length} episodes`);

  let existing = [];
  try {
    existing = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const existingById = new Map(existing.map((e) => [e.id, e]));

  const selected = items.filter(
    (item, idx) => idx < limit || existingById.has(item.id));
  const years = [...new Set(selected.map((i) => i.date.slice(0, 4)))];
  const pageLinks = await fetchPageLinks(years);
  const mirrors = await fetchMirrors(new Set(selected.map((i) => i.vpid)));

  await mkdir(EP_DIR, { recursive: true });
  const episodes = [];
  let skeletons = 0;
  for (const item of selected) {
    const prev = existingById.get(item.id);
    const audioUrl = 'https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/'
      + `mediaset/audio-nondrm-download-rss/proto/https/vpid/${item.vpid}.mp3`;
    const pageUrl = prev?.pageUrl
      ?? pageLinks.get(item.title.trim().toLowerCase())
      ?? `https://www.bbc.co.uk/learningenglish/english/features/6-minute-english_${item.date.slice(0, 4)}/ep-${item.id.slice(4)}`;
    const mirrorUrl = mirrors.get(item.vpid)?.audioUrl ?? prev?.mirrorUrl;
    const ep = {
      id: item.id,
      pid: item.pid,
      title: item.title,
      date: item.date,
      duration: item.duration,
      description: prev?.description ?? item.description,
      // Chinese topic label; set by hand for new episodes.
      category: prev?.category ?? '综合话题',
      audioUrl,
      pageUrl,
      status: prev?.status ?? 'skeleton',
      ...(mirrorUrl ? { mirrorUrl } : {}),
    };
    episodes.push(ep);

    const epPath = join(EP_DIR, `${item.id}.json`);
    if (await exists(epPath)) {
      // Never overwrite curated content; only refresh the mirror.
      if (mirrorUrl) {
        const data = JSON.parse(await readFile(epPath, 'utf8'));
        if (data.mirrorUrl !== mirrorUrl) {
          data.mirrorUrl = mirrorUrl;
          await writeFile(epPath, JSON.stringify(data, null, 2) + '\n');
        }
      }
      continue;
    }
    let parsed = { intro: '', vocab: [], sentences: [] };
    try {
      parsed = parseEpisodePage(await fetchText(pageUrl));
      await sleep(2000);
    } catch (e) {
      console.warn(`WARN episode page ${item.id}: ${e.message}`);
    }
    if (!parsed.sentences.length) console.warn(`WARN no sentences parsed: ${item.id} ${item.title}`);
    if (parsed.intro && !prev) ep.description = parsed.intro;
    await writeFile(epPath, JSON.stringify({
      id: item.id, pid: item.pid, title: item.title, date: item.date,
      status: 'skeleton', audioUrl, pageUrl,
      vocab: parsed.vocab, sentences: parsed.sentences,
      ...(mirrorUrl ? { mirrorUrl } : {}),
    }, null, 2) + '\n');
    skeletons += 1;
    console.log(`skeleton ${item.id} ${item.date} ${item.title} (${parsed.sentences.length} sentences, ${parsed.vocab.length} vocab)`);
  }

  episodes.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify({
    programme: '6 Minute English',
    pid: 'p02pc9tn',
    source: 'https://www.bbc.co.uk/learningenglish/english/features/6-minute-english',
    rss: RSS_URL,
    cover,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  }, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes `
    + `(${episodes.filter((e) => e.status === 'ready').length} ready, `
    + `${episodes.filter((e) => e.mirrorUrl).length} with mirror), `
    + `${skeletons} new skeletons`);
}

main().catch((e) => { console.error(e); process.exit(1); });
