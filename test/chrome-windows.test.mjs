// The extension's side of Threadbear's "Open in Chrome ›" menu, in a real
// (headless) Chrome: windows() lists the user's windows with their tabs' icons
// from Chrome's favicon cache, and openInWindow() opens a link in one.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CFT, extensionInChrome } from './harness.mjs';

// A red 1x1 PNG, served as the page's icon so Chrome has one cached.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

async function site(t) {
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.end(PNG);
    res.setHeader('content-type', 'text/html');
    res.end(`<title>Page ${req.url}</title><link rel="icon" href="/favicon.ico"><p>hi</p>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("windows() lists the user's windows and tabs with icons, not BrowserBear's own", { skip: !CFT }, async (t) => {
  const inWorker = await extensionInChrome(t);
  const origin = await site(t);
  const result = await inWorker(`(async () => {
    const loaded = (tabId) => new Promise((resolve) => {
      const check = (id, change, tab) => { if (id === tabId && tab.status === 'complete' && tab.favIconUrl) { chrome.tabs.onUpdated.removeListener(check); resolve(); } };
      chrome.tabs.onUpdated.addListener(check);
    });
    const other = await chrome.windows.create({ url: 'about:blank' });
    const mine = await chrome.windows.create({ url: ${JSON.stringify(origin + '/a')} });
    await loaded(mine.tabs[0].id);
    await chrome.tabs.create({ windowId: mine.id, url: 'about:blank', active: false });
    const bear = await chrome.windows.create({ url: 'about:blank' });
    await chrome.storage.session.set({ bearWindow: bear.id });
    // You were in another window, then this one. Set by hand: headless Chrome
    // calls every window focused and its focus events come and go, so the
    // listener's side is left to real Chrome.
    await new Promise((r) => setTimeout(r, 500));
    await chrome.storage.session.set({ focusedAt: { [other.id]: 1000, [mine.id]: 2000 } });

    const first = Date.now();
    const listed = await ops.windows();
    const cold = Date.now() - first;
    const again = Date.now();
    await ops.windows();
    return { mine: mine.id, other: other.id, bear: bear.id, listed, cold, warm: Date.now() - again };
  })()`);
  t.diagnostic(`windows() took ${result.cold} ms, then ${result.warm} ms with the icon cached`);
  const ids = result.listed.windows.map((w) => w.windowId);
  assert.ok(ids.includes(result.mine));
  assert.ok(!ids.includes(result.bear), "BrowserBear's own window is left out");
  const w = result.listed.windows.find((x) => x.windowId === result.mine);
  assert.deepEqual(w.tabs.map((x) => [x.title, x.url, x.icon]), [['Page /a', `${origin}/a`, origin], ['about:blank', 'about:blank', null]]);
  assert.equal(w.minimized, false);
  assert.equal(w.incognito, false);
  assert.match(result.listed.icons[origin], /^data:image\/png;base64,/);
  const other = result.listed.windows.find((x) => x.windowId === result.other);
  assert.deepEqual([w.focusedAt, other.focusedAt], [2000, 1000]);
  for (const x of result.listed.windows) assert.ok(x.focusedAt === null || typeof x.focusedAt === 'number');
});

test('openInWindow() opens a web link as the front tab of the window picked, and nothing else', { skip: !CFT }, async (t) => {
  const inWorker = await extensionInChrome(t);
  const origin = await site(t);
  const result = await inWorker(`(async () => {
    const win = await chrome.windows.create({ url: 'about:blank' });
    const opened = await ops.openInWindow({ windowId: win.id, url: ${JSON.stringify(origin + '/b')} });
    const tab = await chrome.tabs.get(opened.tabId);
    const refused = await Promise.all(['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'nonsense'].map((url) =>
      ops.openInWindow({ windowId: win.id, url }).then(() => 'opened', (e) => e.message)));
    return { win: win.id, opened, tab: { windowId: tab.windowId, active: tab.active, url: tab.pendingUrl || tab.url }, refused,
      count: (await chrome.tabs.query({ windowId: win.id })).length };
  })()`);
  assert.deepEqual(result.opened.windowId, result.win);
  assert.deepEqual(result.tab, { windowId: result.win, active: true, url: `${origin}/b` });
  for (const r of result.refused) assert.match(r, /only http and https/);
  assert.equal(result.count, 2);
});
