// 诊断版：在已登录 xiaoyuzhoufm.com 的页面控制台粘贴运行，
// 把控制台输出复制发给 Wally（不含 token）。
(async () => {
  const pid = '698849233d3f4318c5193955';
  const token = document.cookie.match(/x-jike-access-token=([^;]+)/)?.[1];
  const headers = {
    'Content-Type': 'application/json',
    'x-jike-access-token': decodeURIComponent(token),
    'x-jike-device-id': crypto.randomUUID(),
  };
  const call = async (body) => {
    const res = await fetch('https://api.xiaoyuzhoufm.com/v1/episode/list', {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    return res.json();
  };
  const j1 = await call({ pid, order: 'desc', limit: 50 });
  console.log('top keys:', Object.keys(j1));
  console.log('data keys:', j1.data && Object.keys(j1.data));
  console.log('loadMoreKey:', JSON.stringify(j1.data?.loadMoreKey ?? j1.loadMoreKey));
  const eps = j1.data?.data ?? [];
  console.log('page1 count:', eps.length, 'last:', eps.at(-1)?.title, eps.at(-1)?.pubDate, eps.at(-1)?.eid);
  // try paging with whatever loadMoreKey came back
  const key = j1.data?.loadMoreKey ?? j1.loadMoreKey;
  if (key) {
    const j2 = await call({ pid, order: 'desc', limit: 50, loadMoreKey: key });
    const eps2 = j2.data?.data ?? [];
    console.log('page2 count:', eps2.length, 'first:', eps2[0]?.title);
    console.log('page2 loadMoreKey:', JSON.stringify(j2.data?.loadMoreKey ?? j2.loadMoreKey));
  }
})();
