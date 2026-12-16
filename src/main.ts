import './style.css';
import '@fontsource-variable/fraunces';

interface Course {
  id: string; title: string; provider: string; level: string; topic: string;
  description: string; status: 'live' | 'planned'; hue: string;
  catalogUrl?: string; episodesDir?: string; cover?: string;
}
interface EpisodeMeta {
  id: string; pid: string; title: string; date: string;
  duration: number | null; description: string;
  audioUrl: string; vpid?: string | null; xyzUrl?: string; mirrorUrl?: string;
  bbcUrl?: string; learnUrl?: string | null;
  pageUrl?: string; category?: string;
  status: 'catalog' | 'skeleton' | 'ready';
}
interface Sentence {
  speaker: string; en: string; zh: string;
  start: number | null; end: number | null;
}
interface Vocab { term: string; definition: string; zh?: string }
interface EpisodeData {
  id: string; title: string; status: string; audioUrl: string; mirrorUrl?: string;
  duration?: number; vocab: Vocab[]; sentences: Sentence[];
  worksheet?: string | null; transcriptPdf?: string | null;
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) =>
  document.querySelector(sel) as T;

const audio = $<HTMLAudioElement>('#audio');

// ---------- persistent progress ----------
interface Progress {
  xp: number;
  completed: Record<string, number[]>;
  totals?: Record<string, number>;
  wordbook: string[];
  lastEpisode?: string;
  lastCourse?: string;
  days?: Record<string, number>;
}
const progress: Progress = JSON.parse(
  localStorage.getItem('bbc-easy-progress') ?? '{"xp":0,"completed":{},"wordbook":[]}',
);
const saveProgress = () => localStorage.setItem('bbc-easy-progress', JSON.stringify(progress));

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
function dayStreak(): number {
  const days = progress.days ?? {};
  let n = 0;
  const d = new Date();
  if (!days[dayKey(d)]) d.setDate(d.getDate() - 1); // today not yet studied: count from yesterday
  while (days[dayKey(d)]) { n += 1; d.setDate(d.getDate() - 1); }
  return n;
}
const litEpisodes = (eps?: EpisodeMeta[]) =>
  eps
    ? eps.filter((e) => (progress.completed[e.id]?.length ?? 0) > 0).length
    : Object.values(progress.completed).filter((a) => a.length > 0).length;

function renderHud() {
  const level = Math.floor(Math.sqrt(progress.xp / 60)) + 1;
  const floor = (level - 1) ** 2 * 60;
  const ceil = level ** 2 * 60;
  $('#hud-level').textContent = `Lv.${level}`;
  $('#hud-xp').textContent = `${progress.xp} XP`;
  $('#xp-fill').style.width = `${Math.min(100, ((progress.xp - floor) / (ceil - floor)) * 100)}%`;
  $('#hud-streak').textContent = String(dayStreak());
  $('#stat-days').textContent = String(dayStreak());
  $('#stat-lit-eps').textContent = String(litEpisodes());
}

