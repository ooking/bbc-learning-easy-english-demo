#!/usr/bin/env node
/**
 * Periodically crawl The English We Speak (BBC, B1).
 *
 * The series now lives inside the "Learning English Conversations"
 * podcast (BBC programmes p02pc9zn), whose RSS mixes in other
 * sub-series. Only items whose description links to a
 * the-english-we-speak learning page are taken:
 *   https://www.bbc.co.uk/learningenglish/english/features/the-english-we-speak_2026/ep-YYMMDD
 * Those pages carry the official transcript and a stable
 * downloads.bbc.co.uk MP3. Three audio edits exist: that downloads
 * MP3 is trimmed (programme only), the ListenLeap mirror copies
 * the podcast version (a ~19-24s BBC promo before the programme,
 * and 11 of the first 19 mirrors have extra inserted ads - file
 * durations 174-267s vs 124-206s in the RSS), and the RSS
 * enclosure is dynamically stitched by Triton (its delivered
 * length does not match the RSS duration), so it is not used as
 * audioUrl. audioUrl is the downloads MP3, kept as a fallback.
 * Sentence timestamps are aligned to the MIRROR edit, not to
 * audioUrl: the BBC domain is unreachable from mainland China, so
 * the frontend plays mirrorUrl by default whenever one is matched
 * and the highlighting must match that edit. Expect the first
 * sentence to start ~19-24s in (after the promo), much later
 * when pre-roll ads are inserted, and a trailing ad after the
 * last sentence in those episodes; the promo/ads have no
 * transcript sentences. An episode with no mirror yet is the
 * exception: its timestamps align to audioUrl, and it must be
 * re-aligned against the mirror once one is matched. MP3s are
 * NEVER downloaded into this repo; the site streams the
 * ListenLeap mirror (static.listenleap.com, China-reachable) at
 * play time, falling back to the BBC link when unmatched.
 *
 * Mirror matching: ListenLeap "Learning English Conversations"
 * (showId below) records carry audioUrl (mirror) and downloadUrl
 * (original BBC mediaselector link embedding the episode vpid), so
 * matching is exact by vpid. Requests are serial with a delay.
 *
 * Usage:
 *   node scripts/fetch-the-english-we-speak.mjs            # latest 20
 *   node scripts/fetch-the-english-we-speak.mjs --limit=30
 *   node scripts/fetch-the-english-we-speak.mjs --no-mirror
 *
 * Existing catalog entries are always kept (union with the latest N),
 * their ready/skeleton status, category and mirrorUrl are preserved,
 * and existing per-episode JSON files are never overwritten. New
 * episodes land as skeletons: sentences split by speaker, empty `zh`,
 * null timestamps, empty vocab. Fill those with translation + vocab
 * and Whisper alignment (faster-whisper tiny.en, beam=1), then mark
 * "ready". Before marking ready, align the sentences against the
 * mirrorUrl audio (download it to a temp file only), NOT against
 * audioUrl - see the header for why; scripts/align-batch.py shows
 * the matching method but fetches audioUrl and skips episodes that
 * already have timestamps, so adapt it rather than running it
 * as-is. Promo/ad speech matches no transcript sentence and simply
 * leaves gaps; keep timestamps monotonic with end > start, and set
 * both the per-episode and catalog `duration` to the mirror file's
 * actual duration (this script writes the RSS duration, so sync it
 * after alignment). If no mirror is matched yet, align against
 * audioUrl for now and re-align against the mirror before relying
 * on the highlighting once one appears.
 */
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RSS_URL = 'https://podcasts.files.bbci.co.uk/p02pc9zn.rss';
const OUT_DIR = join(ROOT, 'public/data/the-english-we-speak');
const EP_DIR = join(OUT_DIR, 'episodes');
const SHOW_ID = '33450hhCQdEEqRpd4w1TBe'; // Learning English Conversations on ListenLeap
const MIRROR_API = 'https://app.listenleap.com/front-api/podcast/getShowEpisodes';
const UA = 'Mozilla/5.0 (compatible; listening-atlas/0.1; personal study site)';
const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 20);
const withMirror = !process.argv.includes('--no-mirror');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Curated sub-categories for known episodes; new ones default to
// 地道表达 and keep whatever category the catalog already has.
const CATEGORY_BY_CODE = {
  '261214': '评价赞赏', '261207': '愿望渴望', '261130': '安慰鼓励',
  '261123': '日常习惯', '261116': '期待惊喜', '261109': '说服认同',
  '261102': '态度立场', '261026': '对比转折', '261019': '独立自主',
  '261012': '情绪耐心', '261005': '推脱放弃', '260928': '情绪状态',
  '260921': '网络俚语', '260914': '观点表达', '260907': '试探玩笑',
  '260831': '评价判断', '260824': '网络俚语', '260817': '简洁表达',
  '260810': '闲聊讲述', '260803': '性格社交',
};

