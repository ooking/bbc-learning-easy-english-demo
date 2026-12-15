import './style.css';
import '@fontsource-variable/fraunces';

interface EpisodeMeta {
  id: string; pid: string; title: string; date: string;
  duration: number | null; description: string;
  audioUrl: string; vpid?: string | null; xyzUrl?: string; bbcUrl: string; learnUrl: string | null;
  status: 'catalog' | 'skeleton' | 'ready';
}
interface Sentence {
  speaker: string; en: string; zh: string;
  start: number | null; end: number | null;
}
interface Vocab { term: string; definition: string; zh?: string }
interface EpisodeData {
  id: string; title: string; status: string; audioUrl: string;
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
  wordbook: string[];
  lastEpisode?: string;
  days?: Record<string, number>;
}
const progress: Progress = JSON.parse(
  localStorage.getItem('bbc-easy-progress') ?? '{"xp":0,"completed":{},"wordbook":[]}',
);
const saveProgress = () => localStorage.setItem('bbc-easy-progress', JSON.stringify(progress));

function renderHud() {
  const level = Math.floor(Math.sqrt(progress.xp / 60)) + 1;
  const floor = (level - 1) ** 2 * 60;
  const ceil = level ** 2 * 60;
  $('#hud-level').textContent = `Lv.${level}`;
  $('#hud-xp').innerHTML = `${progress.xp}<small>XP</small>`;
  $('#xp-fill').style.width = `${Math.min(100, ((progress.xp - floor) / (ceil - floor)) * 100)}%`;
}
let streak = 0;
const renderStreak = () => { $('#hud-streak').textContent = String(streak); };

let toastTimer = 0;
function toast(msg: string) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { el.hidden = true; }, 2600);
}

// ---------- state ----------
let catalog: EpisodeMeta[] = [];
let current: EpisodeMeta | null = null;
let data: EpisodeData | null = null;
let sentences: Sentence[] = [];
let activeIndex = -1;
let mode: 'listen' | 'dictation' | 'blind' = 'listen';
let subs: 'both' | 'en' | 'zh' | 'none' = 'both';
let loopOn = false;
let loopsLeft = Infinity;
let pauseTimer = 0;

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

// ---------- episode list ----------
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
const sceneOf = (ep: EpisodeMeta): string => {
  const t = shortTitle(ep.title);
  for (const [name, titles] of Object.entries(SCENES)) if (titles.includes(t)) return name;
  return '其他';
};

