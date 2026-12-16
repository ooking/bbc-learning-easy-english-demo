#!/usr/bin/env node
/**
 * Periodically crawl Spotlight English (A1 course).
 *
 * Sources:
 *   - Spreaker RSS https://www.spreaker.com/show/4065149/episodes/feed
 *     (episode list, dates, durations; enclosure redirects via podtrac)
 *   - spotlightenglish.com WordPress REST API
 *     (programme posts carry the full official transcript, Voice 1/2/3)
 *
 * RSS items are matched to WP posts by Spreaker episode id embedded in
 * the post content, falling back to exact title (re-uploads get a new
 * Spreaker id but keep the old transcript page). RSS items with no
 * transcript page (archive re-uploads) are skipped.
 *
 * MP3s are NEVER downloaded into this repo. The site streams the
 * api.spreaker.com direct link at play time (302 to signed CloudFront,
 * Range supported, Access-Control-Allow-Origin: *).
 *
 * Usage:
 *   node scripts/fetch-spotlight.mjs            # latest 50 with transcript
 *   node scripts/fetch-spotlight.mjs --limit=60
 *
 * Existing catalog entries are always kept (union with the latest N),
 * their ready/skeleton status is preserved, and existing per-episode
 * JSON files are never overwritten. New episodes land as skeletons:
 * sentences split by speaker, empty `zh`, null timestamps. Fill those
 * with scripts/align-batch.py (EPISODES_DIR=public/data/spotlight/episodes)
 * + translation, then mark "ready".
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://www.spreaker.com/show/4065149/episodes/feed';
const WP = 'https://spotlightenglish.com/wp-json/wp/v2';
const OUT_DIR = join(ROOT, 'public/data/spotlight');
const EP_DIR = join(OUT_DIR, 'episodes');
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 50);

const CATEGORY_ZH = {
  'Art': '艺术', 'Biography': '人物传记', 'Books': '书籍', 'Christmas': '圣诞',
  'Culture': '文化', 'Disability': '残障与包容', 'Education': '教育',
  'English Learning': '英语学习', 'Film & Television': '影视',
  'Food & Drink': '饮食', 'Games': '游戏', 'Health & Medicine': '健康',
  'History': '历史', 'Holidays': '节日', 'International UN Days': '国际日',
  'Music': '音乐', 'Nature': '自然', 'Relationships': '人际关系',
  'Science and Technology': '科技', 'Society': '社会', 'Sport': '运动',
  'The Environment': '环境', 'Travel': '旅行', 'Work and Business': '工作',
  'Your Life': '生活',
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
async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return { json: await res.json(), totalPages: Number(res.headers.get('x-wp-totalpages') ?? 1) };
}
async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

/** Split a transcript paragraph into sentences (simple A1 prose, but
 *  quotes, abbreviations and decimals must not break sentences). */