const icon = (name: string, cls = 'icon icon-sm') =>
  `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const setPlayIcon = (playing: boolean) => {
  $('#btn-play').innerHTML = icon(playing ? 'pause' : 'play', 'icon icon-xl');
  $('#np-play').innerHTML = icon(playing ? 'pause' : 'play', 'icon icon-sm');
};

let toastTimer = 0;
function toast(msg: string, iconName?: string) {
  const el = $('#toast');
  el.innerHTML = `${iconName ? icon(iconName) : ''}<span>${escapeHtml(msg)}</span>`;
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { el.hidden = true; }, 2600);
}

// ---------- state ----------
let courses: Course[] = [];
let currentCourse: Course | null = null;
/** Catalogs of every live course, keyed by course id. */
let catalogs = new Map<string, EpisodeMeta[]>();
/** Catalog of the course being browsed (course page / random / filters). */
let catalog: EpisodeMeta[] = [];
/** Course the loaded episode belongs to (may differ while browsing). */
let episodeCourse: Course | null = null;
const courseOfEpisode = (ep: EpisodeMeta): Course | null =>
  courses.find((c) => catalogs.get(c.id)?.some((e) => e.id === ep.id)) ?? null;
const findEpisode = (id?: string): { ep: EpisodeMeta; course: Course } | null => {
  if (!id) return null;
  for (const c of courses) {
    const ep = catalogs.get(c.id)?.find((e) => e.id === id);
    if (ep) return { ep, course: c };
  }
  return null;
};
let current: EpisodeMeta | null = null;
let data: EpisodeData | null = null;
let sentences: Sentence[] = [];
let activeIndex = -1;
let loopOn = false;
let loopsLeft = Infinity;
let pauseTimer = 0;
let loopIndex = -1;
let lastT = 0;
// Player stage has two modes: single-sentence stage XOR transcript list.
// Vocab is an independent drawer shown below whichever mode is active.
let stageMode: 'single' | 'transcript' = 'single';
let vocabOpen = false;
type View = 'home' | 'course' | 'player' | 'wordbook';
let currentView: View = 'home';

const fmt = (s: number) => {
  if (!Number.isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Wrap each English word in a clickable span for dictionary lookup. */
function wordSpans(text: string): string {
  return text.split(/(\s+)/).map((part) => {
    const m = part.match(/^([^A-Za-z']*)([A-Za-z][A-Za-z'-]*)([^A-Za-z']*)$/);
    if (!m) return escapeHtml(part);
    return `${escapeHtml(m[1])}<span class="word" data-word="${m[2].toLowerCase()}">${escapeHtml(m[2])}</span>${escapeHtml(m[3])}`;
  }).join('');
}

// ---------- course library (home) ----------
const LEVEL_RANK: Record<string, number> = {
  'A1': 1, 'A1–A2': 1.5, 'A2': 2, 'A2–B1': 3, 'B1': 4, 'B1–B2': 5, 'B2': 6, 'B2–C1': 7, 'C1': 8,
};
const liveCourse = () => courses.find((c) => c.status === 'live') ?? null;
const liveCourses = () => courses.filter((c) => c.status === 'live' && c.catalogUrl);

function renderCourses() {
  const sorted = [...courses].sort((a, b) =>
    (LEVEL_RANK[a.level] ?? 9) - (LEVEL_RANK[b.level] ?? 9));
  $('#course-grid').innerHTML = sorted.map((c) => {
    const live = c.status === 'live';
    const eps = catalogs.get(c.id) ?? [];
    const meta = live
      ? `<span class="tag">${eps.length} 集</span><span class="tag">已学 ${litEpisodes(eps)}</span>`
      : '<span class="tag tag-planned">规划中</span>';
    return `
    <button type="button" class="course-card ${live ? '' : 'planned'}" data-course="${c.id}">
      <span class="course-cover" style="--hue:${c.hue}">
        ${c.cover ? `<img class="course-cover-img" src="${c.cover}" alt="${escapeHtml(c.title)} 封面" loading="lazy" onerror="this.remove()">` : ''}
        <span class="level-badge">${c.level}</span>
        ${c.cover ? '' : `<span class="course-cover-title">${escapeHtml(c.title)}</span>`}
      </span>
      <span class="course-text">
        <b>${escapeHtml(c.title)}</b>
        <small>${escapeHtml(c.provider)} · ${escapeHtml(c.topic)}</small>
        <small class="course-desc">${escapeHtml(c.description)}</small>
        <span class="course-tags">${meta}</span>
      </span>
    </button>`;
  }).join('');
  $('#course-grid').querySelectorAll<HTMLButtonElement>('.course-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      const c = courses.find((x) => x.id === btn.dataset.course);
      if (!c) return;
      if (c.status !== 'live') { toast(`《${c.title}》规划中，敬请期待`); return; }
      openCourse(c);
    });
  });
}

function renderContinue() {
  const found = current
    ? { ep: current, course: episodeCourse }
    : findEpisode(progress.lastEpisode) ??
      (catalog[0] ? { ep: catalog[0], course: currentCourse } : null);
  const ep = found?.ep;
  if (!ep) return;
  const total = progress.totals?.[ep.id] ?? sentences.length ?? 0;
  const done = progress.completed[ep.id]?.length ?? 0;
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  $('#continue-course').textContent =
    `继续学习 · ${found?.course?.title ?? currentCourse?.title ?? liveCourse()?.title ?? ''}`;
  $('#continue-title').textContent = ep.title;
  $('#continue-fill').style.width = `${pct}%`;
  const remain = ep.duration ? Math.max(0, Math.round(ep.duration * (1 - pct / 100) / 60)) : 0;
  $('#continue-pct').textContent = total ? `${pct}%${remain ? ` · 还剩约 ${remain} 分钟` : ''}` : '';
}
$('#continue-card').addEventListener('click', async () => {
  if (!current) {
    const found = findEpisode(progress.lastEpisode);
    if (!found) return;
    await loadEpisode(found.ep, found.course);
  }
  showView('player');
  if (sentences.length && audio.paused && audio.currentTime === 0) {
    seekToSentence(activeIndex < 0 ? 0 : activeIndex);
  }
  play();
});

function renderWeek() {
  const days = progress.days ?? {};
  const items = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (6 - i));
    return { label: '日一二三四五六'[d.getDay()], v: days[dayKey(d)] ?? 0, today: i === 6 };
  });
  const max = Math.max(10, ...items.map((x) => x.v));
  $('#week-bars').innerHTML = items.map((x) => `
    <li class="${x.v ? 'has' : ''} ${x.today ? 'today' : ''}" title="${x.v} 句">
      <span class="bar" style="--h:${x.v / max}"></span>
      <span class="dow">${x.label}</span>
    </li>`).join('');
  const total = items.reduce((n, x) => n + x.v, 0);
  $('#week-summary').textContent = total ? `本周点亮 ${total} 句 · 目标 20 句/天` : '本周 · 目标 20 句/天';
}

// ---------- course page / episode list ----------
let episodeFilter: 'all' | 'ready' | 'lit' = 'all';
let sceneFilter = 'all';
let dateFilter = 'all';
let sortMode: 'new' | 'old' | 'short' | 'long' = 'new';

const SCENES: Record<string, string[]> = {
  '饮食': ['tea', 'desserts', 'coffee', 'spicy food', 'fruit', 'chocolate', 'drinks', 'dinner', 'breakfast', 'snacks', 'lunch', 'tastes', 'food shopping', 'restaurants', 'cooking', 'Food'],
  '出行地方': ['the countryside', 'British landmarks', 'airports', 'cities', 'the beach', 'driving', 'public transport', 'days out', 'visiting places', 'home towns', 'Travel', 'Holidays'],
  '工作学习': ['job interviews', 'hard jobs', 'DIY', 'work', 'dream jobs', 'meetings', 'the office', 'teachers', 'speaking languages', 'technology', 'family jobs', 'school', 'Jobs'],
  '家与日常': ['organising', 'housework', 'moving house', 'mess', 'housemates', 'your house', 'waste', 'Routines', 'mornings', 'evenings', 'weekends', 'weekend plans', 'naps', 'sleep', 'phone habits', 'Social media', 'The news', 'commmunication', 'Introducing Easy English'],
  '家庭朋友': ['weddings', 'your family tree', 'old friends', 'names', 'having kids', 'birthdays', 'siblings', 'socialising', 'childhood', 'gifts', 'relationships', 'Friends', 'Family'],
  '情绪性格': ['embarrassing moments', 'complaining', 'being grumpy', 'hates', 'laughing', 'secrets', 'confidence', 'worries', 'happiness', 'fears', 'yourself', 'greed', 'bad habits', 'mistakes', 'wishes'],
  '运动健康': ['your hair.', 'the dentist', 'memory', 'your brain', 'health', 'Exercise', 'playing sports', 'extreme sports', 'watching sports', 'relaxing'],
  '自然天气': ['the ocean', 'autumn', 'climate change', 'hot weather', 'sunshine', 'water', 'rain', 'animals', 'colours', 'winter', 'the seasons', 'nature', 'the environment', 'the weather', 'pets'],
  '娱乐文化': ['the cinema', 'books', 'Halloween', 'summer plans', 'games', 'traditions', 'TV shows', 'hobbies', 'music', 'films', "New Year's resolutions", 'your year', 'future plans', 'creativity'],
  '金钱购物': ['online shopping', 'shopping', 'saving money', 'money', 'fashion'],
};
const shortTitle = (t: string) =>
  t.replace(/^Real Easy English:\s*/, '').replace(/^Talking about\s*/i, '');
const sceneOf = (ep: EpisodeMeta): string => {
  if (ep.category) return ep.category;
  const t = shortTitle(ep.title);
  for (const [name, titles] of Object.entries(SCENES)) if (titles.includes(t)) return name;
  return '其他';
};
const HUES = ['#c4573a', '#a87a1c', '#5c7a54', '#4f7596'];
const hueOf = (id: string) =>
  HUES[[...id].reduce((n, c) => n + c.charCodeAt(0), 0) % HUES.length];
const litCount = (id: string) => progress.completed[id]?.length ?? 0;

function openCourse(c: Course) {
  currentCourse = c;
  catalog = catalogs.get(c.id) ?? [];
  sceneFilter = 'all';
  dateFilter = 'all';
  progress.lastCourse = c.id;
  saveProgress();
  $('#course-eyebrow').textContent = `${c.provider} · ${c.level} · ${c.topic}`;
  $('#course-title').textContent = c.title;
  $('#course-desc').textContent = c.description;
  renderCourseProgress();
  renderSceneChips();
  renderDateChips();
  renderEpisodeList();
  showView('course');
}
function renderCourseProgress() {
  const lit = litEpisodes(catalog);
  const total = catalog.length;
  const pct = total ? Math.round((lit / total) * 100) : 0;
  $('#course-fill').style.width = `${pct}%`;
  $('#course-progress-label').textContent =
    `已点亮 ${lit} / ${total} 集 · ${pct}%`;
}

function renderSceneChips() {
  const counts = new Map<string, number>();
  catalog.forEach((ep) => counts.set(sceneOf(ep), (counts.get(sceneOf(ep)) ?? 0) + 1));
  // BBC course keeps its curated scene order; other courses use their
  // own categories, most frequent first. One bucket = no filter row.
  const ordered = Object.keys(SCENES).filter((n) => counts.has(n));
  const rest = [...counts.keys()]
    .filter((n) => !ordered.includes(n))
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0));
  const names = counts.size > 1 ? ['all', ...ordered, ...rest] : [];
  $('#scene-chips').style.display = names.length ? '' : 'none';
  $('#scene-chips').innerHTML = names.map((n) =>
    `<button class="chip-btn scene-chip ${sceneFilter === n ? 'active' : ''}" data-scene="${n}" type="button">${n === 'all' ? '全部场景' : `${n} ${counts.get(n)}`}</button>`,
  ).join('');
  $('#scene-chips').querySelectorAll<HTMLButtonElement>('.scene-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      sceneFilter = btn.dataset.scene ?? 'all';
      renderSceneChips();
      renderEpisodeList();
    });
  });
}

function renderDateChips() {
  const years = [...new Set(catalog.map((e) => e.date.slice(0, 4)))].sort().reverse();
  const chips: [string, string][] = [
    ['all', '全部时间'], ['recent', '近 3 个月'],
    ...years.map((y): [string, string] => [y, y]),
  ];
  $('#date-chips').innerHTML = chips.map(([v, label]) =>
    `<button class="chip-btn date-chip ${dateFilter === v ? 'active' : ''}" data-date="${v}" type="button">${label}</button>`,
  ).join('');
  $('#date-chips').querySelectorAll<HTMLButtonElement>('.date-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      dateFilter = btn.dataset.date ?? 'all';
      renderDateChips();
      renderEpisodeList();
    });
  });
}

function renderEpisodeList() {
  const query = $<HTMLInputElement>('#episode-search').value.trim().toLowerCase();
  const list = $('#episode-list');
  const recentCutoff = new Date(Date.now() - 92 * 864e5).toISOString().slice(0, 10);
  const shown = catalog.filter((ep) =>
    (episodeFilter === 'all' ||
      (episodeFilter === 'ready' && ep.status === 'ready') ||
      (episodeFilter === 'lit' && litCount(ep.id) > 0)) &&
    (sceneFilter === 'all' || sceneOf(ep) === sceneFilter) &&
    (dateFilter === 'all' ||
      (dateFilter === 'recent' ? ep.date >= recentCutoff : ep.date.startsWith(dateFilter))) &&
    (!query || ep.title.toLowerCase().includes(query) || sceneOf(ep).includes(query)));
  shown.sort((a, b) =>
    sortMode === 'new' ? b.date.localeCompare(a.date) || a.id.localeCompare(b.id) :
    sortMode === 'old' ? a.date.localeCompare(b.date) || a.id.localeCompare(b.id) :
    sortMode === 'short' ? (a.duration ?? 9e9) - (b.duration ?? 9e9) :
    (b.duration ?? 0) - (a.duration ?? 0));
  $('#episode-count').textContent = `${shown.length} / ${catalog.length} 集`;
  list.innerHTML = shown.map((ep) => {
    const lit = litCount(ep.id);
    return `
    <button type="button" class="tile ${current?.id === ep.id ? 'current' : ''}" data-id="${ep.id}">
      <span class="plate" style="--hue:${hueOf(ep.id)}">
        <span class="tile-no">${ep.date.slice(2)}</span>
        ${lit ? `<span class="tile-dot ${lit >= 60 ? 'done' : ''}"></span>` : ''}
        <span class="plate-word">${escapeHtml(shortTitle(ep.title))}</span>
        <span class="plate-rule"></span>
      </span>
      <span class="tile-text">
        <span class="tile-word">${escapeHtml(shortTitle(ep.title))}</span>
        <span class="tile-meta">
          <span>${ep.date}</span>
          <span>${ep.duration ? fmt(ep.duration) : ''}</span>
          <span>${sceneOf(ep)}</span>
          ${lit ? `<span class="tile-lit">${icon('check', 'icon icon-xs')}${lit} 句</span>` : ''}
        </span>
      </span>
    </button>`;
  }).join('');
  list.querySelectorAll<HTMLButtonElement>('.tile').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ep = catalog.find((e) => e.id === btn.dataset.id);
      if (ep) { void loadEpisode(ep, currentCourse ?? undefined); showView('player'); }
    });
  });
}
$('#course-back').addEventListener('click', () => showView('home'));
$('#player-back').addEventListener('click', () => {
  if (episodeCourse) openCourse(episodeCourse);
  else if (currentCourse) openCourse(currentCourse);
  else showView('home');
});
$('#btn-random').addEventListener('click', async () => {
  const pool = catalog.filter((e) => e.status === 'ready' && e.id !== current?.id);
  if (!pool.length) return;
  const ep = pool[Math.floor(Math.random() * pool.length)];
  await loadEpisode(ep, currentCourse ?? undefined);
  showView('player');
  seekToSentence(0);
  play();
  toast(`随便听听 · ${ep.title}`, 'shuffle');
});

// ---------- audio source: China-reachable mirrors first, origin fallback ----------
// Priority chain: Xiaoyuzhou (xyzUrl) -> ListenLeap mirror (mirrorUrl)
// -> official audioUrl. On error, step down the chain one source at a
// time, preserving position and play state.
let sourceQueue: string[] = [];
function sourceChain(ep: EpisodeMeta): string[] {
  const urls = [ep.xyzUrl, ep.mirrorUrl ?? data?.mirrorUrl, data?.audioUrl ?? ep.audioUrl];
  return [...new Set(urls.filter((u): u is string => !!u))];
}
const sourceLabel = (url: string) =>
  url.includes('xyzcdn.net') ? '小宇宙源'
    : url.includes('static.listenleap.com') ? 'ListenLeap 镜像源'
    : '官方源';
audio.addEventListener('error', () => {
  if (!current) return;
  const failed = sourceQueue.shift();
  const next = sourceQueue[0];
  if (!failed || !next) {
    if (audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) {
      toast('音频加载失败，检查网络后重试');
    }
    return;
  }
  const t = audio.currentTime;
  const wasPlaying = !audio.paused;
  audio.src = next;
  audio.addEventListener('loadedmetadata', () => {
    audio.currentTime = t;
    if (wasPlaying) play();
  }, { once: true });
  toast(`${sourceLabel(failed)}加载失败，已回退${sourceLabel(next)}`);
});

async function loadEpisode(ep: EpisodeMeta, course?: Course) {
  current = ep;
  episodeCourse = course ?? courseOfEpisode(ep) ?? currentCourse;
  data = null;
  sentences = [];
  activeIndex = -1;
  loopOn = false;
  loopIndex = -1;
  lastT = 0;
  window.clearTimeout(pauseTimer);
  syncLoopButton();
  progress.lastEpisode = ep.id;
  if (episodeCourse) progress.lastCourse = episodeCourse.id;
  saveProgress();
  renderEpisodeList();
  renderContinue();

  $('#player-title').textContent = ep.title;
  $('#player-course').textContent = episodeCourse?.title ?? liveCourse()?.title ?? '全部课程';
  const pageUrl = ep.pageUrl ?? ep.bbcUrl ?? '';
  $<HTMLAnchorElement>('#ep-bbc-link').href = pageUrl;
  const learn = $<HTMLAnchorElement>('#ep-learn-link');
  const showLearn = !!ep.learnUrl && ep.learnUrl !== pageUrl;
  learn.style.display = showLearn ? '' : 'none';
  if (showLearn) learn.href = ep.learnUrl!;
  $('#vocab-row').innerHTML = '';
  renderNextEpisode();

  audio.pause();
  sourceQueue = sourceChain(ep);
  audio.src = sourceQueue[0];
  setPlayIcon(false);
  updateNowPlaying();

  if (ep.status !== 'catalog') {
    try {
      const dir = episodeCourse?.episodesDir ?? liveCourse()?.episodesDir ?? 'data/episodes';
      const res = await fetch(`${dir}/${ep.id}.json`);
      if (res.ok) {
        data = (await res.json()) as EpisodeData;
        sentences = data.sentences;
        progress.totals = progress.totals ?? {};
        progress.totals[ep.id] = sentences.length;
        saveProgress();
        if (!ep.xyzUrl && !ep.mirrorUrl) { sourceQueue = sourceChain(ep); audio.src = sourceQueue[0]; }
        renderVocab();
        renderContinue();
      }
    } catch { /* fall through to catalog view */ }
  }
  renderTranscript();
  if (sentences.length) setActive(0, false);
  else renderSentenceCard();
  updateProgressLabel();
}

/** Catalog is newest-first; the next episode to learn is the newer one. */
const nextEpisode = (): EpisodeMeta | null => {
  if (!current) return null;
  const eps = (episodeCourse && catalogs.get(episodeCourse.id)) || catalog;
  const i = eps.findIndex((e) => e.id === current!.id);
  return i > 0 ? eps[i - 1] : null;
};
function renderNextEpisode() {
  const next = nextEpisode();
  const btn = $<HTMLButtonElement>('#btn-next-episode');
  btn.innerHTML = next ? `下一集：${escapeHtml(shortTitle(next.title))}${icon('arrow-right')}` : '已是最新一集';
  btn.disabled = !next;
}
$('#btn-next-episode').addEventListener('click', async () => {
  const next = nextEpisode();
  if (!next) return;
  await loadEpisode(next, episodeCourse ?? undefined);
  seekToSentence(0);
  play();
});

function renderVocab() {
  const vocab = data?.vocab ?? [];
  $('#toggle-vocab').innerHTML = `${icon('bookmark')}${vocab.length ? `本集生词 · ${vocab.length}` : '本集生词'}`;
  $('#vocab-row').innerHTML = vocab.map((v) =>
    `<button type="button" class="vocab-chip" data-word="${escapeHtml(v.term.replace(/^a /, ''))}" title="${escapeHtml(v.definition)}"><b>${escapeHtml(v.term)}</b>${v.zh ? ` · ${escapeHtml(v.zh)}` : ''}</button>`,
  ).join('');
  $('#vocab-row').querySelectorAll<HTMLElement>('[data-word]').forEach((el) => {
    el.addEventListener('click', () => lookupWord(el.dataset.word ?? ''));
  });
}

function renderTranscript() {
  const box = $('#transcript');
  if (!sentences.length) {
    box.innerHTML = `<p class="empty-note">
      这一集已收录进目录，可以直接播放直链音频。
      双语逐句对照（翻译 + 时间轴对齐）尚未生成。
      ${current?.learnUrl ? `<br />现在也可以先看 <a href="${current.learnUrl}" target="_blank" rel="noopener">官方 transcript${icon('arrow-up-right', 'icon icon-xs')}</a>` : ''}
    </p>`;
    return;
  }
  const done = new Set(progress.completed[current!.id] ?? []);
  box.innerHTML = sentences.map((s, i) => `
    <button type="button" class="line ${done.has(i) ? 'done' : ''}" data-i="${i}">
      <span class="who">${escapeHtml(s.speaker)}<br /><span class="ts">${s.start != null ? fmt(s.start) : ''}</span></span>
      <span>
        <span class="line-en">${escapeHtml(s.en)}${done.has(i) ? icon('check', 'icon icon-xs line-done-icon') : ''}</span>
        ${s.zh ? `<span class="line-zh"><br />${escapeHtml(s.zh)}</span>` : ''}
      </span>
    </button>`).join('');
  box.querySelectorAll<HTMLButtonElement>('.line').forEach((el) => {
    el.addEventListener('click', () => {
      seekToSentence(Number(el.dataset.i));
      play();
    });
  });
}

function updateProgressLabel() {
  if (!current || !sentences.length) { $('#progress-label').textContent = ''; return; }
  const done = (progress.completed[current.id] ?? []).length;
  $('#progress-label').innerHTML = `${done} <small>/ ${sentences.length}</small>`;
  $('#episode-progress').style.width = `${(done / sentences.length) * 100}%`;
}

// ---------- sentence card (bilingual subtitles, always on) ----------
function renderSentenceCard() {
  const s = sentences[activeIndex];
  if (!s) {
    $('#sentence-speaker').textContent = '';
    $('#sentence-index').textContent = '';
    if (sentences.length) $('#sentence-en').textContent = '';
    else $('#sentence-en').innerHTML = `<span class="empty-state">${icon('headphones', 'icon icon-lg')}这一集还没有双语字幕</span>`;
    $('#sentence-zh').textContent = sentences.length ? '' : '先直接播放听大意，或换一集带双语的';
    return;
  }
  $('#sentence-speaker').textContent = s.speaker;
  $('#sentence-index').textContent = `第 ${activeIndex + 1} / ${sentences.length} 句`;
  const enEl = $('#sentence-en');
  enEl.innerHTML = wordSpans(s.en);
  // Long sentences step the size down so the stage grows gently, never clips.
  enEl.classList.toggle('xlong', s.en.length > 300);
  enEl.classList.toggle('long', s.en.length > 170 && s.en.length <= 300);
  $('#sentence-zh').textContent = s.zh;
  $('#sentence-en').querySelectorAll<HTMLElement>('.word').forEach((el) => {
    el.addEventListener('click', () => lookupWord(el.dataset.word ?? ''));
  });
}

let transcriptHoldUntil = 0;
function centerActiveLine() {
  const box = $('#transcript');
  const el = box.querySelector<HTMLElement>('.line.active');
  if (!el || Date.now() < transcriptHoldUntil) return;
  if (box.scrollHeight > box.clientHeight + 4) {
    box.scrollTo({
      top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2,
      behavior: 'smooth',
    });
  }
}

function setActive(i: number, scroll = true) {
  if (i === activeIndex) { renderSentenceCard(); return; }
  activeIndex = i;
  renderSentenceCard();
  document.querySelectorAll('.line').forEach((el, j) => {
    el.classList.toggle('active', j === i);
  });
  if (scroll && stageMode === 'transcript') centerActiveLine();
}

function seekToSentence(i: number) {
  const s = sentences[i];
  if (!s || s.start == null) return;
  window.clearTimeout(pauseTimer);
  loopsLeft = loopBudget();
  if (loopOn) loopIndex = i;
  audio.currentTime = Math.max(0, s.start - 0.05);
  lastT = audio.currentTime;
  setActive(i);
}

/**
 * The displayed sentence is derived from the playhead, never incremented:
 * the last sentence whose start (minus the 0.05s seek lead-in) is <= t.
 * Gaps between sentences keep showing the sentence just finished, the
 * intro shows sentence 1, and the outro keeps the last sentence.
 */
function indexAtTime(t: number): number {
  let idx = 0;
  for (let i = 0; i < sentences.length; i++) {
    const start = sentences[i].start;
    if (start != null && t >= start - 0.06) idx = i;
  }
  return idx;
}

const loopBudget = () => {
  const v = Number($<HTMLSelectElement>('#loop-count').value);
  return v === 0 ? Infinity : v;
};

function markCompleted(i: number) {
  if (!current || i < 0) return;
  const done = new Set(progress.completed[current.id] ?? []);
  if (!done.has(i)) {
    done.add(i);
    progress.completed[current.id] = [...done];
    progress.xp += 10;
    progress.days = progress.days ?? {};
    const day = dayKey(new Date());
    progress.days[day] = (progress.days[day] ?? 0) + 1;
    saveProgress();
    renderHud();
    renderWeek();
    renderContinue();
    document.querySelectorAll('.line')[i]?.classList.add('done');
    updateProgressLabel();
    if (done.size === sentences.length && sentences.length) {
      toast('本集全部完成！+100 XP', 'trophy');
      progress.xp += 100;
      saveProgress();
      renderHud();
    }
  }
}

// ---------- audio ----------
function play() {
  void audio.play().catch(() => toast('音频加载失败，检查网络后重试'));
}
function togglePlay() {
  if (audio.paused) { window.clearTimeout(pauseTimer); play(); }
  else audio.pause();
}
audio.addEventListener('play', () => { setPlayIcon(true); updateNowPlaying(); });
audio.addEventListener('pause', () => { setPlayIcon(false); updateNowPlaying(); });
audio.addEventListener('loadedmetadata', updateNowPlaying);
audio.addEventListener('error', () => {
  if (audio.crossOrigin) {
    audio.removeAttribute('crossorigin');
    const src = audio.src;
    audio.src = src;
  }
});

// Playback engine: sentence tracking, looping, pause-between, XP.
// Runs on rAF (smooth seek bar) and on timeupdate (keeps working when the
// tab is backgrounded and rAF stops). The current sentence is always
// derived from audio.currentTime via indexAtTime(), so seeking — playing
// or paused, forwards or backwards, into a gap or the outro — can never
// leave a stale sentence number on stage. Completion / loop /
// pause-between only trigger on a natural crossing of a sentence end
// (small forward step), never on a seek jump.
function syncPlayback() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    const seek = $<HTMLInputElement>('#seek');
    seek.value = String((audio.currentTime / audio.duration) * 1000);
    seek.style.setProperty('--fill', `${(audio.currentTime / audio.duration) * 100}%`);
    $('#time-label').textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
    updateNowPlayingState();
  }
  if (!sentences.length) { lastT = audio.currentTime; return; }
  const t = audio.currentTime;

  if (!audio.paused && t > lastT && t - lastT < 0.75) {
    const crossed = sentences.findIndex(
      (x) => x.end != null && lastT < x.end - 0.03 && t >= x.end - 0.03,
    );
    if (crossed >= 0) {
      markCompleted(crossed);
      if (loopOn && crossed === loopIndex && loopsLeft > 1) {
        loopsLeft -= 1;
        $('#loop-state').innerHTML = `${icon('repeat', 'icon icon-xs')}${loopsLeft === Infinity ? '循环中' : `还剩 ${loopsLeft} 次`}`;
        audio.currentTime = Math.max(0, (sentences[crossed].start ?? 0) - 0.05);
        lastT = audio.currentTime;
        setActive(crossed);
        return;
      }
      if (loopOn && crossed === loopIndex) { loopOn = false; syncLoopButton(); }
      const next = crossed + 1;
      if ($<HTMLInputElement>('#pause-between').checked && next < sentences.length) {
        audio.pause();
        window.clearTimeout(pauseTimer);
        pauseTimer = window.setTimeout(() => { seekToSentence(next); play(); }, 1600);
        lastT = t;
        setActive(crossed);
        return;
      }
    }
  }

  const idx = indexAtTime(t);
  if (idx !== activeIndex) setActive(idx);
  lastT = t;
}
function tick() {
  requestAnimationFrame(tick);
  syncPlayback();
}
requestAnimationFrame(tick);
audio.addEventListener('timeupdate', syncPlayback);
audio.addEventListener('seeked', () => {
  lastT = audio.currentTime;
  if (sentences.length) setActive(indexAtTime(audio.currentTime));
});
audio.addEventListener('ended', () => {
  if (sentences.length) {
    markCompleted(sentences.length - 1);
    setActive(sentences.length - 1);
  }
  updateNowPlaying();
});

// ---------- header now-playing (hidden on the player view) ----------
let npStateText = '';
function updateNowPlayingState() {
  if (!current) return;
  const time = Number.isFinite(audio.duration) && audio.duration > 0
    ? ` · ${fmt(audio.currentTime)} / ${fmt(audio.duration)}` : '';
  const text = `${audio.paused ? '已暂停' : '播放中'}${time}`;
  if (text !== npStateText) { npStateText = text; $('#np-state').textContent = text; }
}
function updateNowPlaying() {
  const bar = $('#now-playing');
  bar.hidden = !current || currentView === 'player';
  if (!current) return;
  $('#np-name').textContent = current.title;
  setPlayIcon(!audio.paused);
  npStateText = '';
  updateNowPlayingState();
}

// ---------- controls ----------
function prevSentence() {
  if (sentences.length) { seekToSentence(Math.max(0, activeIndex - 1)); play(); }
  else audio.currentTime = Math.max(0, audio.currentTime - 10);
}
function nextSentence() {
  if (sentences.length) { seekToSentence(Math.min(sentences.length - 1, activeIndex + 1)); play(); }
  else audio.currentTime += 10;
}
$('#btn-play').addEventListener('click', togglePlay);
$('#btn-prev').addEventListener('click', prevSentence);
$('#btn-next').addEventListener('click', nextSentence);
$('#np-play').addEventListener('click', togglePlay);
$('#np-prev').addEventListener('click', prevSentence);
$('#np-next').addEventListener('click', nextSentence);
$('#np-title').addEventListener('click', () => showView('player'));
$<HTMLInputElement>('#seek').addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  const v = Number(el.value) / 1000;
  el.style.setProperty('--fill', `${v * 100}%`);
  if (Number.isFinite(audio.duration)) audio.currentTime = v * audio.duration;
});
document.querySelectorAll<HTMLButtonElement>('.speed-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    audio.playbackRate = Number(btn.dataset.speed);
    document.querySelectorAll('.speed-btn').forEach((b) => b.classList.toggle('active', b === btn));
  });
});
function syncLoopButton() {
  $('#btn-loop').setAttribute('aria-pressed', String(loopOn));
  $('#loop-state').innerHTML = loopOn ? `${icon('repeat', 'icon icon-xs')}循环中` : '';
}
function toggleLoop() {
  loopOn = !loopOn;
  loopIndex = loopOn ? activeIndex : -1;
  loopsLeft = loopBudget();
  syncLoopButton();
  if (loopOn && sentences.length) { seekToSentence(activeIndex); play(); }
}
$('#btn-loop').addEventListener('click', toggleLoop);
$<HTMLSelectElement>('#loop-count').addEventListener('change', () => { loopsLeft = loopBudget(); });

// ---------- stage modes: single-sentence XOR transcript; vocab independent ----------
function syncStageMode() {
  const transcript = stageMode === 'transcript';
  $('#stage').hidden = transcript;
  $('#transcript-card').hidden = !transcript;
  $('#vocab-drawer').hidden = !vocabOpen;
  const tBtn = $('#toggle-transcript');
  tBtn.classList.toggle('active', transcript);
  tBtn.setAttribute('aria-pressed', String(transcript));
  const vBtn = $('#toggle-vocab');
  vBtn.classList.toggle('active', vocabOpen);
  vBtn.setAttribute('aria-expanded', String(vocabOpen));
  document.querySelector('.player-wrap')?.classList.toggle('drawer-open', transcript || vocabOpen);
  if (transcript) requestAnimationFrame(centerActiveLine);
}
$('#toggle-transcript').addEventListener('click', () => {
  stageMode = stageMode === 'transcript' ? 'single' : 'transcript';
  syncStageMode();
});
$('#toggle-vocab').addEventListener('click', () => { vocabOpen = !vocabOpen; syncStageMode(); });

// ---------- views ----------
const VIEWS: View[] = ['home', 'course', 'player', 'wordbook'];
function showView(view: View) {
  currentView = view;
  document.querySelectorAll('.view').forEach((el) =>
    el.classList.toggle('active', el.id === `view-${view}`));
  document.querySelectorAll<HTMLElement>('[data-view]').forEach((el) =>
    el.classList.toggle('active', el.dataset.view === view ||
      (view === 'course' && el.dataset.view === 'home')));
  history.replaceState(null, '', `#/${view}`);
  window.scrollTo({ top: 0 });
  if (view === 'home') { renderCourses(); renderContinue(); renderHud(); renderWeek(); }
  if (view === 'course') renderCourseProgress();
  updateNowPlaying();
}
document.querySelectorAll<HTMLElement>('[data-view]').forEach((el) => {
  el.addEventListener('click', (e) => {
    e.preventDefault();
    showView((el.dataset.view ?? 'home') as View);
  });
});
const effectiveTheme = () =>
  document.documentElement.getAttribute('data-theme') ??
  (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
const renderThemeIcon = () => {
  $('#btn-theme').innerHTML = icon(effectiveTheme() === 'dark' ? 'sun' : 'moon', 'icon icon-lg');
};
renderThemeIcon();
$('#btn-theme').addEventListener('click', () => {
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('listening-atlas:theme', next);
  renderThemeIcon();
});
$<HTMLInputElement>('#episode-search').addEventListener('input', renderEpisodeList);
document.querySelectorAll<HTMLButtonElement>('.filter-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    episodeFilter = (btn.dataset.filter ?? 'all') as typeof episodeFilter;
    document.querySelectorAll('.filter-chip').forEach((b) =>
      b.classList.toggle('active', b === btn));
    renderEpisodeList();
  });
});
document.querySelectorAll<HTMLButtonElement>('.sort-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    sortMode = (btn.dataset.sort ?? 'new') as typeof sortMode;
    document.querySelectorAll('.sort-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderEpisodeList();
  });
});
['wheel', 'touchmove'].forEach((evt) =>
  $('#transcript').addEventListener(evt, () => { transcriptHoldUntil = Date.now() + 6000; }, { passive: true }));