const decode = (s = '') =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;|&#0?39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/&pound;/g, '£').replace(/&eacute;/g, 'é')
    .replace(/&rsquo;/g, '’').replace(/&lsquo;/g, '‘')
    .replace(/&rdquo;/g, '”').replace(/&ldquo;/g, '“')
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

/** Split a speaker turn into sentences, keeping ellipses/abbreviations intact. */
function splitSentences(text) {
  const guarded = text
    .replace(/\s+/g, ' ')
    .replace(/\b(Mr|Mrs|Ms|Dr|St|e\.g|i\.e|etc)\./g, '$1\u0001')
    .replace(/(\w)\.(\w)/g, '$1\u0001$2'); // bbclearningenglish.com
  const parts = guarded.match(/[^.!?…]+(?:\.\.\.|[.!?…])["'”’)\]]*\s*|[^.!?…]+$/g) ?? [guarded];
  const merged = [];
  for (const part of parts) {
    const s = part.replace(/\u0001/g, '.').trim();
    if (!s) continue;
    const prev = merged[merged.length - 1];
    // "..." continuations and lowercase fragments belong to the previous sentence.
    if (prev && (prev.endsWith('...') || prev.endsWith('…') || /^[a-z]/.test(s))) {
      merged[merged.length - 1] = `${prev} ${s}`;
    } else {
      merged.push(s);
    }
  }
  return merged;
}

/** Parse a BBC learning page: transcript turns + stable mp3 link. */
function parseLearningPage(html) {
  const mp3 = html.match(/href="(https:\/\/downloads\.bbc\.co\.uk\/[^"]+_download\.mp3)"/)?.[1]
    ?? html.match(/href="(https:\/\/downloads\.bbc\.co\.uk\/[^"]+\.mp3)"/)?.[1] ?? null;
  const block = html.match(/>Transcript<\/strong>(?:&nbsp;)?<\/p>([\s\S]*?)<p><strong[^>]*>Next<\/strong>/)?.[1] ?? '';
  const sentences = [];
  let speaker = null;
  for (const para of block.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
    let body = para[1].trim();
    const head = body.match(/^<strong>([A-Z][a-z]+|Examples)(?:<br\s*\/?>)?<\/strong>(?:<br\s*\/?>)?\s*/);
    if (head) {
      speaker = head[1];
      body = body.slice(head[0].length);
    }
    // A stray trailing speaker tag sometimes closes a turn ("...devices.<strong>Feifei</strong>").
    body = body.replace(/<strong>[A-Z][a-z]+<\/strong>\s*$/, '');
    const text = stripTags(body.replace(/<br\s*\/?>/g, ' '));
    if (!text || !speaker) continue; // promo image paragraphs strip to empty
    for (const en of splitSentences(text)) {
      sentences.push({ speaker, en, zh: '', start: null, end: null });
    }
  }
  return { mp3, sentences };
}

