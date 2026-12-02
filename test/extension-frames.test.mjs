// The real extension, loaded in Chrome for Testing (branded Chrome won't load
// unpacked extensions from the command line) next to test/nosy-extension, a
// stand-in for 1Password's inline menu. Its ops are called straight from its
// service worker, so this is chrome.debugger itself refusing the tab, as it
// did on passport.service.gov.uk (30 Oct). Skipped without Playwright's
// Chromium.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { CFT, extensionInChrome, root } from './harness.mjs';

test("another extension's frame doesn't lock BrowserBear out of the tab", { skip: !CFT && 'no Chrome for Testing' }, async (t) => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    // The svg is part of the test: chrome.dom's shadow root call throws on one,
    // which once lost the whole scan for the frame (BTC Markets' sign-in, 1 Nov).
    res.end('<title>Address</title><svg></svg><input id="line1">');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;

  const inWorker = await extensionInChrome(t, [path.join(root, 'test', 'nosy-extension')]);
  const openTab = (u) => inWorker(`chrome.tabs.create({ url: ${JSON.stringify(u)} }).then((t) => new Promise((r) => setTimeout(() => r(t.id), 2000)))`);
  // These tabs are in a window of the test's own, so the service's word that
  // the agent may clear frames in them ('clear', a claimed tab) is given here.
  const cdp = (tabId, expression, frames = 'clear') =>
    inWorker(`ops.cdp({ tabId: ${tabId}, method: 'Runtime.evaluate', params: { expression: ${JSON.stringify(expression)}, returnByValue: true }, frames: ${JSON.stringify(frames)} }).then((r) => r.result.value)`);

  // The menu turns up while BrowserBear is attached: Chrome cuts it off.
  // Whichever command that lands on, the tab works again straight after.
  const tab = await openTab(url);
  assert.equal(await cdp(tab, 'document.title'), 'Address');
  await cdp(tab, "document.querySelector('#line1').focus()").catch((e) => assert.match(e.message, /another extension's frame .* snap to see/));
  await new Promise((r) => setTimeout(r, 1000));
  const fill = () => cdp(tab, "document.querySelector('#line1').value = '35 Keel Retreat'");
  await fill().catch((e) => {
    assert.match(e.message, /another extension's frame/);
    return fill();
  });
  assert.equal(await cdp(tab, "document.querySelector('#line1').value"), '35 Keel Retreat');

  // The menu is already up before BrowserBear first attaches: refused, then let in.
  const tab2 = await openTab(`${url}?now`);
  assert.equal(await cdp(tab2, 'document.title'), 'Address');

  // The frame's src says about:blank, and it has moved itself to its extension's
  // page (1Password's sign-on frame on auth.convex.dev, 2 Nov).
  const tab3 = await openTab(`${url}?hidden`);
  assert.equal(await cdp(tab3, 'document.title'), 'Address');

  // A tab that's the user's to work in keeps the frame: it may be a prompt
  // they're answering (1Password's passkey prompt in Mike's Stripe tab, 2 Dec
  // 2026). Handed to them ('keep'), or theirs with no word from the service (null).
  const nosyFrame = `chrome.scripting.executeScript({ target: { tabId: TAB }, func: () => { const f = [...document.querySelectorAll('nosy-menu')].map((e) => chrome.dom.openOrClosedShadowRoot(e)).find(Boolean)?.querySelector('iframe'); return f ? f.src + ' ' + getComputedStyle(f).display : 'none'; } }).then(([r]) => r.result)`;
  // A window of the user's own, not BrowserBear's, where tabs.create may put them.
  const userTab = (u) => inWorker(`chrome.windows.create({ url: ${JSON.stringify(u)} }).then((w) => new Promise((r) => setTimeout(() => r(w.tabs[0].id), 2000)))`);
  for (const frames of ['keep', null]) {
    const mine = await userTab(`${url}?now`);
    await assert.rejects(cdp(mine, 'document.title', frames), (e) => {
      assert.match(e.message, /another extension's frame \([a-p]{32}\) is open in tab \d+, which is the user's to work in: .*a passkey.*leaves it alone/);
      return true;
    });
    assert.match(await inWorker(nosyFrame.replace('TAB', mine)), /^chrome-extension:\/\/[a-p]{32}\/menu\.html (?!none)/, `the frame is left as it was (frames: ${frames})`);
  }
  // With no word, one in BrowserBear's own window is the agent's: cleared.
  const agents = await userTab(`${url}?now`);
  await inWorker(`chrome.tabs.get(${agents}).then((t) => chrome.storage.session.set({ bearWindow: t.windowId }))`);
  assert.equal(await cdp(agents, 'document.title', null), 'Address');
  assert.match(await inWorker(nosyFrame.replace('TAB', agents)), /^about:blank none$/);
  // Until it's handed over.
  const handedTab = await inWorker(`chrome.storage.session.get('bearWindow').then(({ bearWindow }) => chrome.tabs.create({ windowId: bearWindow, url: ${JSON.stringify(`${url}?now`)} })).then((t) => new Promise((r) => setTimeout(() => r(t.id), 2000)))`);
  await inWorker(`chrome.storage.session.set({ handedOff: [${handedTab}] })`);
  await assert.rejects(cdp(handedTab, 'document.title', null), /which is the user's to work in/);
});
