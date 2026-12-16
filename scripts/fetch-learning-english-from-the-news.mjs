#!/usr/bin/env node
/**
 * Periodically crawl BBC Learning English from the News (B2–C1 course).
 *
 * Sources:
 *   - BBC podcast RSS https://podcasts.files.bbci.co.uk/p05hw4bq.rss
 *     (episode list, programme pid, vpid, dates, durations)
 *   - BBC Learning English episode pages
 *     https://www.bbc.co.uk/learningenglish/english/features/
 *       learning-english-from-the-news_<year>/<yymmdd>
 *     ("The story" summary, "News headlines", "Key words and phrases"
 *      vocabulary, and the official downloads.bbc.co.uk MP3 link)
 *
 * The learning page has NO full transcript — only the story summary and
 * three headline vocabulary items. Episode sentences therefore come
 * from local Whisper transcription (faster-whisper base.en, word
 * timestamps) plus manual Chinese translation; see
 * `transcriptSource: "whisper"` in each per-episode JSON.
 *
 * ListenLeap does not carry this programme (checked 2026-12-16 via
 * /front-api/podcast/searchPcPodcastList: no match for the title, and
 * the "BBC英语教学" show is a different feed, p02pc9st), so there is no
 * China-reachable mirror yet and playback uses the BBC official MP3
 * direct link. Mainland-China reachability of downloads.bbc.co.uk is
 * UNVERIFIED. If a mirror appears later, fill `mirrorUrl` (match by
 * vpid in the mirror's downloadUrl) — this script preserves it.
 *
 * MP3s are NEVER downloaded into this repo.
 *
 * Usage:
 *   node scripts/fetch-learning-english-from-the-news.mjs            # latest 20
 *   node scripts/fetch-learning-english-from-the-news.mjs --limit=30
 *
 * Existing catalog entries are always kept (union with the latest N);
 * their status, category and mirrorUrl are preserved, and existing
 * per-episode JSON files are never overwritten. New episodes land as
 * skeletons: official vocabulary (zh empty), no sentences. Transcribe
 * + translate + extend vocab to 5–8, then mark "ready" in both the
 * catalog and the per-episode file.
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://podcasts.files.bbci.co.uk/p05hw4bq.rss';
const OUT_DIR = join(ROOT, 'public/data/learning-english-from-the-news');
const EP_DIR = join(OUT_DIR, 'episodes');
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Rough Chinese category from title/description keywords; existing
// catalog categories are preserved, so hand-tuned values survive.
const CATEGORY_RULES = [
  [/playstation|game|disc/i, '游戏'],
  [/exam|school|student|pupil|education|university/i, '教育'],
  [/trade|tariff|summit|econom/i, '经贸'],
  [/\bAI\b|artificial intelligence|cyber|social media|meta|hacking|tech/i, '科技'],
  [/transplant|kidney|mental|health|diet|fibre|food|coffee|brain|dementia/i, '健康'],
  [/climate|eclipse|solar|flood|earthquake|storm|wildfire/i, '环境与灾害'],
  [/migrant|protest/i, '社会'],
  [/attack|killed|airport|militant|war/i, '国际'],
  [/election|president|prime minister|government|resign|coalition|vote/i, '政治'],
];
const guessCategory = (title) =>
  CATEGORY_RULES.find(([re]) => re.test(title))?.[1] ?? '国际新闻';

const decode = (s = '') =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&rsquo;/g, '’').replace(/&lsquo;/g, '‘')
    .replace(/&rdquo;/g, '”').replace(/&ldquo;/g, '“')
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

/** Parse a BBC Learning English episode page. */
function parseLearningPage(html) {
  const audioUrl =
    html.match(/https:\/\/downloads\.bbc\.co\.uk\/[^\s"<>]+_download\.mp3/)?.[0] ?? null;
  const dateM = html.match(/Episode\s+\d{6}\s*<\/b>\s*\/\s*(\d{1,2})\s+(\w{3})\s+(\d{4})/);
  const months = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
    Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
  const date = dateM
    ? `${dateM[3]}-${months[dateM[2]]}-${dateM[1].padStart(2, '0')}` : null;

  // "The story" summary paragraphs, up to "News headlines".
  let story = '';
  const storyM = html.match(/The story<\/strong><\/p>([\s\S]*?)<h3>News headlines/);
  if (storyM) {
    story = [...storyM[1].matchAll(/<p>([\s\S]*?)<\/p>/g)]
      .map((m) => stripTags(m[1])).filter(Boolean).join(' ');
  }

  // "Key words and phrases": <p><strong>term<br/></strong>definition</p>
  // followed by <ul><li>example</li></ul> (example kept in definition).
  const vocab = [];
  const vocabM = html.match(/Key words and phrases<\/strong><\/h3>([\s\S]*?)<p><strong[^>]*>Next<\/strong>/);
  if (vocabM) {
    const re = /<p><strong>([\s\S]*?)(?:<br\s*\/?>)?<\/strong>([\s\S]*?)<\/p>\s*<ul>\s*<li>([\s\S]*?)<\/li>/g;
    for (const m of vocabM[1].matchAll(re)) {
      const term = stripTags(m[1]);
      const definition = stripTags(m[2]);
      const example = stripTags(m[3]);
      if (term && definition) {
        vocab.push({ term, definition: example ? `${definition} — e.g. ${example}` : definition, zh: '' });
      }
    }
  }
  return { audioUrl, date, story, vocab };
}

async function main() {
  const rss = await fetchText(RSS_URL);
  const cover = rss.match(/<itunes:image href="([^"]+)"/)?.[1]
    ?.replace('http://', 'https://').replace('/3000x3000/', '/672x672/') ?? null;
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const xml = m[1];
    const enclosure = xml.match(/enclosure url="([^"]+)"/)?.[1] ?? '';
    const vpid = enclosure.match(/vpid\/([a-z0-9]+)\.mp3/)?.[1] ?? null;
    const pid = pick(xml, 'link').match(/programmes\/([a-z0-9]+)/)?.[1] ?? null;
    const pub = new Date(pick(xml, 'pubDate'));
    const rssDate = pub.toISOString().slice(0, 10);
    const descHtml = pick(xml, 'description');
    // Learning page URL is usually linked in the RSS description; its
    // yymmdd code is the episode id (can differ by a day from pubDate).
    const pageM = descHtml.match(
      /https:\/\/www\.bbc\.co\.uk\/learningenglish\/english\/features\/learning-english-from-the-news_(\d{4})\/(\d{6})/);
    const code = pageM?.[2] ?? rssDate.slice(2).replaceAll('-', '');
    const pageUrl = pageM?.[0]
      ?? `https://www.bbc.co.uk/learningenglish/english/features/learning-english-from-the-news_${rssDate.slice(0, 4)}/${code}`;
    return {
      id: `news-${code}`,
      pid,
      vpid,
      title: pick(xml, 'title'),
      rssDate,
      duration: Number(pick(xml, 'itunes:duration')) || null,
      rssDescription: stripTags(descHtml),
      enclosure: enclosure.replace('http://', 'https://'),
      pageUrl,
    };
  }).filter((i) => i.pid && i.vpid);
  console.log(`RSS: ${items.length} episodes`);

  // Existing catalog: keep every entry, preserve status/category/mirror.
  let existing = [];
  try {
    existing = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const existingById = new Map(existing.map((e) => [e.id, e]));

  const selected = items.filter(
    (item, idx) => idx < limit || existingById.has(item.id));

  await mkdir(EP_DIR, { recursive: true });
  const episodes = [];
  let skeletons = 0;
  for (const item of selected) {
    const prev = existingById.get(item.id);
    // Learning page: summary, official vocab, official MP3 link.
    // Only fetched when needed (new episode, or catalog fields missing);
    // ready episodes keep their catalog data untouched.
    let page = null;
    if (!prev || prev.status !== 'ready') {
      try {
        page = parseLearningPage(await fetchText(item.pageUrl));
      } catch (e) {
        console.warn(`WARN learning page failed ${item.id}: ${e.message}`);
      }
      await sleep(600);
    }
    const date = page?.date ?? prev?.date ?? item.rssDate;
    const description = (page?.story || prev?.description || item.rssDescription)
      .slice(0, 400);
    const ep = {
      id: item.id,
      pid: item.pid,
      title: item.title,
      date,
      duration: item.duration,
      description,
      category: prev?.category ?? guessCategory(item.title),
      audioUrl: page?.audioUrl ?? prev?.audioUrl ?? item.enclosure,
      vpid: item.vpid,
      pageUrl: item.pageUrl,
      status: prev?.status ?? 'skeleton',
      ...(prev?.mirrorUrl ? { mirrorUrl: prev.mirrorUrl } : {}),
    };
    episodes.push(ep);
    const epPath = join(EP_DIR, `${item.id}.json`);
    if (!(await exists(epPath))) {
      const vocab = page?.vocab ?? [];
      if (!vocab.length) console.warn(`WARN no official vocab parsed: ${item.id} ${item.title}`);
      await writeFile(epPath, JSON.stringify({
        id: item.id, pid: item.pid, title: item.title, date, status: 'skeleton',
        audioUrl: ep.audioUrl, vpid: item.vpid, pageUrl: item.pageUrl,
        vocab, sentences: [], duration: item.duration,
        transcriptSource: 'whisper',
      }, null, 2) + '\n');
      skeletons += 1;
      console.log(`skeleton ${item.id} ${date} ${item.title} (vocab ${vocab.length})`);
    }
  }
  episodes.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify({
    programme: 'Learning English from the News',
    pid: 'p05hw4bq',
    source: 'https://www.bbc.co.uk/programmes/p05hw4bq/episodes/downloads',
    rss: RSS_URL,
    cover,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  }, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes (${episodes.filter((e) => e.status === 'ready').length} ready), ${skeletons} new skeletons`);
}

main().catch((e) => { console.error(e); process.exit(1); });