/** ListenLeap mirror records, newest first; stop once older than needed. */
async function fetchMirrorByVpid(oldestDate) {
  const byVpid = new Map();
  for (let page = 1; ; page += 1) {
    const url = `${MIRROR_API}?showId=${SHOW_ID}&pageCurrent=${page}&pageSize=50`;
    const res = await fetch(url, { headers: { 'user-agent': UA } });
    if (!res.ok) throw new Error(`ListenLeap API ${res.status} page ${page}`);
    const json = await res.json();
    const list = json?.data?.itemList;
    if (!list) throw new Error(`ListenLeap API unexpected shape page ${page}`);
    for (const r of list.records) {
      const vpid = (r.downloadUrl ?? '').match(/vpid\/([a-z0-9]+)/)?.[1];
      if (vpid && r.audioUrl) byVpid.set(vpid, r);
    }
    const last = list.records[list.records.length - 1];
    if (!list.records.length || byVpid.size >= list.total
      || (last?.publishTime && last.publishTime.slice(0, 10) < oldestDate)) break;
    await sleep(800);
  }
  return byVpid;
}

async function main() {
  const rss = await fetchText(RSS_URL);
  const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  const fresh = [];
  for (const item of items) {
    const descriptionHtml = pick(item, 'description');
    const pageUrl = descriptionHtml
      .match(/https:\/\/www\.bbc\.co\.uk\/learningenglish\/+english\/+features\/the-english-we-speak[^"\s<]*/)?.[0]
      ?.replace(/learningenglish\/+english\/+features/, 'learningenglish/english/features') ?? null;
    if (!pageUrl) continue; // other sub-series in the combined feed
    const code = pageUrl.match(/ep-(\d{6})/)?.[1];
    if (!code) continue;
    const link = pick(item, 'link').replace('http://', 'https://');
    const enclosure = item.match(/<enclosure[^>]*url="([^"]+)"/)?.[1] ?? '';
    fresh.push({
      id: `tews-${code}`,
      code,
      pid: link.match(/programmes\/([a-z0-9]+)/)?.[1] ?? null,
      title: stripTags(pick(item, 'title')).replace(/^The English We Speak:\s*/i, ''),
      date: new Date(pick(item, 'pubDate')).toISOString().slice(0, 10),
      duration: Number(pick(item, 'itunes:duration')) || null,
      description: stripTags(descriptionHtml.split(/<\/p>/)[0]),
      audioUrl: decode(enclosure).replace('http://', 'https://').replace('/proto/http/', '/proto/https/'),
      vpid: enclosure.match(/vpid\/([a-z0-9]+)/)?.[1] ?? null,
      pageUrl,
      status: 'catalog',
    });
    if (fresh.length >= limit) break;
  }
  console.log(`RSS: ${items.length} combined items, ${fresh.length} The English We Speak (limit ${limit})`);

  // Union with the existing catalog; preserve status/category/mirrorUrl.
  let prev = [];
  try {
    prev = JSON.parse(await readFile(join(OUT_DIR, 'episodes.json'), 'utf8')).episodes ?? [];
  } catch { /* first run */ }
  const prevById = new Map(prev.map((e) => [e.id, e]));
  const byId = new Map();
  for (const ep of prev) byId.set(ep.id, { ...ep });
  for (const ep of fresh) {
    const old = prevById.get(ep.id);
    byId.set(ep.id, {
      id: ep.id, pid: ep.pid, title: ep.title, date: ep.date,
      duration: ep.duration, description: ep.description,
      category: old?.category ?? CATEGORY_BY_CODE[ep.code] ?? '地道表达',
      audioUrl: old?.audioUrl?.includes('downloads.bbc.co.uk') ? old.audioUrl : ep.audioUrl,
      pageUrl: ep.pageUrl,
      status: old?.status ?? 'catalog',
      ...(old?.mirrorUrl ? { mirrorUrl: old.mirrorUrl } : {}),
      _vpid: ep.vpid,
    });
  }
  const episodes = [...byId.values()].sort((a, b) => b.date.localeCompare(a.date));

  // Per-episode skeletons for new episodes; existing files never overwritten.
  await mkdir(EP_DIR, { recursive: true });
  let made = 0;
  for (const ep of episodes) {
    const file = join(EP_DIR, `${ep.id}.json`);
    if (await exists(file)) {
      try {
        const local = JSON.parse(await readFile(file, 'utf8'));
        ep.status = local.status ?? ep.status;
        if (local.mirrorUrl && !ep.mirrorUrl) ep.mirrorUrl = local.mirrorUrl;
      } catch { /* keep catalog values */ }
      continue;
    }
    try {
      const html = await fetchText(ep.pageUrl);
      const parsed = parseLearningPage(html);
      if (!parsed.sentences.length) { console.warn(`no transcript: ${ep.id} ${ep.title}`); continue; }
      const words = parsed.sentences.reduce((n, s) => n + s.en.split(/\s+/).length, 0);
      if (ep.duration && words / (ep.duration / 60) < 90) {
        console.warn(`possibly truncated transcript: ${ep.id} ${words} words / ${ep.duration}s`);
      }
      if (parsed.mp3) ep.audioUrl = parsed.mp3;
      ep.status = 'skeleton';
      await writeFile(file, JSON.stringify({
        id: ep.id, pid: ep.pid, title: ep.title, date: ep.date,
        status: 'skeleton', audioUrl: ep.audioUrl, pageUrl: ep.pageUrl,
        vocab: [], sentences: parsed.sentences,
      }, null, 2) + '\n');
      made++;
      console.log(`skeleton: ${ep.id} ${ep.title} (${parsed.sentences.length} sentences)`);
    } catch (err) {
      console.warn(`skip ${ep.id}: ${err.message}`);
    }
    await sleep(300); // be polite to BBC
  }
  console.log(`transcripts: ${made} new skeletons`);

  // ListenLeap mirror, exact by BBC vpid; failures keep preserved mirrorUrls.
  if (withMirror) {
    try {
      const oldest = episodes[episodes.length - 1]?.date ?? '1970-01-01';
      const byVpid = await fetchMirrorByVpid(oldest);
      let matched = 0;
      for (const ep of episodes) {
        const rec = ep._vpid ? byVpid.get(ep._vpid) : null;
        if (rec?.audioUrl) {
          ep.mirrorUrl = rec.audioUrl;
          matched++;
          const file = join(EP_DIR, `${ep.id}.json`);
          if (await exists(file)) {
            const data = JSON.parse(await readFile(file, 'utf8'));
            if (data.mirrorUrl !== rec.audioUrl) {
              data.mirrorUrl = rec.audioUrl;
              await writeFile(file, JSON.stringify(data, null, 2) + '\n');
            }
          }
        }
      }
      console.log(`mirror: matched ${matched}/${episodes.length}`);
    } catch (err) {
      console.warn(`mirror skipped: ${err.message}`);
    }
  }
  for (const ep of episodes) delete ep._vpid;

  const catalog = {
    programme: 'The English We Speak',
    source: 'https://www.bbc.co.uk/programmes/p02pc9zn',
    rss: RSS_URL,
    cover: 'https://ichef.bbci.co.uk/images/ic/672x672/p0hxql2c.jpg',
    updatedAt: new Date().toISOString(),
    count: episodes.length,
    episodes,
  };
  await writeFile(join(OUT_DIR, 'episodes.json'), JSON.stringify(catalog, null, 2) + '\n');
  console.log(`catalog: ${episodes.length} episodes (${episodes.filter((e) => e.status === 'ready').length} ready, ${episodes.filter((e) => e.mirrorUrl).length} mirrored)`);
}

main().catch((err) => { console.error(err); process.exit(1); });
