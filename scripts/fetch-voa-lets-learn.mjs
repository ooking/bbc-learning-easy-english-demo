#!/usr/bin/env node
/**
 * Crawl VOA Learning English "Let's Learn English" Level 1 (A1).
 *
 * Source (official, public domain):
 *   - Course page https://learningenglish.voanews.com/p/5644.html
 *     lists all 52 lessons in order.
 *   - Each lesson page carries the conversation transcript
 *     (Speaker: lines after the audio player's "Pop-out player"
 *     button) and a direct MP3 on voa-audio.voanews.eu
 *     (64 kbps file; the _hq 128 kbps twin is ignored).
 *   ListenLeap was checked 2026-12-16 (searchPcPodcastList,
 *   keyword=VOA / "Let's Learn English"): no such show, only
 *   "English in a Minute - VOA Learning English", so there is no
 *   mirrorUrl; playback uses the VOA MP3 directly (mainland-China
 *   reachability unverified).
 *
 * `date` is the original media date embedded in the MP3 path
 * (/vle/YYYY/MM/DD/), which is sequential by lesson. The pages'
 * datePublished values are 2018-2019 republication dates (Lesson 1
 * even shows 2019-09-10) and would scramble lesson order.
 *
 * MP3s are NEVER downloaded into this repo. New episodes land as
 * skeletons: sentences split by speaker, empty `zh`, null
 * timestamps. Fill those with scripts/align-batch.py
 * (EPISODES_DIR=public/data/voa-lets-learn/episodes,
 * WHISPER_MODEL=tiny.en) + translation, then mark "ready".
 * Re-running preserves ready status, mirrorUrl, duration, vocab,
 * and per-sentence zh/start/end (matched by exact English text).
 *
 * Usage:
 *   node scripts/fetch-voa-lets-learn.mjs            # lessons 1-20
 *   node scripts/fetch-voa-lets-learn.mjs --limit=52
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const COURSE_URL = 'https://learningenglish.voanews.com/p/5644.html';
const OUT_DIR = join(ROOT, 'public/data/voa-lets-learn');
const EP_DIR = join(OUT_DIR, 'episodes');
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Chinese scene/theme per lesson, for the category filter.
const CATEGORY_ZH = {
  1: '日常问候', 2: '自我介绍', 3: '打电话', 4: '物品询问',
  5: '房间与位置', 6: '问路找地点', 7: '职场日常', 8: '道歉与作息',
  9: '天气', 10: '指路', 11: '社区场所', 12: '家庭',
  13: '周末活动', 14: '穿搭购物', 15: '外貌描述', 16: '国籍与语言',
  17: '约时间', 18: '新闻播报', 19: '上班与新任务', 20: '工作技能',
};

// Obvious typos in the official transcript, fixed for learners.
const TEXT_FIXES = [
  [/That-That';s/g, "That—that's"],
  [/memorial s\b/g, 'memorials'],
  [/duck ’s/g, "duck's"],
  [/can not find ‘im/g, 'cannot find him'],
  [/beginningEnglish/g, 'beginning English'],
  [/coursefor/g, 'course for'],
  [/(?<!^)\*/g, ''], // inline footnote markers, e.g. "Phew!*" / "salons*,"; leading-* footnote lines are dropped in parseTranscript
];

const decode = (s = '') =>
  s
    .replace(/&#(x?[0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(n[0] === 'x' || n[0] === 'X' ? parseInt(n.slice(1), 16) : Number(n)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

const cleanText = (s) => {
  let t = decode(s.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/([“‘])\s+/g, '$1')
    .replace(/\s+([”’])/g, '$1')
    .trim();
  for (const [re, rep] of TEXT_FIXES) t = t.replace(re, rep);
  return t;
};

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}
async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

/** Split a transcript line into sentences (simple A1 prose, but
 *  quotes, abbreviations, decimals and ellipses must not break). */