function renderSceneChips() {
  const counts = new Map<string, number>();
  catalog.forEach((ep) => counts.set(sceneOf(ep), (counts.get(sceneOf(ep)) ?? 0) + 1));
  const names = ['all', ...Object.keys(SCENES).filter((n) => counts.has(n))];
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
const HUES = ['#c4573a', '#a87a1c', '#5c7a54', '#4f7596'];
const hueOf = (id: string) =>
  HUES[[...id].reduce((n, c) => n + c.charCodeAt(0), 0) % HUES.length];
const shortTitle = (t: string) =>
  t.replace(/^Real Easy English:\s*/, '').replace(/^Talking about\s*/i, '');
const litCount = (id: string) => progress.completed[id]?.length ?? 0;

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
    sortMode === 'new' ? b.date.localeCompare(a.date) :
    sortMode === 'old' ? a.date.localeCompare(b.date) :
    sortMode === 'short' ? (a.duration ?? 9e9) - (b.duration ?? 9e9) :
    (b.duration ?? 0) - (a.duration ?? 0));
  $('#episode-count').textContent = `${shown.length} / ${catalog.length} 集`;
  list.innerHTML = shown.map((ep, i) => {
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
          ${lit ? `<span>✦ ${lit} 句</span>` : ''}
        </span>
      </span>
    </button>`;
  }).join('');
  list.querySelectorAll<HTMLButtonElement>('.tile').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ep = catalog.find((e) => e.id === btn.dataset.id);
      if (ep) { void loadEpisode(ep); showView('player'); }
    });
  });
}

function renderRoute() {
  const recent = catalog.slice(0, 6);
  $('#route').innerHTML = recent.map((ep) => {
    const lit = litCount(ep.id);
    const seen = Math.min(1, lit / 90);
    const done = lit >= 60 ? seen : 0;
    return `
    <li class="${current?.id === ep.id ? 'is-current' : ''}">
      <button type="button" data-id="${ep.id}">
        <span class="station" style="--seen:${seen};--done:${done}">
          ${current?.id === ep.id ? '<span class="station-flag">在听</span>' : ''}
          <b>${ep.date.slice(5).replace('-', '/')}</b>
        </span>
        <span class="station-name">${escapeHtml(shortTitle(ep.title))}</span>
        <span class="station-count">${lit}<small> / 约90 句</small></span>
      </button>
    </li>`;
  }).join('');
  $('#route').querySelectorAll<HTMLButtonElement>('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ep = catalog.find((e) => e.id === btn.dataset.id);
      if (ep) { void loadEpisode(ep); showView('player'); }
    });
  });
}

// ---------- audio sources (all verified CORS: Access-Control-Allow-Origin *) ----------
type AudioSource = 'download' | 'standard' | 'low' | 'podcast' | 'xyz';
let audioSource: AudioSource =
  (localStorage.getItem('listening-atlas:source') as AudioSource) || 'download';
const MEDIASETS: Record<Exclude<AudioSource, 'download' | 'xyz'>, string> = {
  standard: 'audio-nondrm-download',
  low: 'audio-nondrm-download-low',
  podcast: 'audio-nondrm-download-rss',
};
function sourceUrl(ep: EpisodeMeta): string {
  if (audioSource === 'xyz' && ep.xyzUrl) return ep.xyzUrl;
  if (audioSource !== 'download' && audioSource !== 'xyz' && ep.vpid) {
    return `https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/${MEDIASETS[audioSource]}/proto/https/vpid/${ep.vpid}.mp3`;
  }
  return data?.audioUrl ?? ep.audioUrl;
}
function renderSourceSeg() {
  document.querySelectorAll<HTMLButtonElement>('.source-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.source === audioSource));
}
document.querySelectorAll<HTMLButtonElement>('.source-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = (btn.dataset.source ?? 'download') as AudioSource;
    if (next === audioSource || !current) { audioSource = next; renderSourceSeg(); return; }
    audioSource = next;
    localStorage.setItem('listening-atlas:source', next);
    renderSourceSeg();
    const t = audio.currentTime;
    const wasPlaying = !audio.paused;
    audio.src = sourceUrl(current);
    audio.addEventListener('loadedmetadata', () => {
      audio.currentTime = t;
      if (wasPlaying) play();
    }, { once: true });
    toast(next === 'podcast'
      ? '⚠ 播客版带广告插入，逐句时间戳会偏移'
      : next === 'xyz' && !current.xyzUrl
        ? '这一集还没有小宇宙镜像，已回退 BBC 下载版'
        : `音源已切换：${btn.textContent}`);
  });
});
renderSourceSeg();

async function loadEpisode(ep: EpisodeMeta) {
  current = ep;
  data = null;
  sentences = [];
  activeIndex = -1;
  progress.lastEpisode = ep.id;
  saveProgress();
  renderEpisodeList();
  renderRoute();

  $('#ep-title').textContent = ep.title;
  $('#player-title').textContent = ep.title;
  $('#ep-date').textContent = ep.date;
  $('#ep-desc').textContent = ep.description;
  const badge = $('#ep-status');
  badge.textContent = ep.status === 'ready' ? '双语精听 ✓' : '目录集 · 待生成双语';
  badge.className = ep.status === 'ready' ? 'chip chip-status' : 'chip chip-status catalog';
  $<HTMLAnchorElement>('#ep-bbc-link').href = ep.bbcUrl;
  const learn = $<HTMLAnchorElement>('#ep-learn-link');
  learn.style.display = ep.learnUrl ? '' : 'none';
  if (ep.learnUrl) learn.href = ep.learnUrl;
  $('#vocab-row').innerHTML = '';

  audio.pause();
  audio.src = sourceUrl(ep);
  $('#btn-play').textContent = '▶';
  $('#mini-play').textContent = '▶';

  if (ep.status !== 'catalog') {
    try {
      const res = await fetch(`data/episodes/${ep.id}.json`);
      if (res.ok) {
        data = (await res.json()) as EpisodeData;
        sentences = data.sentences;
        audio.src = sourceUrl(ep);
        renderVocab();
        renderWordOfEpisode();
      }
    } catch { /* fall through to catalog view */ }
  }
  renderTranscript();
  if (sentences.length) setActive(0, false);
  else renderSentenceCard();
  updateProgressLabel();
}

function renderVocab() {
  if (!data?.vocab?.length) return;
  $('#vocab-row').innerHTML = data.vocab.map((v) =>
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
      这一集已收录进目录，可以直接播放 BBC 直链音频练盲听。<br />
      双语逐句对照（翻译 + 时间轴对齐）尚未生成——生成管线已就绪：
      <code>npm run fetch -- --only=${current?.id ?? ''}</code> 抓官方 transcript，
      再用 <code>scripts/align.py</code> 对齐时间轴、补中文翻译后把状态改为 ready。
      ${current?.learnUrl ? `<br />现在也可以先看 <a href="${current.learnUrl}" target="_blank" rel="noopener">BBC 官方 transcript ↗</a>` : ''}
    </p>`;
    return;
  }
  const done = new Set(progress.completed[current!.id] ?? []);
  box.innerHTML = sentences.map((s, i) => `
    <button type="button" class="line ${done.has(i) ? 'done' : ''}" data-i="${i}">
      <span class="who">${escapeHtml(s.speaker)}<br /><span class="ts">${s.start != null ? fmt(s.start) : ''}</span></span>
      <span>
        <span class="line-en">${escapeHtml(s.en)}</span>
        ${s.zh ? `<span class="line-zh"><br />${escapeHtml(s.zh)}</span>` : ''}
      </span>
    </button>`).join('');
  box.querySelectorAll<HTMLButtonElement>('.line').forEach((el) => {
    el.addEventListener('click', () => {
      const i = Number(el.dataset.i);
      seekToSentence(i);
      play();
    });
  });
}

