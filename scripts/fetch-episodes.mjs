#!/usr/bin/env node
/**
 * Periodically crawl BBC Learning Easy English.
 *
 * Source of truth: the official BBC podcast RSS
 *   https://podcasts.files.bbci.co.uk/p0hsrwv5.rss
 * (the feed behind https://www.bbc.co.uk/programmes/p0hsrwv5/episodes/downloads)
 *
 * MP3s are NEVER downloaded into this repo. We only store the direct BBC
 * audio URL; the site streams it from the BBC CDN at play time.
 *
 * Usage:
 *   node scripts/fetch-episodes.mjs               # refresh episode catalog
 *   node scripts/fetch-episodes.mjs --transcripts # + fetch transcript pages
 *                                                 #   for episodes that have one
 *                                                 #   and no local data yet
 *
 * Transcript pages (bbc.co.uk/learningenglish/...) contain the official
 * transcript, vocabulary list and a stable downloads.bbc.co.uk MP3 link.
 * The generated per-episode JSON is a skeleton: sentences split by speaker,
 * with empty `zh` (translation) and null timestamps. Fill those with
 * scripts/align.py (Whisper word timestamps) + translation, then set
 * "status": "ready". Existing ready files are never overwritten.
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://podcasts.files.bbci.co.uk/p0hsrwv5.rss';
const UA = 'Mozilla/5.0 (compatible; bbc-learning-easy-english/0.1; personal study site)';
const withTranscripts = process.argv.includes('--transcripts');
const onlyId = process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? null;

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

async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

/** Split a speaker turn into sentences, keeping domains intact. */
function splitSentences(text) {
  const protectedText = text
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?…])/g, '$1') // <strong>word</strong> . -> word.
    .replace(/(\w)\.(\w)/g, '$1\u0001$2'); // bbclearningenglish.com
  const parts = protectedText.match(/[^.!?…]+(?:\.\.\.|[.!?…])["')\]]*\s*|[^.!?…]+$/g);
  const sentences = (parts ?? [protectedText])
    .map((s) => s.replace(/\u0001/g, '.').trim())
    .filter(Boolean);
  // Merge trailing fragments ("So, my work pass..." + "you need to…")
  const merged = [];
  for (const s of sentences) {
    const prev = merged[merged.length - 1];
    if (prev && (prev.endsWith('...') || /^[a-z]/.test(s))) {
      merged[merged.length - 1] = `${prev} ${s}`;
    } else {
      merged.push(s);
    }
  }
  return merged;
}

/** Parse a BBC Learning English episode page: transcript turns + vocab + mp3. */
function parseLearningPage(html) {
  const mp3 = html.match(/href="(https:\/\/downloads\.bbc\.co\.uk\/[^"]+\.mp3)"/)?.[1] ?? null;
  const worksheet = html.match(/href="(https:\/\/downloads\.bbc\.co\.uk\/[^"]+worksheet\.pdf)"/)?.[1] ?? null;
  const transcriptPdf = html.match(/href="(https:\/\/downloads\.bbc\.co\.uk\/[^"]+transcript\.pdf)"/)?.[1] ?? null;

  const vocab = [];
  const vocabBlock = html.match(/<h3>Vocabulary<\/h3>([\s\S]*?)(?:<p><a href="https:\/\/www\.bbc\.co\.uk\/send|<h3>)/)?.[1];
  if (vocabBlock) {
    const paras = [...vocabBlock.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    for (let i = 0; i < paras.length; i++) {
      const lines = decode(paras[i].replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, ''))
        .split('\n').map((x) => x.trim()).filter(Boolean);
      if (lines.length >= 2) {
        vocab.push({ term: lines[0], definition: lines.slice(1).join(' ') });
      } else if (lines.length === 1 && /^<strong>/.test(paras[i].trim()) && paras[i + 1]) {
        // Older format: <p><strong>term</strong></p><p>definition</p>
        const def = stripTags(paras[i + 1]);
        if (def) { vocab.push({ term: lines[0], definition: def }); i++; }
      }
    }
  }

  const sentences = [];
  const block = html.match(/<h3>(?:<strong>)?Transcript(?:<\/strong>)?<\/h3>([\s\S]*?)(?:<h3>|<\/div>)/)?.[1] ?? '';
  const turns = block.split(/<strong>([A-Z][a-z]+)(?:<br\s*\/?>)?<\/strong>\s*(?:<br\s*\/?>)?/);
  for (let i = 1; i + 1 < turns.length; i += 2) {
    const speaker = turns[i];
    let text = stripTags(turns[i + 1].replace(/<br\s*\/?>/g, ' '));
    // The final turn sometimes runs into page footer links; cut known junk.
    text = text.split(/Now try this\.\.\./)[0].trim();
    if (!text) continue;
    for (const en of splitSentences(text)) {
      sentences.push({ speaker, en, zh: '', start: null, end: null });
    }
  }
  return { mp3, worksheet, transcriptPdf, vocab, sentences };
}

async function main() {
  const rss = await fetchText(RSS_URL);
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  const episodes = [];

  for (const item of items) {
    const title = stripTags(pick(item, 'title'));
    const link = pick(item, 'link').replace('http://', 'https://');
    const pid = link.match(/programmes\/([a-z0-9]+)/)?.[1] ?? title;
    const descriptionHtml = pick(item, 'description');
    let learnUrl = descriptionHtml.match(
      /https:\/\/www\.bbc\.co\.uk\/learningenglish\/english\/features\/[a-z-]+\/\d+/,
    )?.[0] ?? null;
    const date = new Date(pick(item, 'pubDate')).toISOString().slice(0, 10);
    if (!learnUrl && /real easy english/i.test(title)) {
      // Older episodes: RSS omits the link, but the transcript page lives
      // at the episode's YYMMDD date code.
      const code = date.slice(2).replaceAll('-', '');
      learnUrl = `https://www.bbc.co.uk/learningenglish/english/features/real-easy-english/${code}`;
    }
    const enclosure = item.match(/<enclosure[^>]*url="([^"]+)"/)?.[1] ?? '';
    const duration = Number(pick(item, 'itunes:duration')) || null;
    const image = null; // RSS only carries the programme cover, see catalog.cover
    episodes.push({
      id: learnUrl ? learnUrl.split('/').pop() : pid,
      pid,
      title,
      date,
      duration,
      description: stripTags(descriptionHtml.split(/<p>Get the video|<p>Find the video|<p>VIDEO/)[0]),
      audioUrl: decode(enclosure).replace('http://', 'https://').replace('/proto/http/', '/proto/https/'),
      vpid: enclosure.match(/vpid\/([a-z0-9]+)/)?.[1] ?? null,
      bbcUrl: link,
      learnUrl,
      image,
      status: 'catalog', // catalog | skeleton | ready
    });
  }

  // BBC occasionally puts the previous episode's link in the RSS
  // description; the real transcript page is at the YYMMDD date code.
  const idCount = {};
  for (const ep of episodes) idCount[ep.id] = (idCount[ep.id] ?? 0) + 1;
  for (const ep of episodes) {
    const code = ep.date.slice(2).replaceAll('-', '');
    if (idCount[ep.id] > 1 && ep.id !== code) {
      ep.id = code;
      ep.learnUrl = `https://www.bbc.co.uk/learningenglish/english/features/real-easy-english/${code}`;
    }
  }

  // Preserve Xiaoyuzhou mirror URLs mapped by scripts/fetch-xyz.mjs.
  try {
    const prev = JSON.parse(await readFile(join(ROOT, 'public/data/episodes.json'), 'utf8'));
    const xyz = new Map(prev.episodes.filter((e) => e.xyzUrl).map((e) => [e.id, e.xyzUrl]));
    for (const ep of episodes) if (xyz.has(ep.id)) ep.xyzUrl = xyz.get(ep.id);
  } catch { /* first run */ }

  // Preserve status of episodes already processed locally.
  for (const ep of episodes) {
    const file = join(ROOT, 'public/data/episodes', `${ep.id}.json`);
    if (await exists(file)) {
      try {
        const local = JSON.parse(await readFile(file, 'utf8'));
        ep.status = local.status ?? 'skeleton';
        if (local.audioUrl) ep.audioUrl = local.audioUrl;
      } catch { /* keep catalog status */ }
    }
  }

  await mkdir(join(ROOT, 'public/data/episodes'), { recursive: true });
  const catalog = {
    programme: 'Learning Easy English',
    pid: 'p0hsrwv5',
    source: 'https://www.bbc.co.uk/programmes/p0hsrwv5/episodes/downloads',
    rss: RSS_URL,
    cover: 'https://ichef.bbci.co.uk/images/ic/672x672/p0hsrvhm.jpg',
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  };
  await writeFile(join(ROOT, 'public/data/episodes.json'), JSON.stringify(catalog, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes (${episodes.filter((e) => e.status === 'ready').length} ready)`);

  if (!withTranscripts && !onlyId) return;

  let made = 0;
  const queue = episodes.filter(
    (ep) => ep.learnUrl && ep.status !== 'ready' && (!onlyId || ep.id === onlyId));
  async function worker() {
    while (queue.length) {
      const ep = queue.shift();
      const file = join(ROOT, 'public/data/episodes', `${ep.id}.json`);
      if (await exists(file)) continue;
      try {
        const html = await fetchText(ep.learnUrl);
        const parsed = parseLearningPage(html);
        if (!parsed.sentences.length) { console.warn(`no transcript: ${ep.id} ${ep.title}`); continue; }
        // BBC HTML transcripts are occasionally truncated mid-episode by a
        // promo box (260313 stopped at 47/97 sentences); the PDF is complete.
        // Normal episodes run ~115-175 words/min of audio.
        const words = parsed.sentences.reduce((n, s) => n + s.en.split(/\s+/).length, 0);
        if (ep.duration && words / (ep.duration / 60) < 90) {
          console.warn(`possibly truncated transcript: ${ep.id} ${words} words / ${ep.duration}s — check transcriptPdf ${parsed.transcriptPdf}`);
        }
        await writeFile(file, JSON.stringify({
          id: ep.id, pid: ep.pid, title: ep.title, date: ep.date,
          status: 'skeleton',
          audioUrl: parsed.mp3 ?? ep.audioUrl,
          bbcUrl: ep.bbcUrl, learnUrl: ep.learnUrl,
          worksheet: parsed.worksheet, transcriptPdf: parsed.transcriptPdf,
          vocab: parsed.vocab, sentences: parsed.sentences,
        }, null, 2) + '\n');
        made++;
        console.log(`skeleton: ${ep.id} ${ep.title} (${parsed.sentences.length} sentences)`);
      } catch (err) {
        console.warn(`skip ${ep.id}: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 250)); // be polite to BBC
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  console.log(`transcripts: ${made} new skeletons`);
}

main().catch((err) => { console.error(err); process.exit(1); });