function splitSentences(text) {
  const guarded = text
    // "…in Washington, D.C. Every day…" is two sentences: keep the
    // final dot as a boundary when a capital follows.
    .replace(/\bD\.C\.(?=\s+[A-Z])/g, 'D\u0001C.')
    .replace(/\b(Mr|Mrs|Ms|Dr|St|Mt|e\.g|i\.e|etc)\./g, '$1\u0001')
    .replace(/\b(U\.S\.|U\.K\.|D\.C\.|a\.m\.|p\.m\.)/g, (m) => m.replace(/\./g, '\u0001'))
    .replace(/(\d)\.(\d)/g, '$1\u0001$2')
    .replace(/(?<!\u0001)\b([A-Z])\.(?=\s|$)/g, '$1\u0001')
    .replace(/\.\.\./g, '…');
  const parts = guarded.match(/[^.!?]+[.!?]+["'”’)]*\s*|[^.!?]+$/g) ?? [guarded];
  const out = [];
  for (const part of parts) {
    const s = part.replace(/\u0001/g, '.').trim();
    if (!s) continue;
    // A fragment starting lowercase belongs to the previous sentence.
    if (out.length && /^[a-z]/.test(s) && /[,;:…]["'”’)]*$/.test(out[out.length - 1])) {
      out[out.length - 1] += ` ${s}`;
    } else {
      out.push(s);
    }
  }
  return out;
}

/**
 * Parse a lesson page into [{speaker, en}] sentences.
 * The conversation transcript follows the audio player's
 * "Pop-out player" button and ends at the quiz heading. Stage
 * directions "(Later)" and footnote lines starting "*" are
 * dropped. The Lesson 12 "Anna's Family Tree" section IS in the
 * audio (final ~64s narration, verified by transcription), so
 * its lines are kept with speaker Anna. "(To server) …" style
 * prefixes keep the
 * previous speaker, as do continuation lines with no speaker.
 */
function parseTranscript(html) {
  const start = html.lastIndexOf('Pop-out player');
  if (start < 0) throw new Error('transcript anchor not found');
  let chunk = html.slice(start);
  const end = chunk.search(/Listening Quiz|<h2|Learn the alphabet/);
  if (end > 0) chunk = chunk.slice(0, end);
  const lines = chunk
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n')
    .split('\n')
    .map(cleanText)
    .filter((l) => l && l !== 'Pop-out player' && !l.startsWith('*'));
  const sentences = [];
  let speaker = '';
  for (const line of lines) {
    if (/^Anna's Family Tree$/.test(line)) { speaker = 'Anna'; continue; }
    if (/^\([^)]*\)$/.test(line)) continue; // stage direction
    let text = line;
    const m = line.match(/^([A-Z][A-Za-z'’ .&-]{0,30}):\s*(.*)$/);
    if (m) {
      speaker = m[1].trim().replace(/^Marsh and Anna$/, 'Marsha and Anna');
      text = m[2];
    } else {
      text = text.replace(/^\([^)]*\)\s*/, ''); // "(To server) Thank you."
    }
    text = text.replace(/^\([^)]*\)\s*/, ''); // inline stage direction
    if (!text) continue;
    for (const en of splitSentences(text)) {
      sentences.push({ speaker, en, zh: '', start: null, end: null });
    }
  }
  return sentences;
}

function parseLesson(html, pageUrl, lessonNo) {
  const title = cleanText(html.match(/<title>(.*?)<\/title>/s)?.[1] ?? '');
  const descRaw =
    html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/)?.[1] ??
    html.match(/property="og:description"[^>]+content="([^"]*)"/)?.[1] ?? '';
  const mp3s = [...new Set(html.match(/https:\/\/voa-audio\.voanews\.eu\/[^" ]+?\.mp3/g) ?? [])];
  const audioUrl = mp3s.find((u) => !u.endsWith('_hq.mp3')) ?? mp3s[0];
  if (!audioUrl) throw new Error(`no mp3 on ${pageUrl}`);
  const mediaDate = audioUrl.match(/\/vle\/(\d{4})\/(\d{2})\/(\d{2})\//);
  const published = html.match(/datePublished":"(\d{4}-\d{2}-\d{2})/)?.[1];
  const date = mediaDate ? `${mediaDate[1]}-${mediaDate[2]}-${mediaDate[3]}` : (published ?? '');
  return {
    id: `voa-l1-${String(lessonNo).padStart(2, '0')}`,
    pid: pageUrl.match(/\/(\d+)\.html/)?.[1] ?? '',
    title,
    date,
    description: cleanText(descRaw),
    category: CATEGORY_ZH[lessonNo] ?? '日常生活',
    audioUrl,
    pageUrl,
    sentences: parseTranscript(html),
  };
}

async function main() {
  await mkdir(EP_DIR, { recursive: true });
  const catalogPath = join(OUT_DIR, 'episodes.json');
  const oldCatalog = (await exists(catalogPath))
    ? JSON.parse(await readFile(catalogPath, 'utf8'))
    : { episodes: [] };
  const oldById = new Map(oldCatalog.episodes.map((e) => [e.id, e]));

  const courseHtml = await fetchText(COURSE_URL);
  const lessonUrls = [];
  for (const m of courseHtml.matchAll(/href="(\/a\/[^"]+\.html)"/g)) {
    const url = `https://learningenglish.voanews.com${m[1]}`;
    if (!lessonUrls.includes(url)) lessonUrls.push(url);
    if (lessonUrls.length >= 52) break; // first 52 links are Lessons 1-52 in order
  }
  if (lessonUrls.length < limit) throw new Error(`course page lists only ${lessonUrls.length} lessons`);

  const episodes = [];
  for (let i = 0; i < limit; i += 1) {
    const lessonNo = i + 1;
    const pageUrl = lessonUrls[i];
    const lesson = parseLesson(await fetchText(pageUrl), pageUrl, lessonNo);
    const old = oldById.get(lesson.id);
    const epPath = join(EP_DIR, `${lesson.id}.json`);
    const oldEp = (await exists(epPath)) ? JSON.parse(await readFile(epPath, 'utf8')) : null;

    // Preserve translation/alignment work, matched by exact English.
    if (oldEp?.sentences?.length) {
      const byEn = new Map();
      for (const s of oldEp.sentences) {
        if (!byEn.has(s.en)) byEn.set(s.en, []);
        byEn.get(s.en).push(s);
      }
      for (const s of lesson.sentences) {
        const prev = byEn.get(s.en)?.shift();
        if (prev) { s.zh = prev.zh ?? ''; s.start = prev.start ?? null; s.end = prev.end ?? null; }
      }
    }
    const ready = old?.status === 'ready' || oldEp?.status === 'ready';
    const duration = oldEp?.duration ?? old?.duration ?? null;
    const mirrorUrl = old?.mirrorUrl ?? oldEp?.mirrorUrl;

    const episode = {
      id: lesson.id, pid: lesson.pid, title: lesson.title, date: lesson.date,
      status: ready ? 'ready' : 'skeleton',
      audioUrl: lesson.audioUrl, pageUrl: lesson.pageUrl,
      vocab: oldEp?.vocab ?? [],
      sentences: lesson.sentences,
      duration,
      ...(mirrorUrl ? { mirrorUrl } : {}),
    };
    await writeFile(epPath, JSON.stringify(episode, null, 2) + '\n');

    episodes.push({
      id: lesson.id, pid: lesson.pid, title: lesson.title, date: lesson.date,
      duration: duration ? Math.round(duration) : null,
      description: lesson.description, category: lesson.category,
      audioUrl: lesson.audioUrl, pageUrl: lesson.pageUrl,
      status: episode.status,
      ...(mirrorUrl ? { mirrorUrl } : {}),
    });
    console.log(`${lesson.id} ${lesson.date} ${lesson.title} sentences=${lesson.sentences.length} status=${episode.status}`);
    await sleep(400);
  }

  // Keep any previously catalogued lessons beyond the current limit.
  for (const e of oldCatalog.episodes) {
    if (!episodes.some((x) => x.id === e.id)) episodes.push(e);
  }
  episodes.sort((a, b) => a.id.localeCompare(b.id));

  const catalog = {
    programme: "Let's Learn English",
    source: COURSE_URL,
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  };
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes -> ${catalogPath}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
