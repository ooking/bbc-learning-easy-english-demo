# 听语 Listening Atlas · BBC Learning Easy English 双语精听

把 BBC Learning Easy English 的全部播客做成一个双语精听网站。
多课程双语精听：课程库按 A1–C1 级别排列（24 门课程全部上线：Spotlight English、
VOA Let's Learn English、Daily Easy English Expression、BBC Learning Easy English /
Stories / English in a Minute / The English We Speak / 6 Minute English /
Learning English from the News、EnglishPod、Easy Stories in English、
English Learning for Curious Minds、ListenLeap 日常用语 6 门：US Family
Parent-Child English、Business English 900、US Elementary English 1A/1B/2A/2B、IELTS 6 门：IELTS Speaking for Success、IELTS Energy English 7+、IELTS Podcast、IELTS with Fiona、IELTS in the Sun、My IELTS Classroom），暖纸色、衬线标题、大圆角卡片、陶土/赭石/鼠尾草配色、深浅双主题，
逐句双语对照、单句循环、点词翻译、XP/等级进度，移动端有底部导航栏。

**在线地址**：https://ooking.github.io/bbc-learning-easy-english-demo/

## 数据来源与版权

- 剧集目录来自 BBC 官方播客 RSS：
  `https://podcasts.files.bbci.co.uk/p0hsrwv5.rss`
  （即 https://www.bbc.co.uk/programmes/p0hsrwv5/episodes/downloads 的数据源）
- **MP3 不下载、不转存、不进仓库**，播放时直链 BBC CDN
  （`downloads.bbc.co.uk` / `open.live.bbc.co.uk`，均带 CORS，可做音频可视化）。
- 已生成精听的剧集，英文稿来自 BBC Learning English 官方 transcript 页，
  中文翻译为本站自译，页面内保留 BBC 原页与官方 transcript 链接。
  音频与英文稿版权归 BBC 所有；本站为个人学习用途，非商业。
  如 BBC 要求下架，请联系仓库维护者，将立即移除对应内容。
- Spotlight English（A1）：目录来自 Spreaker 官方 RSS，英文稿来自
  spotlightenglish.com 节目页官方 transcript，中文翻译为本站自译；
  MP3 不下载、不转存、不进仓库；Spreaker 国内不可达，播放默认走
  ListenLeap 镜像 CDN（static.listenleap.com），失败回退 Spreaker 直链。音频与英文稿
  版权归 Spotlight 所有；个人学习用途，非商业，如要求下架将立即移除。
- 新增 4 门（Daily Easy English Expression / EnglishPod / Easy Stories in English /
  English Learning for Curious Minds）：MP3 不下载、不转存、不进仓库，播放默认走
  ListenLeap 镜像 CDN（static.listenleap.com），失败回退官方直链。英文稿优先官方
  transcript（Easy Stories、Curious Minds），无官方稿的（Coach Shane、EnglishPod）
  为语音识别转写加人工校对；中文翻译为本站自译。音频与原文版权归各出品方所有
  （EnglishPod © Praxis Language Ltd.）；个人学习用途，非商业，如要求下架将立即移除。
- ListenLeap「日常用语」6 门（US Family Parent-Child English 8000 Sentences、
  Business English 900 Sentences、US Elementary School English 1A/1B/2A/2B）：
  句子操练/分级读本教材音频，无公开 RSS，目录与音频来自 ListenLeap 公开接口，
  MP3 不下载、不转存、不进仓库，播放走 ListenLeap 镜像 CDN
  （static.listenleap.com）。英文稿来自 ListenLeap ASR 字幕 JSON 并经人工校对，
  中文翻译为本站自译（参考字幕自带译文并逐句修订）。音频与原文版权归各出品方
  所有；个人学习用途，非商业，如要求下架将立即移除。
- IELTS 6 门（IELTS Speaking for Success / IELTS Energy English 7+ / IELTS Podcast /
  IELTS with Fiona / IELTS in the Sun / My IELTS Classroom，均为音频播客）：
  目录与音频来自 ListenLeap 公开接口，MP3 不下载、不转存、不进仓库，播放默认走
  ListenLeap 镜像 CDN（static.listenleap.com），失败回退官方直链。英文稿来自
  ListenLeap ASR 字幕 JSON 并经人工校对，中文翻译为本站自译。音频与原文版权归
  各出品方所有；个人学习用途，非商业，如要求下架将立即移除。
- Learning English Stories 已扩至 ListenLeap 全集 92 集（Classic Stories 78、
  Our Stories 5、Christmas Stories 4、Alice in Wonderland 5）。

## 当前状态

- 目录：全部 132 集（2024-04 至今），均可直链播放。
- 双语精听（逐句翻译 + Whisper 时间轴对齐）：先做 1 集测试
  ——2026-12-11《Talking about organising》，97 句。
- 其余剧集在选集面板里标「可播放 · 待生成」，生成管线见下。

## 功能

- 🌙 深浅双主题（默认深色暖纸夜空），Fraunces 衬线标题，移动端底部导航 + 底部弹出查词面板。
- 🔁 单句循环（∞/3/5/10 次）、句间停顿、0.75×/1×/1.25× 变速。
- 📚 课程库（A1–C1）→ 课程页（筛选/随便听听）→ 精听页（字幕舞台为核心，逐句对照与本集生词折叠抽屉）。
- 🔤 点任意单词查中文翻译 + 音标 + 英文释义（MyMemory + dictionaryapi.dev），
  可发音、加入生词本（localStorage）。
- 🏆 XP、等级、连续天数、本周柱状、每集完成进度，全部存 localStorage。
- ⌨️ 空格播放/暂停，←/→ 上/下一句，L 循环本句，R 重播本句。

## 定期更新

GitHub Actions 每周六 02:00 UTC（北京时间周六 10:00，BBC 周五更新后）
自动运行 `scripts/fetch-episodes.mjs` 与 `scripts/fetch-spotlight.mjs`
抓取 RSS 更新目录，有变化则提交并重新部署。新集先以骨架收录，
双语逐句需人工对齐翻译后才标 ready。
push 到 main 也会自动构建部署到 GitHub Pages。

## 生成新一集的双语精听

```bash
# 1. 抓官方 transcript，生成骨架（句子 + 生词 + 直链 MP3）
node scripts/fetch-episodes.mjs --only=261204

# 2. Whisper 对齐时间轴（MP3 只在本地临时读取，不提交）
python3 -m venv .venv && .venv/bin/pip install faster-whisper numpy
.venv/bin/python scripts/align.py public/data/episodes/261204.json --download

# 3. 给每句补 zh 中文翻译、生词补 zh，把 status 改为 "ready"
# 4. 刷新目录状态并构建
node scripts/fetch-episodes.mjs
npm run build
```

批量抓全部 transcript 骨架：`npm run fetch:transcripts`
（118 集有官方 transcript 页；其余 14 集只有 RSS 音频。）

## 开发

```bash
npm install
npm run dev      # 本地开发
npm run build    # 构建到 dist/（构建产物也提交进仓库）
npm run fetch    # 更新剧集目录
```

技术栈：Vite + TypeScript，零运行时框架依赖（JS 约 13KB）。
无后端，纯静态，部署在 GitHub Pages。
