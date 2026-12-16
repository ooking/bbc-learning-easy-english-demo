#!/usr/bin/env node
/**
 * Periodically crawl English in a Minute (BBC, A2-B1).
 *
 * Sources (verified 2026-12-16):
 *   - Audio: the standalone English in a Minute podcast (p0bz8zmf)
 *     merged into Learning English Vocabulary in June 2024, so new
 *     episodes only appear in that feed:
 *     https://podcasts.files.bbci.co.uk/p02pc9xz.rss
 *     Filter items whose title starts with "English in a Minute".
 *   - Transcripts + vocabulary: the Series 5 feature pages
 *     https://www.bbc.co.uk/learningenglish/english/features/s5english_in_a_minute
 *     (one page per episode at .../<YYMMDD>, weekly video strand).
 *     The older course pages (learningenglish/english/course/eiam/
 *     unit-N/session-M) reorganise the pre-2024 archive and do not
 *     carry the new episodes, so they are not used here.
 *
 * The video strand runs months ahead of the podcast audio (e.g. the
 * 'post' video page is 2026-07-28, its podcast audio 2026-12-09),
 * so an episode is only selected once BOTH exist: latest podcast
 * episodes that have a matching transcript page, matched by
 * normalised title ("Four meanings of 'post'" == "4 meanings of
 * 'post'", "Phrases with heart" == "Phrases with 'heart'").
 * Repeat podcast uploads of an already-selected title are skipped.
 * Transcript pages note "This is not a word-for-word transcript";
 * the audio also has a short spoken intro/outro that is not in the
 * transcript, which the Whisper alignment simply leaves unmatched.
 *
 * MP3s are NEVER downloaded into this repo. The site streams the
 * BBC mediaselector URL at play time, or the ListenLeap mirror
 * (mirrorUrl, matched by BBC vpid) when one exists.
 *
 * Usage:
 *   node scripts/fetch-english-in-a-minute.mjs            # latest 20
 *   node scripts/fetch-english-in-a-minute.mjs --limit=30
 *
 * Existing catalog entries are always kept (union with the latest
 * N), their ready status and mirrorUrl are preserved, and existing
 * per-episode JSON files are never overwritten. New episodes land
 * as skeletons: sentences split by speaker, empty `zh`, null
 * timestamps, official vocabulary without `zh`. Fill those with
 * scripts/align-batch.py
 * (EPISODES_DIR=public/data/english-in-a-minute/episodes,
 * WHISPER_MODEL=tiny.en) + translation, then mark "ready".
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://podcasts.files.bbci.co.uk/p02pc9xz.rss';
const FEATURES_URL =
  'https://www.bbc.co.uk/learningenglish/english/features/s5english_in_a_minute';
const OUT_DIR = join(ROOT, 'public/data/english-in-a-minute');
const EP_DIR = join(OUT_DIR, 'episodes');
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const decode = (s = '') =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;|&lsquo;|&rsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&');

const stripTags = (s = '') =>
  decode(s
    // Block tags separate words; inline tags (<strong>term</strong>,
    // post<strong>-match</strong>, you<strong>'re</strong>) must not,
    // or they split contractions, quotes and hyphens.
    .replace(/<\/?(?:p|br|li|ul|ol|h[1-6]|div|tr)[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ''))
    .replace(/[\s  ]+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+'(re|m|s|ve|ll|d|t)\b/g, "'$1")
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

/** "English in a Minute: Four meanings of 'post'" -> "Four meanings of 'post'". */
function cleanTitle(title) {
  return stripTags(title)
    .replace(/^English in a Minute:\s*/i, '')
    .replace(/\s+Learning English Vocabulary$/i, '')
    .trim();
}