function updateProgressLabel() {
  const totalLit = Object.values(progress.completed).reduce((n, a) => n + a.length, 0);
  $('#stat-lit').textContent = String(totalLit);
  if (!current || !sentences.length) { $('#progress-label').textContent = ''; return; }
  const done = (progress.completed[current.id] ?? []).length;
  $('#progress-label').innerHTML = `${done} <small>/ ${sentences.length}</small>`;
  $('#episode-progress').style.width = `${(done / sentences.length) * 100}%`;
}

// ---------- sentence card ----------
function renderSentenceCard() {
  const card = $('#stage');
  card.classList.toggle('blind', mode === 'blind');
  const s = sentences[activeIndex];
  if (!s) {
    $('#sentence-speaker').textContent = '';
    $('#sentence-index').textContent = sentences.length ? '' : '盲听模式 · 直接播放';
    $('#sentence-en').textContent = sentences.length ? '' : '🎧 先盲听一遍，抓住大意';
    $('#sentence-zh').textContent = sentences.length ? '' : '选一集带「双语精听 ✓」的开始逐句练习';
    return;
  }
  $('#sentence-speaker').textContent = s.speaker;
  $('#sentence-index').textContent = `第 ${activeIndex + 1} / ${sentences.length} 句`;
  $('#mini-sentence').textContent = s.en;
  $('#sentence-en').innerHTML =
    subs === 'en' || subs === 'both' ? wordSpans(s.en) : '···';
  $('#sentence-zh').textContent =
    subs === 'zh' || subs === 'both' ? s.zh : '';
  $('#sentence-en').querySelectorAll<HTMLElement>('.word').forEach((el) => {
    el.addEventListener('click', () => lookupWord(el.dataset.word ?? ''));
  });
  $('#dictation').hidden = mode !== 'dictation';
}