// Keyboard
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('#word-pop').hidden = true; closeSearch(); return; }
  if ((e.target as HTMLElement).tagName === 'INPUT') return;
  if (e.key === '/') { e.preventDefault(); openSearch(); }
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowRight' && sentences.length) { seekToSentence(Math.min(sentences.length - 1, activeIndex + 1)); play(); }
  else if (e.key === 'ArrowLeft' && sentences.length) { seekToSentence(Math.max(0, activeIndex - 1)); play(); }
  else if (e.key.toLowerCase() === 'l') toggleLoop();
  else if (e.key.toLowerCase() === 'r' && sentences.length) { seekToSentence(activeIndex); play(); }
  else if (e.key.toLowerCase() === 't' && currentView === 'player') {
    stageMode = stageMode === 'transcript' ? 'single' : 'transcript';
    syncStageMode();
  }
});

// ---------- global search (header icon -> sheet) ----------
function renderSearchResults() {
  const query = $<HTMLInputElement>('#global-search').value.trim().toLowerCase();
  const box = $('#search-results');
  const all = liveCourses().flatMap((course) =>
    (catalogs.get(course.id) ?? []).map((ep) => ({ ep, course })));
  const hits = all.filter(({ ep, course }) =>
    !query ||
    ep.title.toLowerCase().includes(query) ||
    ep.description.toLowerCase().includes(query) ||
    sceneOf(ep).includes(query) ||
    course.title.toLowerCase().includes(query),
  ).sort((a, b) =>
    Number(b.ep.title.toLowerCase().includes(query)) -
    Number(a.ep.title.toLowerCase().includes(query)),
  ).slice(0, 30);
  if (!hits.length) {
    box.innerHTML = '<p class="search-empty">没找到相关剧集，换个关键词试试。</p>';
    return;
  }
  box.innerHTML =
    (query ? '' : '<p class="search-empty" style="padding-bottom:4px">最近更新</p>') +
    hits.map(({ ep, course }) => `
    <button type="button" class="search-hit" data-id="${ep.id}" data-course="${course.id}">
      <b>${escapeHtml(shortTitle(ep.title))}</b>
      <small><span class="search-scene">${escapeHtml(course.title)}</span> · ${sceneOf(ep)} · ${ep.date}${ep.duration ? ` · ${fmt(ep.duration)}` : ''}</small>
    </button>`).join('');
  box.querySelectorAll<HTMLButtonElement>('.search-hit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const found = findEpisode(btn.dataset.id);
      if (!found) return;
      closeSearch();
      void loadEpisode(found.ep, found.course);
      showView('player');
    });
  });
}
function openSearch() {
  $('#search-pop').hidden = false;
  renderSearchResults();
  $<HTMLInputElement>('#global-search').focus();
}
function closeSearch() { $('#search-pop').hidden = true; }
$('#btn-search').addEventListener('click', openSearch);
$('#search-close').addEventListener('click', closeSearch);
$('#search-pop').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeSearch();
});
$<HTMLInputElement>('#global-search').addEventListener('input', renderSearchResults);

