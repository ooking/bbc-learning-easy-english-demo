// Merge Xiaoyuzhou (小宇宙) mirror audio URLs into the catalog.
// The RealEasyEnglish podcast on Xiaoyuzhou re-hosts episodes on
// media.xyzcdn.net (China CDN, direct-linkable). Its web page only
// exposes the latest 15 episodes, so mappings accumulate over time:
// run weekly and previously mapped episodes are preserved.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PODCAST = 'https://www.xiaoyuzhoufm.com/podcast/698849233d3f4318c5193955';

const html = await (await fetch(PODCAST, {
  headers: { 'User-Agent': 'Mozilla/5.0' },
})).text();
const m = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s);
if (!m) { console.error('xyz: __NEXT_DATA__ not found'); process.exit(0); }
const eps = JSON.parse(m[1]).props.pageProps.podcast.episodes ?? [];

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
console.log(`xyz: ${mapped} from page, ${total}/${catalog.episodes.length} mapped total`);