let transcriptHoldUntil = 0;
function centerActiveLine() {
  const box = $('#transcript');
  const el = box.querySelector<HTMLElement>('.line.active');
  if (!el || Date.now() < transcriptHoldUntil) return;
  if (box.scrollHeight > box.clientHeight + 4) {
    // Keep the current sentence in the middle of the list, never pinned
    // to the bottom edge.
    box.scrollTo({
      top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2,
      behavior: 'smooth',
    });
  } else if (currentView === 'player' && !audio.paused) {
    const y = el.getBoundingClientRect().top + window.scrollY - window.innerHeight * 0.58;
    window.scrollTo({ top: y, behavior: 'smooth' });
  }
}

function setActive(i: number, scroll = true) {
  if (i === activeIndex) { renderSentenceCard(); return; }
  activeIndex = i;
  renderSentenceCard();
  document.querySelectorAll('.line').forEach((el, j) => {
    el.classList.toggle('active', j === i);
  });
  if (scroll) centerActiveLine();
  const input = $<HTMLInputElement>('#dictation-input');
  input.value = '';
  $('#dictation-result').textContent = '';
}

function seekToSentence(i: number) {
  const s = sentences[i];
  if (!s || s.start == null) return;
  loopsLeft = loopBudget();
  audio.currentTime = Math.max(0, s.start - 0.05);
  setActive(i);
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
    const day = new Date().toISOString().slice(0, 10);
    progress.days = progress.days ?? {};
    progress.days[day] = (progress.days[day] ?? 0) + 1;
    renderWeek();
    streak += 1;
    saveProgress();
    renderHud();
    renderStreak();
    document.querySelectorAll('.line')[i]?.classList.add('done');
    updateProgressLabel();
    if (done.size === sentences.length && sentences.length) {
      toast('🏆 本集全部完成！+100 XP');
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
  if (audio.paused) play();
  else audio.pause();
}

audio.addEventListener('play', () => { $('#btn-play').textContent = '⏸'; $('#mini-play').textContent = '⏸'; });
audio.addEventListener('pause', () => { $('#btn-play').textContent = '▶'; $('#mini-play').textContent = '▶'; });
audio.addEventListener('error', () => {
  // If CORS ever blocks the analyser route, retry plain (no crossorigin).
  if (audio.crossOrigin) {
    audio.removeAttribute('crossorigin');
    const src = audio.src;
    audio.src = src;
  }
});

// Playback engine: sentence tracking, looping, pause-between, XP.
function tick() {
  requestAnimationFrame(tick);
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    $<HTMLInputElement>('#seek').value = String((audio.currentTime / audio.duration) * 1000);
    $('#time-label').textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
    $('#mini-time').textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
  }
  if (audio.paused || !sentences.length) return;

  const t = audio.currentTime;
  const s = sentences[activeIndex];
  if (s && s.end != null && t >= s.end - 0.03) {
    markCompleted(activeIndex);
    if (loopOn && loopsLeft > 1) {
      loopsLeft -= 1;
      $('#loop-state').textContent = loopsLeft === Infinity ? '🔁 循环中' : `🔁 还剩 ${loopsLeft} 次`;
      audio.currentTime = Math.max(0, (s.start ?? 0) - 0.05);
      return;
    }
    if (loopOn) { // budget exhausted: stop looping, move on
      loopOn = false;
      syncLoopButton();
    }
    const next = activeIndex + 1;
    if ($<HTMLInputElement>('#pause-between').checked && next < sentences.length) {
      audio.pause();
      window.clearTimeout(pauseTimer);
      pauseTimer = window.setTimeout(() => { seekToSentence(next); play(); }, 1600);
      setActive(next);
      return;
    }
    if (next < sentences.length) setActive(next);
    return;
  }
  // Free playback / seeking: find the sentence under the playhead.
  const idx = sentences.findIndex(
    (x) => x.start != null && x.end != null && t >= x.start && t < x.end,
  );
  if (idx >= 0 && idx !== activeIndex) setActive(idx);
}
requestAnimationFrame(tick);

