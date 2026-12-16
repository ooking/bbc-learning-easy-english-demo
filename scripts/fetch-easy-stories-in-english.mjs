#!/usr/bin/env node
/**
 * Periodically crawl Easy Stories in English (B1–B2 graded stories).
 *
 * Sources:
 *   - Megaphone RSS https://feeds.megaphone.fm/GLSS2276105381
 *     (episode list; title carries the level tag, e.g. "(Intermediate)";
 *      enclosure embeds the Megaphone GLSS episode id; <link> is the
 *      easystoriesinenglish.com transcript page)
 *   - easystoriesinenglish.com WordPress REST API
 *     (categories 11 = L3 Intermediate, 10 = L2 Pre-Intermediate;
 *      posts carry the full official transcript)
 *   - ListenLeap front-api show 23zdIqNUb0riR51woKIEoF
 *     (China-reachable mirror audio; records carry audioUrl = mirror and
 *      downloadUrl = original, matched exactly by Megaphone GLSS id)
 *
 * Selection: latest Intermediate episodes first, filled with the latest
 * Pre-Intermediate ones up to --limit (ListenLeap only carries part of the
 * archive, so Intermediate alone may not reach the limit). Existing
 * catalog entries are always kept (union), their ready/skeleton status
 * and mirrorUrl are preserved, and existing per-episode JSON files are
 * never overwritten. New episodes land as skeletons: sentences split from
 * the official transcript, empty `zh`, null timestamps. Fill those with
 * alignment (faster-whisper tiny.en against the mirror audio) +
 * translation, then mark "ready".
 *
 * MP3s are NEVER downloaded into this repo. Playback defaults to the
 * ListenLeap mirror, falling back to the Megaphone direct link.
 * Requests are serial with a small delay.
 *
 * Usage:
 *   node scripts/fetch-easy-stories-in-english.mjs            # latest 20
 *   node scripts/fetch-easy-stories-in-english.mjs --limit=30
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://feeds.megaphone.fm/GLSS2276105381';
const WP = 'https://easystoriesinenglish.com/wp-json/wp/v2';
const LL_API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const LL_SHOW_ID = '23zdIqNUb0riR51woKIEoF'; // Easy Stories in English on ListenLeap
const OUT_DIR = join(ROOT, 'public/data/easy-stories-in-english');
const EP_DIR = join(OUT_DIR, 'episodes');
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CATEGORY_ZH = { 'Intermediate': '中级', 'Pre-Intermediate': '准中级' };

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
  decode(s.replace(/<[^>]+>/g, ''))
    .replace(/[\s  ⁠]+/g, ' ')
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
async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return { json: await res.json(), totalPages: Number(res.headers.get('x-wp-totalpages') ?? 1) };
}
async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

/** Split a transcript paragraph into sentences (quotes, abbreviations,
 *  decimals and domains must not break sentences). */
