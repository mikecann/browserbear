// Threadbear's "Open in Chrome ›" menu on a link: the user's own Chrome
// windows by profile (panelChromeWindows), and the link opened as a new tab in
// the one picked (panelChromeOpen). Neither belongs to a thread.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { startBear } from './harness.mjs';
import { line, lineReader } from '../service/wire.mjs';

const GLOBE = 'data:image/png;base64,Z2xvYmU=';
const window = (windowId, focusedAt, url) => ({
  windowId, focused: false, incognito: false, minimized: false, focusedAt,
  tabs: [{ title: `Tab in ${windowId}`, url, active: true, icon: new URL(url).origin }],
});

async function setup(t) {
  const ctlLog = path.join('/tmp', `bb-ctl-${process.pid}-${Date.now()}.log`);
  t.after(() => fs.rmSync(ctlLog, { force: true }));
  const asked = []; // [instance, op, args]
  const answer = (instance, op, args) => {
    asked.push([instance, op, args]);
    if (op === 'windows') return { windows: [window(11, 1_000, 'https://one.example/a'), window(12, null, 'https://two.example/b')], icons: { 'https://one.example': GLOBE, 'https://two.example': GLOBE } };
    if (op === 'tabs') return [];
    return true;
  };
  const bear = await startBear(t, ({ op, args }) => answer('inst-1', op, args), {
    // Chrome's Profiles menu, where the second profile's name comes from.
    FAKE_MENU: 'Other (example.org)=other@example.org',
    FAKE_CTL_LOG: ctlLog,
  });
  // More extensions, straight on the service's socket as the fake Chrome's do.
  const extension = (hello, onOp) => new Promise((resolve) => {
    const sock = net.connect(path.join(bear.home, 'browserbear.sock'), () => { sock.write(line({ type: 'hello', version: 'test', ...hello })); resolve(); });
    sock.on('data', lineReader(async (msg) => {
      if (msg.id === undefined) return;
      try { sock.write(line({ id: msg.id, ok: true, result: await onOp(msg.op, msg.args) })); }
      catch (e) { sock.write(line({ id: msg.id, ok: false, error: e.message })); }
    }));
    t.after(() => sock.destroy());
  });
  await extension({ instance: 'inst-2', email: 'other@example.org' }, (op, args) => {
    asked.push(['inst-2', op, args]);
    if (op === 'windows') return { windows: [{ ...window(21, 5_000, 'https://three.example/c'), focused: true }], icons: { 'https://three.example': GLOBE } };
    if (op === 'tabs') return [];
    return op === 'openInWindow' ? { tabId: 99, windowId: args.windowId } : true;
  });
  // A second copy of BrowserBear in the first profile: same account.
  await extension({ instance: 'inst-1b', email: 'me@example.com' }, (op, args) => answer('inst-1b', op, args));
  // An extension from before the op.
  await extension({ instance: 'inst-old', email: 'old@example.net', name: 'Old' }, (op) => {
    if (op === 'tabs') return [];
    throw new Error(`unknown op ${op}`);
  });
  await extension({ instance: 'agent-chrome', email: null, name: 'agent', browser: 'Helium' }, (op, args) => answer('agent-chrome', op, args));
  for (let i = 0; i < 100 && JSON.parse(await bear.browserbear('status')).profiles.length < 5; i++) await new Promise((r) => setTimeout(r, 20));

  // No thread: the menu is on any link in Threadbear.
  const rpc = (cmd, args = {}) => new Promise((resolve, reject) => {
    const conn = net.createConnection(path.join(bear.home, 'browserbear.sock'));
    let buffer = '';
    conn.on('connect', () => conn.write(JSON.stringify({ id: 1, cmd, args }) + '\n'));
    conn.on('data', (d) => { buffer += d; if (buffer.includes('\n')) { conn.end(); const m = JSON.parse(buffer.split('\n')[0]); m.ok ? resolve(m.result) : reject(new Error(m.error)); } });
    conn.on('error', reject);
  });
  const menuAsks = () => (fs.existsSync(ctlLog) ? fs.readFileSync(ctlLog, 'utf8').split('\n').filter((l) => l.startsWith('menu')).length : 0);
  return { ...bear, rpc, asked, menuAsks };
}

test("lists the user's Chrome windows by profile, last focused first, once per profile", async (t) => {
  const b = await setup(t);
  const started = performance.now();
  const result = await b.rpc('panelChromeWindows');
  t.diagnostic(`panelChromeWindows took ${(performance.now() - started).toFixed(1)} ms with fakes`);
  assert.deepEqual(result.windows.map((w) => [w.profile.id, w.windowId]), [['inst-2', 21], ['inst-1', 11], ['inst-1', 12]]);
  assert.deepEqual(result.windows[1].profile, { id: 'inst-1', name: 'Work', email: 'me@example.com' });
  assert.deepEqual(result.windows[0].tabs, [{ title: 'Tab in 21', url: 'https://three.example/c', active: true, icon: 'https://three.example' }]);
  assert.equal(result.windows[0].focused, true);
  assert.deepEqual(Object.keys(result.icons).sort(), ['https://one.example', 'https://three.example', 'https://two.example']);
  assert.ok(!b.asked.some(([who, op]) => who === 'agent-chrome' && op === 'windows'), "the agents' browser isn't asked");
});

test("a profile with no name gets one from Chrome's Profiles menu, asked once a minute at most", async (t) => {
  const b = await setup(t);
  let other;
  for (let i = 0; i < 100; i++) {
    other = (await b.rpc('panelChromeWindows')).windows.find((w) => w.profile.id === 'inst-2').profile;
    if (other.name) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.deepEqual(other, { id: 'inst-2', name: 'Other (example.org)', email: 'other@example.org' });
  assert.equal(b.menuAsks(), 1);
});

test('opens a link in the window picked, and only an http(s) link in a connected profile of the user', async (t) => {
  const b = await setup(t);
  // Agent-only mode keeps agents out of the user's Chrome, not Threadbear's menu.
  fs.writeFileSync(path.join(b.home, 'agent-only'), '');
  assert.deepEqual(await b.rpc('panelChromeOpen', { profile: 'inst-2', windowId: 21, url: 'https://example.com/x' }), {});
  assert.deepEqual(b.asked.filter(([, op]) => op === 'openInWindow'), [['inst-2', 'openInWindow', { windowId: 21, url: 'https://example.com/x' }]]);
  await assert.rejects(b.rpc('panelChromeOpen', { profile: 'inst-2', windowId: 21, url: 'javascript:alert(1)' }), /http and https/);
  await assert.rejects(b.rpc('panelChromeOpen', { profile: 'inst-2', windowId: 21, url: 'file:///etc/passwd' }), /http and https/);
  await assert.rejects(b.rpc('panelChromeOpen', { profile: 'nope', windowId: 21, url: 'https://example.com/' }), /not connected/);
  await assert.rejects(b.rpc('panelChromeOpen', { profile: 'agent-chrome', windowId: 21, url: 'https://example.com/' }), /not connected/);
  await assert.rejects(b.rpc('panelChromeOpen', { profile: 'inst-2', url: 'https://example.com/' }), /which window/);
  assert.equal(b.asked.filter(([, op]) => op === 'openInWindow').length, 1);
});
