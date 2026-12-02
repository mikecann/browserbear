// Chrome cutting the debugger off as it attaches (canceled_by_user), which it
// does to every BrowserBear session while its "started debugging this browser"
// bar can't stay up. A second copy of BrowserBear named the same (the Web
// Store's 0.3.8 in another profile) did that for as long as it was debugging a
// tab of its own (Zoho, 17 Nov 2026; every read for an hour, 2 Dec 2026). The
// extension then answers "Debugger is not attached" until the bar stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { root, startBear } from './harness.mjs';
import { encodeNative, nativeReader } from '../service/wire.mjs';

const tab = { tabId: 9, url: 'https://campaigns.example/', title: 'Campaigns', active: true };

function fakePage(cutOffFor) {
  let until = null;
  let bear;
  const onOp = ({ op, args }) => {
    if (op === 'tabs') return [tab];
    if (op === 'open') {
      until = Date.now() + cutOffFor;
      return tab;
    }
    if (op === 'cdp' || op === 'frames') {
      if (until === null) until = Date.now() + cutOffFor;
      if (Date.now() < until) {
        bear.fromExtension({ type: 'event', event: 'detached', tabId: 9, reason: 'canceled_by_user' });
        throw new Error('Debugger is not attached to the tab with id: 9.');
      }
      if (op === 'frames') return [];
      if (args.method === 'Runtime.evaluate') {
        const x = args.params.expression;
        return { result: { value: x.includes('readyState') ? 'complete' : x.includes('visibilityState') ? 'visible' : x.includes('innerText') ? 'Campaign text' : true } };
      }
      if (args.method === 'Accessibility.getFullAXTree') return { nodes: [] };
      if (args.method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (args.method === 'DOM.querySelectorAll') return { nodeIds: [] };
      return {};
    }
    return true;
  };
  return { onOp, set: (b) => (bear = b) };
}

test('open and read wait out a short cut-off instead of failing', async (t) => {
  const page = fakePage(2_000);
  const bear = await startBear(t, page.onOp);
  page.set(bear);
  assert.equal(await bear.browserbear('open', 'https://campaigns.example/', '--profile', 'Work', '--id'), '9');
});

test("snap doesn't take a cut-off as a page with no frames", async (t) => {
  const page = fakePage(60_000);
  const bear = await startBear(t, page.onOp, { BROWSERBEAR_CUT_OFF_WAIT_MS: '1000' });
  page.set(bear);
  await assert.rejects(bear.browserbear('snap', '9'), /kept cutting BrowserBear's debugger off from tab 9/);
});

test('a cut-off that lasts is named, and open --id still prints only the id', async (t) => {
  const page = fakePage(60_000);
  const bear = await startBear(t, page.onOp, { BROWSERBEAR_CUT_OFF_WAIT_MS: '3000' });
  page.set(bear);
  const started = Date.now();
  const e = await bear.browserbear('open', 'https://campaigns.example/', '--profile', 'Work', '--id').then(() => null, (err) => err);
  assert.ok(e, 'open should fail');
  assert.equal(e.stdout, '9\n');
  assert.match(e.stderr, /opened tab 9 in Work.*couldn't look at it yet: Chrome kept cutting BrowserBear's debugger off from tab 9.*canceled_by_user/);
  // One wait, not one for each look open makes.
  assert.ok(Date.now() - started < 8_000, `took ${Date.now() - started} ms`);
  // Straight after giving up, the next command doesn't wait it all out again.
  const again = Date.now();
  await assert.rejects(bear.browserbear('read', '9'), /kept cutting BrowserBear's debugger off from tab 9/);
  assert.ok(Date.now() - again < 1_400, `read took ${Date.now() - again} ms`);
});

// One of the user's own windows with the New Tab page in front cut off every
// attach in its profile until another of its tabs was brought forward (2 Dec 2026).
test('a cut-off names a window with the New Tab page in front, and how to clear it', async (t) => {
  const page = fakePage(60_000);
  const userTabs = [
    tab,
    { tabId: 20, windowId: 7, url: 'https://mail.example/', title: 'Inbox', active: false },
    { tabId: 21, windowId: 7, url: 'https://docs.example/', title: 'Quarterly plan', active: false },
    { tabId: 22, windowId: 7, url: 'chrome://newtab/', title: 'New Tab', active: true },
  ];
  const onOp = (msg) => (msg.op === 'tabs' ? userTabs : page.onOp(msg));
  const bear = await startBear(t, onOp, { BROWSERBEAR_CUT_OFF_WAIT_MS: '1000' });
  page.set(bear);
  const e = await bear.browserbear('read', '9').then(() => null, (err) => err.stderr || err.message);
  assert.match(e, /kept cutting BrowserBear's debugger off from tab 9/);
  assert.match(e, /New Tab page \(chrome:\/\/newtab\/\) as its tab in front: window 7 in .*its other tabs: "Inbox", "Quarterly plan"/);
  assert.match(e, /Switch that window to any of its other tabs/);
  assert.doesNotMatch(e, /second BrowserBear/);
});

// Another profile's copy of the extension, into the same service.
function addHost(t, env, hello) {
  const host = spawn(process.execPath, [path.join(root, 'host', 'browserbear-host.mjs'), 'chrome-extension://y/'], { env });
  host.stdout.on('data', nativeReader((msg) => {
    if (msg.type) return;
    host.stdin.write(encodeNative({ id: msg.id, ok: true, result: msg.op === 'tabs' ? [] : true }));
  }));
  host.stdin.write(encodeNative({ type: 'hello', ...hello }));
  t.after(() => host.kill());
}

async function withOtherCopy(t, mine) {
  const page = fakePage(60_000);
  const bear = await startBear(t, page.onOp, { BROWSERBEAR_CUT_OFF_WAIT_MS: '1000' });
  page.set(bear);
  bear.fromExtension({ type: 'hello', instance: 'inst-1', email: 'me@example.com', ...mine });
  addHost(t, bear.env, { instance: 'inst-store', email: 'studio@example.com', version: '0.3.8' });
  for (let i = 0; i < 50 && !(await bear.browserbear('status')).includes('studio@example.com'); i++) await new Promise((r) => setTimeout(r, 100));
  return bear;
}

// The other copy's hello has no id (0.3.8 didn't send one): its host fills it
// in from the origin Chrome started it with (chrome-extension://y/).
test("a cut-off names the other copy of BrowserBear that has the same name, and what to do", async (t) => {
  const bear = await withOtherCopy(t, { version: '0.3.13', extensionId: 'iljcldkflmlnmfhbllafbbfnchhoccok' });
  const e = await bear.browserbear('read', '9').then(() => null, (err) => err.stderr || err.message);
  assert.match(e, /kept cutting BrowserBear's debugger off from tab 9/);
  assert.match(e, /Another copy of BrowserBear is running in this Chrome \(0\.3\.8 in studio@example\.com\)/);
  assert.match(e, /Run browserbear reload: the unpacked copy then has a name of its own/);
  assert.match(e, /remove the Web Store.s copy at chrome:\/\/extensions in studio@example\.com and load the unpacked one there/);
  assert.match(await bear.browserbear('profiles'), /Different copies of BrowserBear with the same name: .*0\.3\.13.*0\.3\.8 in studio@example\.com/);
});

test('the same extension at two versions (one profile updated before the other) is no clash', async (t) => {
  const bear = await withOtherCopy(t, { version: '0.3.15', extensionId: 'y', extensionName: 'BrowserBear' });
  const e = await bear.browserbear('read', '9').then(() => null, (err) => err.stderr || err.message);
  assert.doesNotMatch(e, /Another copy/);
  assert.doesNotMatch(await bear.browserbear('profiles'), /Different copies/);
});

test("an unpacked copy with a name of its own doesn't clash with the store's", async (t) => {
  const bear = await withOtherCopy(t, { version: '0.3.15', extensionId: 'iljcldkflmlnmfhbllafbbfnchhoccok', extensionName: 'BrowserBear (unpacked)' });
  const e = await bear.browserbear('read', '9').then(() => null, (err) => err.stderr || err.message);
  assert.match(e, /kept cutting BrowserBear's debugger off from tab 9/);
  assert.doesNotMatch(e, /Another copy/);
  assert.match(e, /second BrowserBear/);
  assert.doesNotMatch(await bear.browserbear('profiles'), /Different copies/);
});

// Checked in headed Chrome for Testing 146 (headless shows no bar, so no
// clash): an unpacked copy with the store's name was cut off with
// canceled_by_user the moment it attached while the other was attached; with
// a name of its own both stayed attached.
test("the unpacked copy's name isn't the Web Store's", async () => {
  const fs = await import('node:fs');
  const unpacked = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8')).name;
  assert.notEqual(unpacked, 'BrowserBear');
  assert.match(fs.readFileSync(path.join(root, 'scripts', 'package.sh'), 'utf8'), /m\.name = "BrowserBear"/);
});