function splitSentences(text) {
  const guarded = text
    .replace(/\b(Mr|Mrs|Ms|Dr|St|e\.g|i\.e|etc)\./g, '$1\u0001')
    .replace(/\b(U\.S|U\.K|D\.C)\.(?=\s+[a-z0-9])/g, '$1\u0001')
    .replace(/(\d)\.(\d)/g, '$1\u0001$2')
    .replace(/\b([A-Z])\./g, '$1\u0001');
  const parts = guarded.match(/[^.!?]+[.!?]+["'”’)]*\s*|[^.!?]+$/g) ?? [guarded];
  const out = [];
  for (const part of parts) {
    const s = part.replace(/\u0001/g, '.').trim();
    if (!s) continue;
    // "...," she said. / a fragment starting lowercase belongs to the previous sentence.
    if (out.length && /^[a-z]/.test(s) && !/[.!?]["'”’)]*$/.test(out[out.length - 1].replace(/["'”’)]+$/, ''))) {
      out[out.length - 1] += ` ${s}`;
    } else if (out.length && /^[a-z]/.test(s) && /[,;:]["'”’)]*$/.test(out[out.length - 1])) {
      out[out.length - 1] += ` ${s}`;
    } else {
      out.push(s);
    }
  }
  return out;
}

/** Parse a WP programme post into [{speaker, en}] sentences. */
function parseTranscript(htmlContent) {
  const blocks = htmlContent
    .replace(/<figure[\s\S]*?<\/figure>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li)>/gi, '\n')
    .split('\n')
    .map((b) => stripTags(b))
    .filter(Boolean);
  const turns = [];
  let speaker = null;
  for (let block of blocks) {
    if (/^Questions?:$/i.test(block)) break;
    // "Voice 1" alone, or trailing after <br> inside a paragraph.
    const tail = block.match(/^(.*?)\s*Voice (\d)$/);
    if (tail && tail[1] && !/[.!?]["'”’)]*$/.test(tail[1])) {
      // e.g. "Click here ... YouTube. Voice 3" handled below; a trailing
      // marker after real text starts the next turn.
      block = tail[1].trim();
      if (block && speaker) turns.push({ speaker, text: block });
      speaker = `Voice ${tail[2]}`;
      continue;
    }
    const alone = block.match(/^Voice (\d)$/);
    if (alone) { speaker = `Voice ${alone[1]}`; continue; }
    if (!speaker) continue;
    if (/^Click here to follow along/i.test(block)) continue;
    turns.push({ speaker, text: block });
  }
  // Host names from the intro: "Welcome to Spotlight. I'm X." / "And I'm Y."
  const full = turns.map((t) => t.text).join(' ');
  const names = {};
  const m1 = full.match(/Welcome to Spotlight\. I['’]m ([A-Z][a-z]+(?: [A-Z][a-z]+)?)\./);
  const m2 = full.match(/And I['’]m ([A-Z][a-z]+(?: [A-Z][a-z]+)?)[. ]/);
  if (m1) names['Voice 1'] = m1[1];
  if (m2) names['Voice 2'] = m2[1];
  const sentences = [];
  for (let { speaker: sp, text } of turns) {
    text = text.replace(/(I['’]m [A-Z][a-z]+ [A-Z][a-z]+) Spotlight uses/, '$1. Spotlight uses');
    for (const en of splitSentences(text)) {
      sentences.push({ speaker: names[sp] ?? sp, en, zh: '', start: null, end: null });
    }
  }
  return sentences;
}

async function main() {
  const rss = await fetchText(RSS_URL);
  const cover = rss.match(/<itunes:image href="([^"]+)"/)?.[1] ?? null;
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const xml = m[1];
    const enclosure = xml.match(/enclosure url="([^"]+)"/)?.[1] ?? '';
    const sid = enclosure.match(/download\/episode\/(\d+)/)?.[1] ?? null;
    const duration = Number(pick(xml, 'itunes:duration')) || null;
    return {
      sid,
      title: pick(xml, 'title'),
      date: new Date(pick(xml, 'pubDate')).toISOString().slice(0, 10),
      duration,
      description: stripTags(pick(xml, 'description')).slice(0, 400),
    };
  }).filter((i) => i.sid);
  console.log(`RSS: ${items.length} episodes`);

  // All WP posts, indexed by embedded Spreaker id and by title.
  const posts = [];
  let page = 1;
  let totalPages = 1;
  do {
    const { json, totalPages: tp } = await fetchJson(
      `${WP}/posts?per_page=100&page=${page}&_fields=id,date,link,title,categories,content`);
    posts.push(...json);
    totalPages = tp;
    page += 1;
  } while (page <= totalPages);
  const { json: cats } = await fetchJson(`${WP}/categories?per_page=100&_fields=id,name`);
  const catName = new Map(cats.map((c) => [c.id, decode(c.name)]));
  const bySid = new Map();
  const byTitle = new Map();
  for (const p of posts) {
    for (const m of p.content.rendered.matchAll(/spreaker\.com\/(?:v2\/episodes|download\/episode)\/(\d+)/g)) {
      bySid.set(m[1], p);
    }
    const t = decode(p.title.rendered).trim().toLowerCase();
    if (!byTitle.has(t)) byTitle.set(t, p);
  }
  console.log(`WP: ${posts.length} posts, ${bySid.size} with Spreaker audio`);

  // Existing catalog: keep every entry, preserve status.
  let existing = [];
  try {
    existing = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const existingById = new Map(existing.map((e) => [e.id, e]));

  const selected = [];
  const skipped = [];
  for (const item of items) {
    const post = bySid.get(item.sid) ?? byTitle.get(item.title.trim().toLowerCase());
    const id = `sp-${item.sid}`;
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
  let skeletons = 0;
  for (const { item, post, id } of selected) {
    const title = decode(post.title.rendered).trim();
    const categoryEn = catName.get(post.categories?.[0]) ?? '';
    const ep = {
      id,
      pid: item.sid,
      title,
      date: item.date,
      duration: item.duration,
      description: item.description,
      category: CATEGORY_ZH[categoryEn] ?? categoryEn,
      audioUrl: `https://api.spreaker.com/v2/episodes/${item.sid}/download.mp3`,
      // ListenLeap mirror (China-reachable); refreshed by fetch-listenleap-mirror.mjs
      ...(existingById.get(id)?.mirrorUrl ? { mirrorUrl: existingById.get(id).mirrorUrl } : {}),
      pageUrl: post.link,
      status: existingById.get(id)?.status ?? 'skeleton',
    };
    episodes.push(ep);
    const epPath = join(EP_DIR, `${id}.json`);
    if (!(await exists(epPath))) {
      const sentences = parseTranscript(post.content.rendered);
      if (!sentences.length) console.warn(`WARN no sentences parsed: ${id} ${title}`);
      await writeFile(epPath, JSON.stringify({
        id, pid: item.sid, title, date: item.date, status: 'skeleton',
        audioUrl: ep.audioUrl, pageUrl: post.link, vocab: [], sentences,
      }, null, 2) + '\n');
      skeletons += 1;
      console.log(`skeleton ${id} ${item.date} ${title} (${sentences.length} sentences)`);
    }
  }
  episodes.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify({
    programme: 'Spotlight English',
    source: 'https://spotlightenglish.com/',
    rss: RSS_URL,
    cover,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  }, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes (${episodes.filter((e) => e.status === 'ready').length} ready), ${skeletons} new skeletons`);
}

main().catch((e) => { console.error(e); process.exit(1); });