/** Match key across podcast/feature title spellings. */
function titleKey(title) {
  return cleanTitle(title)
    .toLowerCase()
    .replace(/\bfour\b/g, '4')
    .replace(/\bthree\b/g, '3')
    .replace(/['’‘]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function categoryOf(title) {
  if (/meanings of/i.test(title)) return '一词多义';
  if (/phrases with/i.test(title)) return '短语搭配';
  return '词汇用法';
}

/** Split a speaker turn into sentences, keeping domains/abbreviations intact. */
function splitSentences(text) {
  const guarded = text
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?…])/g, '$1')
    .replace(/\b(Mr|Mrs|Ms|Dr|St|e\.g|i\.e|etc)\./g, '$1\u0001')
    .replace(/(\w)\.(\w)/g, '$1\u0001$2') // bbclearningenglish.com, 1.5
    .replace(/\b([A-Z])\./g, '$1\u0001');
  const parts = guarded.match(/[^.!?…]+(?:\.\.\.|[.!?…])["')\]]*\s*|[^.!?…]+$/g) ?? [guarded];
  const out = [];
  for (const part of parts) {
    const s = part.replace(/\u0001/g, '.').trim();
    if (!s) continue;
    // Trailing fragments ("So, my work pass..." + "you need to…",
    // '"...," she said.') belong to the previous sentence.
    const prev = out[out.length - 1];
    if (prev && (prev.endsWith('...') || /^[a-z]/.test(s))) {
      out[out.length - 1] = `${prev} ${s}`;
    } else {
      out.push(s);
    }
  }
  return out;
}

/** Feature index page -> [{code, title, description}] newest first. */
function parseFeaturesIndex(html) {
  const lines = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .map((s) => decode(s).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const episodes = [];
  lines.forEach((line, i) => {
    const m = line.match(/^Episode (\d{6})$/);
    if (m && lines[i - 1]) {
      episodes.push({ code: m[1], title: lines[i - 1], description: lines[i + 2] ?? '' });
    }
  });
  return episodes;
}

/**
 * Parse one feature page: official vocabulary + transcript turns.
 * Vocabulary entries are a bold term line followed by a definition
 * (example sentences live in <ul> and are dropped). Transcript
 * turns start with a bold single-word speaker name.
 */
function parseFeaturePage(html, featureTitle) {
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');

  // --- vocabulary: between the episode title heading and the
  // "Download a free transcript" box.
  const vocab = [];
  const introAt = body.indexOf('Introduction');
  const downloadAt = body.search(/Download a free/);
  if (introAt >= 0 && downloadAt > introAt) {
    const section = body
      .slice(introAt, downloadAt)
      .replace(/<ul[\s\S]*?<\/ul>/gi, ' ')
      .replace(/<a[^>]*>\s*<img[\s\S]*?<\/a>/gi, ' ')
      // "<strong>term<br /></strong>definition" -> term on its own line.
      .replace(/<br\s*\/?>(\s*)<\/strong>/gi, '</strong><br />$1')
      .replace(/<strong([^>]*)>\s*<br\s*\/?>/gi, '<strong$1>');
    const lines = [];
    for (const block of section.split(/<\/?(?:p|h3)[^>]*>/i)) {
      for (const seg of block.split(/<br\s*\/?>/i)) {
        const text = stripTags(seg);
        if (!text || /^_+$/.test(text)) continue;
        const strongOnly = /^\s*<strong[^>]*>([\s\S]*?)<\/strong>\s*$/.test(seg.trim());
        lines.push({ text, strongOnly });
      }
    }
    // Vocabulary starts after the repeated episode-title line;
    // fall back to after the introduction paragraph.
    let start = lines.findIndex(
      (l, i) => i > 0 && titleKey(l.text) === titleKey(featureTitle));
    if (start < 0) start = Math.min(1, lines.length - 1);
    let current = null;
    for (const line of lines.slice(start + 1)) {
      if (line.strongOnly && line.text.length <= 90
          && !/^(introduction|next)$/i.test(line.text)) {
        current = { term: line.text, definition: '' };
        vocab.push(current);
      } else if (current) {
        current.definition = `${current.definition} ${line.text}`.trim();
      }
    }
    for (const v of vocab) v.definition = v.definition.replace(/\s+/g, ' ').trim();
  }

  // --- transcript: after the TRANSCRIPT marker, before "Next".
  const sentences = [];
  const marker = body.search(/<strong[^>]*>\s*(?:<br\s*\/?>)?\s*TRANSCRIPT\s*<\/strong>/i);
  if (marker >= 0) {
    let section = body.slice(marker);
    const nextAt = section.search(/<h3>\s*Next\s*<\/h3>/i);
    if (nextAt >= 0) section = section.slice(0, nextAt);
    const turns = [];
    let speaker = null;
    for (const block of section.split(/<\/?p[^>]*>/i)) {
      for (const seg of block.split(/<br\s*\/?>/i)) {
        const raw = seg.trim();
        const text = stripTags(raw);
        if (!text || /^_+$/.test(text) || text === 'TRANSCRIPT'
            || /^Note: This is not a word-for-word transcript\.?$/i.test(text)
            || /^Download a free transcript/i.test(text)) continue;
        const named = raw.match(/^<strong[^>]*>([A-Z][a-z]+)<\/strong>\s*([\s\S]*)$/);
        if (named && (!named[2].trim() || /^[A-Z'‘"“(]/.test(stripTags(named[2])))) {
          speaker = named[1];
          const rest = stripTags(named[2]);
          if (rest) turns.push({ speaker, text: rest });
          continue;
        }
        if (!speaker) continue;
        turns.push({ speaker, text });
      }
    }
    for (const { speaker: sp, text } of turns) {
      for (const en of splitSentences(text)) {
        sentences.push({ speaker: sp, en, zh: '', start: null, end: null });
      }
    }
  }
  return { vocab, sentences };
}

async function main() {
  const [rss, featuresHtml] = await Promise.all([
    fetchText(RSS_URL),
    fetchText(FEATURES_URL),
  ]);
  const features = parseFeaturesIndex(featuresHtml);
  const featureByKey = new Map();
  for (const f of features) {
    const key = titleKey(f.title);
    if (!featureByKey.has(key)) featureByKey.set(key, f);
  }
  console.log(`features index: ${features.length} episodes `
    + `(${features.at(-1)?.code} .. ${features[0]?.code})`);

  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map((m) => m[1])
    .filter((xml) => /^English in a Minute/i.test(pick(xml, 'title')))
    .map((xml) => {
      const enclosure = decode(xml.match(/enclosure url="([^"]+)"/)?.[1] ?? '');
      const descriptionHtml = pick(xml, 'description');
      return {
        pid: pick(xml, 'guid').split(':').pop(),
        vpid: enclosure.match(/vpid\/([a-z0-9]+)/)?.[1] ?? null,
        title: cleanTitle(pick(xml, 'title')),
        date: new Date(pick(xml, 'pubDate')).toISOString().slice(0, 10),
        duration: Number(pick(xml, 'itunes:duration')) || null,
        // First paragraph only; the rest is transcript/social boilerplate.
        description: stripTags(descriptionHtml.split(/<p>TRANSCRIPT|<p>FIND BBC/)[0]),
        // RSS enclosures use the "-low" mediaset, which routes through
        // Triton dynamic ad insertion (pre/post-roll ads of varying
        // length, verified 2026-12-16: 'tip' was 242s vs 61s episode).
        // The plain mediaset serves the ad-free BBC file directly, so
        // timestamps stay stable for every listener.
        audioUrl: enclosure
          .replace('http://', 'https://')
          .replace('/proto/http/', '/proto/https/')
          .replace('audio-nondrm-download-rss-low', 'audio-nondrm-download-rss'),
      };
    });
  console.log(`RSS: ${items.length} English in a Minute episodes in Learning English Vocabulary`);

  // Existing catalog: keep every entry, preserve status/mirrorUrl.
  let existing = [];
  try {
    existing = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const existingById = new Map(existing.map((e) => [e.id, e]));

  const selected = [];
  const seenKeys = new Set();
  const skipped = [];
  for (const item of items) {
    const id = `eiam-${item.pid}`;
    const feature = featureByKey.get(titleKey(item.title));
    if (!feature) {
      if (selected.length < limit) skipped.push(`${item.date} ${item.title} (no transcript page)`);
      continue;
    }
    if (seenKeys.has(titleKey(item.title)) && !existingById.has(id)) {
      if (selected.length < limit) skipped.push(`${item.date} ${item.title} (repeat upload)`);
      continue;
    }
    if (selected.length >= limit && !existingById.has(id)) continue;
    seenKeys.add(titleKey(item.title));
    selected.push({ item, feature, id });
  }
  if (skipped.length) console.log(`skipped:\n  ${skipped.join('\n  ')}`);

  await mkdir(EP_DIR, { recursive: true });
  const episodes = [];
  let skeletons = 0;
  for (const { item, feature, id } of selected) {
    const pageUrl = `${FEATURES_URL}/${feature.code}`;
    const prev = existingById.get(id);
    const epPath = join(EP_DIR, `${id}.json`);
    let local = null;
    if (await exists(epPath)) {
      try { local = JSON.parse(await readFile(epPath, 'utf8')); } catch { /* regenerate below */ }
    }
    const ep = {
      id,
      pid: item.pid,
      title: item.title,
      date: item.date,
      // Aligned duration from the episode file beats the RSS value,
      // which is occasionally wrong for this strand.
      duration: local?.duration ? Math.round(local.duration) : item.duration,
      description: item.description,
      category: categoryOf(item.title),
      audioUrl: item.audioUrl,
      vpid: item.vpid,
      // ListenLeap mirror (China-reachable); matched by vpid against
      // the Learning English Vocabulary show, see report notes.
      ...(prev?.mirrorUrl ?? local?.mirrorUrl
        ? { mirrorUrl: prev?.mirrorUrl ?? local.mirrorUrl } : {}),
      pageUrl,
      status: local?.status ?? prev?.status ?? 'skeleton',
    };
    episodes.push(ep);
    if (!local) {
      const html = await fetchText(pageUrl);
      const { vocab, sentences } = parseFeaturePage(html, feature.title);
      if (!sentences.length) console.warn(`WARN no sentences parsed: ${id} ${item.title}`);
      if (!vocab.length) console.warn(`WARN no vocab parsed: ${id} ${item.title}`);
      await writeFile(epPath, JSON.stringify({
        id, pid: item.pid, title: item.title, date: item.date, status: 'skeleton',
        audioUrl: ep.audioUrl, pageUrl, vocab, sentences,
      }, null, 2) + '\n');
      skeletons += 1;
      console.log(`skeleton ${id} ${item.date} ${item.title} `
        + `(${sentences.length} sentences, ${vocab.length} vocab, page ${feature.code})`);
      await sleep(300); // be polite to BBC
    }
  }
  episodes.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify({
    programme: 'English in a Minute',
    pid: 'p02pc9xz',
    feedProgramme: 'Learning English Vocabulary',
    source: FEATURES_URL,
    rss: RSS_URL,
    cover: 'https://ichef.bbci.co.uk/images/ic/672x672/p0hxy152.jpg',
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  }, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes `
    + `(${episodes.filter((e) => e.status === 'ready').length} ready), ${skeletons} new skeletons`);
}

main().catch((e) => { console.error(e); process.exit(1); });