// ---------- controls ----------
$('#btn-play').addEventListener('click', togglePlay);
$('#mini-play').addEventListener('click', togglePlay);
$('#mini-prev').addEventListener('click', () => { if (sentences.length) { seekToSentence(Math.max(0, activeIndex - 1)); play(); } });
$('#mini-next').addEventListener('click', () => { if (sentences.length) { seekToSentence(Math.min(sentences.length - 1, activeIndex + 1)); play(); } });
$('#btn-prev').addEventListener('click', () => {
  if (sentences.length) { seekToSentence(Math.max(0, activeIndex - 1)); play(); }
  else audio.currentTime = Math.max(0, audio.currentTime - 10);
});
$('#btn-next').addEventListener('click', () => {
  if (sentences.length) { seekToSentence(Math.min(sentences.length - 1, activeIndex + 1)); play(); }
  else audio.currentTime += 10;
});
$<HTMLInputElement>('#seek').addEventListener('input', (e) => {
  const v = Number((e.target as HTMLInputElement).value) / 1000;
  if (Number.isFinite(audio.duration)) audio.currentTime = v * audio.duration;
});

document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    mode = btn.dataset.mode as typeof mode;
    document.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderSentenceCard();
    if (mode === 'dictation') $<HTMLInputElement>('#dictation-input').focus();
  });
});
document.querySelectorAll<HTMLButtonElement>('.subs-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    subs = btn.dataset.subs as typeof subs;
    document.querySelectorAll('.subs-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderSentenceCard();
  });
});
document.querySelectorAll<HTMLButtonElement>('.speed-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    audio.playbackRate = Number(btn.dataset.speed);
    document.querySelectorAll('.speed-btn').forEach((b) => b.classList.toggle('active', b === btn));
  });
});

function syncLoopButton() {
  const btn = $('#btn-loop');
  btn.setAttribute('aria-pressed', String(loopOn));
  $('#loop-state').textContent = loopOn ? '🔁 循环中' : '';
}
function toggleLoop() {
  loopOn = !loopOn;
  loopsLeft = loopBudget();
  syncLoopButton();
  if (loopOn && sentences.length) { seekToSentence(activeIndex); play(); }
}
$('#btn-loop').addEventListener('click', toggleLoop);
$<HTMLSelectElement>('#loop-count').addEventListener('change', () => { loopsLeft = loopBudget(); });

// Dictation check: normalised word overlap.
function checkDictation() {
  const s = sentences[activeIndex];
  if (!s) return;
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9' ]/g, '').split(/\s+/).filter(Boolean);
  const target = norm(s.en);
  const guess = norm($<HTMLInputElement>('#dictation-input').value);
  const hits = target.filter((w) => guess.includes(w)).length;
  const score = target.length ? hits / target.length : 0;
  const result = $('#dictation-result');
  if (score >= 0.9) {
    result.textContent = `✅ 听对了！${Math.round(score * 100)}%`;
    result.className = 'ok';
    markCompleted(activeIndex);
    progress.xp += 5;
    saveProgress();
    renderHud();
  } else {
    result.textContent = `再听一次：对了 ${Math.round(score * 100)}%，漏了 ${target.filter((w) => !guess.includes(w)).slice(0, 4).join(' / ')}…`;
    result.className = 'bad';
    streak = 0;
    renderStreak();
  }
}
$('#dictation-check').addEventListener('click', checkDictation);
$<HTMLInputElement>('#dictation-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') checkDictation();
  e.stopPropagation();
});

// ---------- player scenes: stage XOR transcript ----------
type Scene = 'stage' | 'transcript';
let scene: Scene = (localStorage.getItem('listening-atlas:scene') as Scene) || 'stage';
function setScene(next: Scene) {
  scene = next;
  localStorage.setItem('listening-atlas:scene', next);
  $('#player-grid').className = `player-grid scene-${next}`;
  $('#scene-stage-btn').classList.toggle('active', next === 'stage');
  $('#scene-transcript-btn').classList.toggle('active', next === 'transcript');
  if (next === 'transcript') requestAnimationFrame(centerActiveLine);
}
$('#scene-stage-btn').addEventListener('click', () => setScene('stage'));
$('#scene-transcript-btn').addEventListener('click', () => setScene('transcript'));
setScene(scene);