function splitSentences(text) {
  const guarded = text
    .replace(/\b(Mr|Mrs|Ms|Dr|St|e\.g|i\.e|etc)\./g, '$1')
    .replace(/\b(U\.S|U\.K|D\.C)\.(?=\s+[a-z0-9])/g, '$1')
    .replace(/(\d)\.(\d)/g, '$1$2')
    .replace(/\b([A-Z])\.(?=\s+[a-z])/g, '$1')
    .replace(/([A-Za-z])\.([A-Za-z])/g, '$1$2');
  const parts = guarded.match(/[^.!?…]+[.!?…]+["'”’)]*\s*|[^.!?…]+$/g) ?? [guarded];
  const out = [];
  for (const part of parts) {
    const s = part.replace(//g, '.').trim();
    if (!s) continue;
    if (out.length && /^[a-z]/.test(s) && !/[.!?…]["'”’)]*$/.test(out[out.length - 1])) {
      out[out.length - 1] += ` ${s}`;
    } else if (out.length && /^[a-z‘']/.test(s) && /[,;:]["'”’)]*$/.test(out[out.length - 1])) {
      out[out.length - 1] += ` ${s}`;
    } else {
      out.push(s);
    }
  }
  return out;
}

const DROP = new Set([
  'download as a pdf', 'watch on youtube', 'attributions', 'the end',
  'transcript', 'story', 'jump to the transcript', 'jump to the conversation',
  'end of part one', 'end of part two',
]);
const normTitle = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Parse a WP episode post into [{speaker, en}] sentences.
 *  New-format pages carry a reading STORY section followed by the spoken
 *  TRANSCRIPT; only the latter matches the audio. Intro chat, vocabulary
 *  explanations, story and outro are all kept so timestamps stay
 *  continuous. */
function parseTranscript(htmlContent, titleClean) {
  const blocks = htmlContent
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<figure[\s\S]*?<\/figure>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|div|blockquote)>/gi, '\n')
    .split('\n')
    .map((b) => stripTags(b))
    .filter(Boolean);
  const tIdx = blocks.indexOf('TRANSCRIPT');
  const lines = tIdx >= 0 ? blocks.slice(tIdx + 1) : blocks;
  const sentences = linesToSentences(lines, titleClean);
  // New-format episodes tell the story twice: once with explanations
  // (in TRANSCRIPT), then again without interruptions. The clean repeat
  // is the STORY section; insert it after the transition sentences so
  // every spoken sentence is present and timestamps stay continuous.
  const sIdx = blocks.indexOf('STORY');
  const transIdx = sentences.findLastIndex((x) => /(without|no) interruptions/i.test(x.en));
  if (sIdx >= 0 && tIdx > sIdx && transIdx >= 0) {
    let insertAt = transIdx + 1;
    while (insertAt < sentences.length
        && /listen and enjoy/i.test(sentences[insertAt].en)) insertAt += 1;
    const story = linesToSentences(blocks.slice(sIdx + 1, tIdx), titleClean);
    if (story.length) {
      sentences.splice(insertAt, 0,
        { speaker: 'Ariel Goodbody', en: `${titleClean}.`, zh: '', start: null, end: null },
        ...story,
        { speaker: 'Ariel Goodbody', en: 'The end.', zh: '', start: null, end: null });
    }
  }
  return sentences;
}

function linesToSentences(lines, titleClean) {
  const sentences = [];
  for (let line of lines) {
    const low = line.toLowerCase().replace(/[. ]+$/, '');
    if (DROP.has(low)) continue;
    if (/^\[.*\]$/.test(line)) continue; // [intro], [transition], ...
    if (normTitle(line) === normTitle(titleClean)) continue;
    if (/^download (as|this episode as) (a )?pdf\.?$/i.test(line)) continue;
    if (/^jump back to the story\.?$/i.test(line)) continue;
    if (line.length < 70 && /[–-] transcript\.?$/i.test(line)) continue;
    if (!/[A-Za-z0-9一-鿿]/.test(line)) continue;
    let speaker = 'Ariel Goodbody';
    const m = line.match(/^(Ariel Goodbody|Alastair Budge):\s*(.*)$/);
    if (m) { speaker = m[1]; line = m[2]; }
    for (const en of splitSentences(line)) {
      sentences.push({ speaker, en, zh: '', start: null, end: null });
    }
  }
  return sentences;
}

/** Story summary from the RSS description: drop promo/ad sentences
 *  (Babbel spots, support/classes plugs, transcript links, metadata)
 *  and keep the first story sentences. */
function cleanDescription(desc) {
  const text = stripTags(decode(desc).replace(/[\u2060\ufeff]/g, ' ')).split(/new vocabulary/i)[0];
  const drop = [
    /babbel/i, /without adverts/i, /support is appreciated/i,
    /book a class/i, /% off/i, /for the full transcript/i,
    /^(level|genre|vocabulary|setting|word count|author):/i,
    /ad choices/i, /megaphone\.fm/i, /^\d{1,2}:\d{2}\s/,
    /new vocabulary/i, /angebot/i, /easystoriesinenglish\.com\/(support|classes)/i,
  ];
  const kept = splitSentences(text).filter((s) => !drop.some((re) => re.test(s)));
  let out = '';
  for (const s of kept) {
    if (out && out.length + s.length + 1 > 400) break;
    out = out ? `${out} ${s}` : s;
    if (out.length >= 200) break;
  }
  return out.slice(0, 400);
}

async function fetchMirrorRecords() {
  const records = [];
  for (let page = 1; ; page += 1) {
    const url = `${LL_API}?showId=${LL_SHOW_ID}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape page ${page}`);
    records.push(...list.records);
    if (records.length >= list.total || !list.records.length) break;
    await sleep(800);
  }
  return records;
}

