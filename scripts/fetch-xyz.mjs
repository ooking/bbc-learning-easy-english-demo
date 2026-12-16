// Merge Xiaoyuzhou (小宇宙) mirror audio URLs into catalogs.
// Xiaoyuzhou re-hosts episodes on media.xyzcdn.net (China CDN,
// direct-linkable). Podcast web pages only expose the latest 15
// episodes, so mappings accumulate over time: run weekly and
// previously mapped episodes are preserved.
//
// Shows:
// - RealEasyEnglish -> Learning Easy English, matched by the
//   (YYMMDD) code in episode titles.
// - Learning English Conversations -> The English We Speak, matched
//   by normalized title + duration. Only episodes without a
//   ListenLeap mirror are mapped: existing TEWS timestamps were
//   aligned to the mirror version (which carries promo/ads), so
//   swapping those to the clean Xiaoyuzhou/BBC version would shift
//   every subtitle. New episodes aligned to the clean BBC audio
//   (no mirror yet) are safe to map.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

async function pageEpisodes(podcastUrl) {
  const html = await (await fetch(podcastUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  })).text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s);
  if (!m) { console.error(`xyz: __NEXT_DATA__ not found at ${podcastUrl}`); return []; }
  return JSON.parse(m[1]).props.pageProps.podcast.episodes ?? [];
}

const normTitle = (t) => t
  .replace(/^The English We Speak:\s*/i, '')
  .replace(/[’‘]/g, "'")
  .trim().toLowerCase();

// --- Learning Easy English ---
{
  const eps = await pageEpisodes('https://www.xiaoyuzhoufm.com/podcast/698849233d3f4318c5193955');
  const catPath = join(ROOT, 'public/data/episodes.json');
  const catalog = JSON.parse(await readFile(catPath, 'utf8'));
  const byId = new Map(catalog.episodes.map((e) => [e.id, e]));
  let mapped = 0;
  for (const e of eps) {
    const code = e.title.match(/\((\d{6})\)/)?.[1];
    const url = e.media?.source?.url;
    if (code && url && byId.has(code)) { byId.get(code).xyzUrl = url; mapped++; }
  }
  await writeFile(catPath, JSON.stringify(catalog, null, 1) + '\n');
  const total = catalog.episodes.filter((e) => e.xyzUrl).length;
  console.log(`xyz easy-english: ${mapped} from page, ${total}/${catalog.episodes.length} mapped total`);
}

// --- The English We Speak (via Learning English Conversations) ---
{
  const eps = await pageEpisodes('https://www.xiaoyuzhoufm.com/podcast/5e650e6d418a84a0461c403b');
  const catPath = join(ROOT, 'public/data/the-english-we-speak/episodes.json');
  const catalog = JSON.parse(await readFile(catPath, 'utf8'));
  let mapped = 0;
  for (const e of eps) {
    const url = e.media?.source?.url;
    if (!url) continue;
    const hit = catalog.episodes.find((c) =>
      !c.mirrorUrl && !c.xyzUrl &&
      normTitle(c.title) === normTitle(e.title) &&
      Math.abs((c.duration ?? 0) - (e.duration ?? 0)) <= 3);
    if (hit) { hit.xyzUrl = url; mapped++; }
  }
  await writeFile(catPath, JSON.stringify(catalog, null, 2) + '\n');
  const total = catalog.episodes.filter((e) => e.xyzUrl).length;
  console.log(`xyz tews: ${mapped} newly mapped, ${total}/${catalog.episodes.length} xyz total`);
}