// ---------- views ----------
type View = 'home' | 'player' | 'episodes' | 'wordbook';
let currentView: View = 'home';
function showView(view: View) {
  currentView = view;
  document.querySelectorAll('.view').forEach((el) =>
    el.classList.toggle('active', el.id === `view-${view}`));
  document.querySelectorAll<HTMLElement>('[data-view]').forEach((el) =>
    el.classList.toggle('active', el.dataset.view === view));
  history.replaceState(null, '', `#/${view}`);
  window.scrollTo({ top: 0 });
  if (view === 'player' && scene === 'transcript') requestAnimationFrame(centerActiveLine);
}
document.querySelectorAll<HTMLElement>('[data-view]').forEach((el) => {
  el.addEventListener('click', (e) => {
    e.preventDefault();
    showView((el.dataset.view ?? 'home') as View);
  });
});
$('#btn-episodes').addEventListener('click', () => showView('episodes'));
$('#btn-random').addEventListener('click', async () => {
  const pool = catalog.filter((e) => e.status === 'ready' && e.id !== current?.id);
  if (!pool.length) return;
  const ep = pool[Math.floor(Math.random() * pool.length)];
  await loadEpisode(ep);
  showView('player');
  seekToSentence(0);
  play();
  toast(`🎲 随便听听 · ${ep.title}`);
});
$('#btn-start').addEventListener('click', () => {
  showView('player');
  if (sentences.length && audio.paused && audio.currentTime === 0) {
    seekToSentence(activeIndex < 0 ? 0 : activeIndex);
  }
  play();
});
const effectiveTheme = () =>
  document.documentElement.getAttribute('data-theme') ??
  (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
$('#btn-theme').addEventListener('click', () => {
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('listening-atlas:theme', next);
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
document.querySelectorAll<HTMLButtonElement>('.date-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    dateFilter = btn.dataset.date ?? 'all';
    document.querySelectorAll('.date-chip').forEach((b) => b.classList.toggle('active', b === btn));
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
const openSearch = () => {
  showView('episodes');
  requestAnimationFrame(() => $<HTMLInputElement>('#episode-search').focus());
};
$('#btn-search').addEventListener('click', openSearch);
// Manual transcript scrolling pauses auto-centering for a few seconds.
['wheel', 'touchmove'].forEach((evt) =>
  $('#transcript').addEventListener(evt, () => { transcriptHoldUntil = Date.now() + 6000; }, { passive: true }));

// Keyboard
window.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowRight' && sentences.length) { seekToSentence(Math.min(sentences.length - 1, activeIndex + 1)); play(); }
  else if (e.key === 'ArrowLeft' && sentences.length) { seekToSentence(Math.max(0, activeIndex - 1)); play(); }
  else if (e.key.toLowerCase() === 'l') toggleLoop();
  else if (e.key.toLowerCase() === 'r' && sentences.length) { seekToSentence(activeIndex); play(); }
  else if (e.key === '/') { e.preventDefault(); openSearch(); }
  else if (e.key.toLowerCase() === 't' && currentView === 'player') setScene(scene === 'stage' ? 'transcript' : 'stage');
  else if (e.key === 'Escape') { $('#word-pop').hidden = true; }
});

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
  $('#word-save').textContent = progress.wordbook.includes(word) ? '⭐ 已在生词本' : '⭐ 加入生词本';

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
$('#word-save').addEventListener('click', () => {
  if (!currentWord) return;
  if (!progress.wordbook.includes(currentWord)) {
    progress.wordbook.push(currentWord);
    saveProgress();
    toast(`⭐ ${currentWord} 已加入生词本（共 ${progress.wordbook.length} 个）`);
    renderWordbook();
  }
  $('#word-save').textContent = '⭐ 已在生词本';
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

function renderGreeting() {
  const now = new Date();
  const h = now.getHours();
  const greet = h < 5 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
  $('#greet-date').textContent = `${now.getMonth() + 1}月${now.getDate()}日 · 星期${'日一二三四五六'[now.getDay()]}`;
  $('#greet-title').textContent = `${greet}，探索者。`;
}

function renderWeek() {
  const days = progress.days ?? {};
  const items = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (6 - i));
    const key = d.toISOString().slice(0, 10);
    return { label: '日一二三四五六'[d.getDay()], v: days[key] ?? 0, today: i === 6 };
  });
  const max = Math.max(10, ...items.map((x) => x.v));
  $('#week-bars').innerHTML = items.map((x) => `
    <li class="${x.v ? 'has' : ''} ${x.today ? 'today' : ''}" title="${x.v} 句">
      <span class="bar" style="--h:${x.v / max}"></span>
      <span class="dow">${x.label}</span>
    </li>`).join('');
  const todayCount = items[6].v;
  const goal = 20;
  const frac = Math.min(1, todayCount / goal);
  const circ = 2 * Math.PI * 34;
  $('#today-ring').innerHTML = `
    <svg width="84" height="84" viewBox="0 0 84 84">
      <circle cx="42" cy="42" r="34" fill="none" stroke="var(--paper-3)" stroke-width="7"/>
      <circle class="ring-arc" cx="42" cy="42" r="34" fill="none" stroke="var(--terra)"
        stroke-width="7" stroke-linecap="round" transform="rotate(-90 42 42)"
        stroke-dasharray="${circ}" stroke-dashoffset="${circ * (1 - frac)}"/>
    </svg>
    <span class="ring-body"><b>${todayCount}</b><small>今日句数</small></span>`;
  const total = items.reduce((n, x) => n + x.v, 0);
  $('#week-summary').textContent = total ? `本周点亮 ${total} 句` : '从今天开始点亮';
}

function renderWordOfEpisode() {
  const vocab = data?.vocab ?? [];
  if (!vocab.length) {
    $('#woe-term').textContent = '—';
    $('#woe-plate').textContent = 'word';
    $('#woe-zh').textContent = '这一集还没有生词数据';
    $('#woe-example').textContent = '';
    return;
  }
  const pick = vocab[new Date().getDate() % vocab.length];
  $('#woe-term').textContent = pick.term;
  $('#woe-plate').textContent = pick.term;
  ($('.wotd-art') as HTMLElement).style.setProperty('--hue', hueOf(pick.term));
  $('#woe-zh').textContent = pick.zh ? `${pick.zh} · ${pick.definition}` : pick.definition;
  const bare = pick.term.replace(/^a /, '');
  const example = sentences.find((x) => x.en.toLowerCase().includes(bare.split(' ')[0]));
  $('#woe-example').innerHTML = example
    ? escapeHtml(example.en).replace(new RegExp(`(${bare.replace(/[.*+?^${'{}'}()|[\]\\]/g, '\\$&')})`, 'i'), '<mark>$1</mark>')
    : '';
  $('#woe-term').onclick = () => lookupWord(bare);
}

// ---------- boot ----------
const initialView = location.hash.replace('#/', '') as View;
if (['home', 'player', 'episodes', 'wordbook'].includes(initialView)) showView(initialView);
window.addEventListener('hashchange', () => {
  const v = location.hash.replace('#/', '') as View;
  if (['home', 'player', 'episodes', 'wordbook'].includes(v) && v !== currentView) showView(v);
});
renderGreeting();
renderWeek();
renderHud();
renderStreak();
renderWordbook();
updateProgressLabel();
fetch('data/episodes.json')
  .then((r) => r.json())
  .then((catalogJson: { episodes: EpisodeMeta[] }) => {
    catalog = catalogJson.episodes;
    const start =
      catalog.find((e) => e.id === progress.lastEpisode) ??
      catalog.find((e) => e.status === 'ready') ??
      catalog[0];
    renderSceneChips();
    renderEpisodeList();
    if (start) void loadEpisode(start);
  })
  .catch(() => toast('剧集目录加载失败'));