async function main() {
  const rss = await fetchText(RSS_URL);
  // Official show art, downloaded once to public/covers/ (800px JPEG);
  // remote source: the RSS <itunes:image> (megaphone-images.spotifycdn.com).
  const cover = 'covers/easy-stories-in-english.jpg';
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const xml = m[1];
    const title = pick(xml, 'title');
    const level = title.match(/\(([^)]+)\)\s*$/)?.[1] ?? null;
    const enclosure = xml.match(/<enclosure url="([^"]+)"/)?.[1] ?? '';
    const glss = decode(enclosure).match(/traffic\.megaphone\.fm\/(GLSS\d+)\.mp3/)?.[1] ?? null;
    const link = pick(xml, 'link');
    const slug = link.match(/easystoriesinenglish\.com\/([A-Za-z0-9_-]+)/i)?.[1]?.toLowerCase() ?? null;
    return {
      title,
      titleClean: title.replace(/\s*\([^)]+\)\s*$/, '').trim(),
      level,
      slug,
      glss,
      guid: pick(xml, 'guid'),
      date: new Date(pick(xml, 'pubDate')).toISOString().slice(0, 10),
      duration: Number(pick(xml, 'itunes:duration')) || null,
      description: cleanDescription(pick(xml, 'description')),
    };
  }).filter((i) => i.slug && i.glss && CATEGORY_ZH[i.level]);
  console.log(`RSS: ${items.length} Intermediate/Pre-Intermediate episodes`);

  // WP transcript posts (Intermediate + Pre-Intermediate), by slug/title.
  const posts = [];
  for (const cat of [11, 10]) {
    let page = 1;
    let totalPages = 1;
    do {
      const { json, totalPages: tp } = await fetchJson(
        `${WP}/posts?categories=${cat}&per_page=100&page=${page}&_fields=id,date,link,slug,title,categories,content`);
      posts.push(...json);
      totalPages = tp;
      page += 1;
      await sleep(500);
    } while (page <= totalPages);
  }
  const bySlug = new Map();
  const byTitle = new Map();
  for (const p of posts) {
    if (!bySlug.has(p.slug)) bySlug.set(p.slug, p);
    const t = decode(p.title.rendered).trim().toLowerCase();
    if (!byTitle.has(t)) byTitle.set(t, p);
  }
  console.log(`WP: ${posts.length} posts`);

  // ListenLeap mirror records, matched by Megaphone GLSS id.
  const records = await fetchMirrorRecords();
  const mirrorByGlss = new Map();
  for (const r of records) {
    const glss = (r.downloadUrl ?? '').match(/traffic\.megaphone\.fm\/(GLSS\d+)\.mp3/)?.[1];
    if (glss && r.audioUrl) mirrorByGlss.set(glss, r);
  }
  console.log(`ListenLeap: ${records.length} records, ${mirrorByGlss.size} with mirror`);

  // Existing catalog: keep every entry, preserve status and mirrorUrl.
  let existing = [];
  try {
    existing = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const existingById = new Map(existing.map((e) => [e.id, e]));

  // Latest Intermediate first, then latest Pre-Intermediate, up to limit;
  // existing entries are always kept on top of that. Episodes without a
  // ListenLeap mirror rank last (playback is mirror-first for China
  // reachability), so a new episode joins once ListenLeap mirrors it.
  const byDateDesc = (a, b) => b.date.localeCompare(a.date);
  // A mirror whose duration is far off the RSS duration is broken
  // (e.g. Three Balls of Wool: 724s of ads vs a 2385s episode) and
  // does not count as mirrored.
  const saneMirror = (i) => {
    const m = mirrorByGlss.get(i.glss);
    return m && (!i.duration || !m.duration || m.duration / 1000 > 0.7 * i.duration)
      ? m : null;
  };
  const mirrored = (i) => Boolean(saneMirror(i));
  const ranked = [
    ...items.filter((i) => i.level === 'Intermediate' && mirrored(i)).sort(byDateDesc),
    ...items.filter((i) => i.level === 'Pre-Intermediate' && mirrored(i)).sort(byDateDesc),
    ...items.filter((i) => i.level === 'Intermediate' && !mirrored(i)).sort(byDateDesc),
    ...items.filter((i) => i.level === 'Pre-Intermediate' && !mirrored(i)).sort(byDateDesc),
  ];
  const selected = [];
  const skipped = [];
  for (const item of ranked) {
    const id = `esie-${item.slug}`;
    const post = bySlug.get(item.slug) ?? byTitle.get(item.titleClean.toLowerCase());
    if (!post) {
      if (selected.length < limit) skipped.push(item.title);
      continue;
    }
    if (selected.length >= limit && !existingById.has(id)) continue;
    selected.push({ item, post, id });
  }
  if (skipped.length) console.log(`skipped (no transcript page): ${skipped.join(' | ')}`);

  await mkdir(EP_DIR, { recursive: true });
  const episodes = [];
  const durationDiffs = [];
  let skeletons = 0;
  for (const { item, post, id } of selected) {
    const prev = existingById.get(id);
    const mirror = saneMirror(item);
    if (!mirror && mirrorByGlss.has(item.glss)) console.warn(`WARN broken mirror skipped: ${id} ${item.titleClean}`);
    const mirrorUrl = mirror?.audioUrl ?? prev?.mirrorUrl;
    if (mirror?.duration && item.duration
        && Math.abs(mirror.duration / 1000 - item.duration) > 3) {
      durationDiffs.push(`${id} ${item.titleClean}: rss ${item.duration}s vs mirror ${(mirror.duration / 1000).toFixed(1)}s`);
    }
    const ep = {
      id,
      pid: item.guid,
      title: item.titleClean,
      date: post.date.slice(0, 10),
      duration: mirror?.duration ? Math.round(mirror.duration / 1000) : item.duration,
      description: item.description,
      category: CATEGORY_ZH[item.level],
      audioUrl: `https://traffic.megaphone.fm/${item.glss}.mp3`,
      pageUrl: post.link,
      status: prev?.status ?? 'skeleton',
      ...(mirrorUrl ? { mirrorUrl } : {}),
    };
    episodes.push(ep);
    const epPath = join(EP_DIR, `${id}.json`);
    if (!(await exists(epPath))) {
      const sentences = parseTranscript(post.content.rendered, item.titleClean);
      if (!sentences.length) console.warn(`WARN no sentences parsed: ${id} ${item.titleClean}`);
      await writeFile(epPath, JSON.stringify({
        id, pid: item.guid, title: item.titleClean, date: post.date.slice(0, 10),
        status: 'skeleton', audioUrl: ep.audioUrl, pageUrl: post.link,
        duration: ep.duration,
        vocab: [], sentences,
        ...(mirrorUrl ? { mirrorUrl } : {}),
      }, null, 2) + '\n');
      skeletons += 1;
      console.log(`skeleton ${id} ${post.date.slice(0, 10)} ${item.titleClean} (${sentences.length} sentences)`);
    } else if (mirrorUrl) {
      // Refresh mirrorUrl in the per-episode file without touching the rest.
      const data = JSON.parse(await readFile(epPath, 'utf8'));
      if (data.mirrorUrl !== mirrorUrl) {
        data.mirrorUrl = mirrorUrl;
        await writeFile(epPath, JSON.stringify(data, null, 2) + '\n');
      }
    }
  }
  episodes.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify({
    programme: 'Easy Stories in English',
    source: 'https://easystoriesinenglish.com/',
    rss: RSS_URL,
    cover,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  }, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes (${episodes.filter((e) => e.status === 'ready').length} ready, ${episodes.filter((e) => e.mirrorUrl).length} mirrored), ${skeletons} new skeletons`);
  if (durationDiffs.length) console.log(`duration diffs >3s (rss vs mirror):\n  ${durationDiffs.join('\n  ')}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
