// 在已登录小宇宙的浏览器里运行：打开 https://www.xiaoyuzhoufm.com 任意页面，
// 按 F12 打开控制台，粘贴本文件全部内容回车。会下载 xyz-episodes.json，
// 把这个文件发给 Wally 即可。Token 只在本机浏览器内使用，不会外发。
(async () => {
  const pid = '698849233d3f4318c5193955'; // RealEasyEnglish
  const token = document.cookie.match(/x-jike-access-token=([^;]+)/)?.[1];
  if (!token) { console.error('没找到登录 token，请确认已在 xiaoyuzhoufm.com 登录'); return; }
  const headers = {
    'Content-Type': 'application/json',
    'x-jike-access-token': decodeURIComponent(token),
    'x-jike-device-id': crypto.randomUUID(),
  };
  const out = [];
  let loadMoreKey = undefined;
  for (let page = 0; page < 30; page++) {
    const res = await fetch('https://api.xiaoyuzhoufm.com/v1/episode/list', {
      method: 'POST', headers,
      body: JSON.stringify({ pid, order: 'desc', loadMoreKey }),
    });
    const json = await res.json();
    const eps = Array.isArray(json.data) ? json.data : [];
    if (!eps.length) break;
    for (const e of eps) {
      const url = e.media?.source?.url
        ?? (e.mediaKey ? `https://media.xyzcdn.net/${e.mediaKey}` : null);
      out.push({ title: e.title, eid: e.eid, duration: e.duration, url });
    }
    loadMoreKey = json.loadMoreKey;
    console.log(`第 ${page + 1} 页，累计 ${out.length} / ${json.total} 集`);
    if (!loadMoreKey || out.length >= json.total) break;
  }
  const blob = new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'xyz-episodes.json';
  a.click();
  console.log(`完成：共 ${out.length} 集，已下载 xyz-episodes.json`);
})();