// ---------- word lookup ----------
const wordCache = new Map<string, { zh: string; phonetic: string; def: string }>(
  JSON.parse(localStorage.getItem('bbc-easy-words') ?? '[]'),
);
let currentWord = '';

async function lookupWord(raw: string) {
  const word = raw.toLowerCase().replace(/[^a-z'-]/g, '');
  if (!word) return;
  currentWord = word;
  const pop = $('#word-pop');
  pop.hidden = false;
  $('#word-title').textContent = word;
  $('#word-zh').textContent = '查询中…';
  $('#word-phonetic').textContent = '';
  $('#word-def').textContent = '';
  renderWordSave();

  const cached = wordCache.get(word);
  if (cached) { showWord(cached); return; }

  const [zh, dict] = await Promise.allSettled([
    fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(word)}&langpair=en|zh-CN`)
      .then((r) => r.json())
      .then((j) => (j?.responseData?.translatedText as string) ?? ''),
    fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
  ]);
  const entry = dict.status === 'fulfilled' ? dict.value?.[0] : null;
  const result = {
    zh: zh.status === 'fulfilled' ? zh.value : '',
    phonetic: entry?.phonetic ?? entry?.phonetics?.find((p: { text?: string }) => p.text)?.text ?? '',
    def: entry?.meanings?.[0]
      ? `${entry.meanings[0].partOfSpeech} · ${entry.meanings[0].definitions?.[0]?.definition ?? ''}`
      : '',
  };
  if (!result.zh && !result.def) result.zh = '没查到，换个词形试试';
  wordCache.set(word, result);
  localStorage.setItem('bbc-easy-words', JSON.stringify([...wordCache].slice(-300)));
  if (currentWord === word) showWord(result);
}
function showWord(r: { zh: string; phonetic: string; def: string }) {
  $('#word-zh').textContent = r.zh;
  $('#word-phonetic').textContent = r.phonetic;
  $('#word-def').textContent = r.def;
}
$('#word-close').addEventListener('click', () => { $('#word-pop').hidden = true; });
$('#word-pop').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) $('#word-pop').hidden = true;
});
$('#word-speak').addEventListener('click', () => {
  const u = new SpeechSynthesisUtterance(currentWord);
  u.lang = 'en-GB';
  speechSynthesis.speak(u);
});
function renderWordSave() {
  const saved = progress.wordbook.includes(currentWord);
  const btn = $('#word-save');
  btn.innerHTML = `${icon(saved ? 'check' : 'bookmark')}${saved ? '已在生词本' : '加入生词本'}`;
  btn.classList.toggle('saved', saved);
}
$('#word-save').addEventListener('click', () => {
  if (!currentWord) return;
  if (!progress.wordbook.includes(currentWord)) {
    progress.wordbook.push(currentWord);
    saveProgress();
    toast(`${currentWord} 已加入生词本（共 ${progress.wordbook.length} 个）`, 'bookmark');
    renderWordbook();
  }
  renderWordSave();
});

function renderWordbook() {
  $('#wordbook-count').textContent = progress.wordbook.length ? `共收藏 ${progress.wordbook.length} 个词，点任意一个查看释义。` : '精听时点任意单词，就能收藏到这里。';
  $('#wordbook-list').innerHTML = progress.wordbook
    .map((w) => `<button type="button" class="wordbook-chip" data-word="${escapeHtml(w)}">${escapeHtml(w)}</button>`)
    .join('');
  $('#wordbook-list').querySelectorAll<HTMLElement>('[data-word]').forEach((el) => {
    el.addEventListener('click', () => lookupWord(el.dataset.word ?? ''));
  });
}

// ---------- boot ----------
const hashView = (): View => {
  const v = location.hash.replace('#/', '');
  if (v === 'episodes') return 'course'; // legacy links
  return VIEWS.includes(v as View) ? (v as View) : 'home';
};
showView(hashView());
window.addEventListener('hashchange', () => {
  const v = hashView();
  if (v !== currentView) showView(v);
});
renderHud();
renderWeek();
renderWordbook();
(fetch('data/courses.json')
  .then((r) => r.json()) as Promise<{ courses: Course[] }>)
  .then(async (coursesJson) => {
  courses = coursesJson.courses;
  await Promise.all(liveCourses().map(async (c) => {
    try {
      const j = await (await fetch(c.catalogUrl!)).json() as { episodes: EpisodeMeta[] };
      catalogs.set(c.id, j.episodes);
    } catch { catalogs.set(c.id, []); }
  }));
  currentCourse =
    courses.find((c) => c.id === progress.lastCourse && c.status === 'live') ?? liveCourse();
  catalog = (currentCourse && catalogs.get(currentCourse.id)) || [];
  if (currentCourse) {
    $('#course-eyebrow').textContent =
      `${currentCourse.provider} · ${currentCourse.level} · ${currentCourse.topic}`;
    $('#course-title').textContent = currentCourse.title;
    $('#course-desc').textContent = currentCourse.description;
  }
  renderCourses();
  renderSceneChips();
  renderDateChips();
  renderEpisodeList();
  renderCourseProgress();
  const found = findEpisode(progress.lastEpisode);
  const startEp = found?.ep ?? catalog.find((e) => e.status === 'ready') ?? catalog[0];
  if (startEp) void loadEpisode(startEp, found?.course ?? currentCourse ?? undefined);
}).catch(() => toast('课程目录加载失败'));
