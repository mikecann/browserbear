// shot while another user has the Mac's screen (fast user switching, or the
// login window): Chrome draws none of this user's windows then, and
// Page.captureScreenshot waited 20 s for a frame and failed (28 Dec 2026).
// A copy of the page is pictured in the agents' browser instead. Both browsers
// are real here; BROWSERBEAR_CONSOLE names a file someone else owns.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CHROME, headlessChrome, root, startAgentBear, startBear } from './harness.mjs';
import { COPY_ORIGIN, DRAWS, copyNote, filesOf, onScreen } from '../service/page-copy.mjs';

const AWAY = { BROWSERBEAR_CONSOLE: '/dev/null' }; // root's
const skip = (!fs.existsSync(CHROME) && 'no Chrome') || (process.getuid() === 0 && 'root owns every file that could be someone else\'s');

const PAGE = `<!doctype html><title>Books</title>
<meta http-equiv="Content-Security-Policy" content="img-src 'self'; style-src 'unsafe-inline'">
<style>body{margin:0;font:16px sans-serif}header{position:fixed;inset:0 0 auto;height:50px;background:#123;color:#fff}section{padding:70px 20px 900px 200px}#box{height:120px;overflow:auto;border:1px solid}@media print{body{display:none}}</style>
<header>Header</header><section>
<input type="hidden" name="h" value="x"><input id="gone" style="display:none" value="not shown">
<input id="who"><input type="password" id="pw"><input type="checkbox" id="ok"><select id="pick"><option>One<option>Two</select><textarea id="notes"></textarea><br>
<canvas id="hidden" style="display:none"></canvas><canvas id="chart" width="200" height="90"></canvas><x-badge></x-badge><button>Save</button><button disabled>Not yet</button><iframe src="/frame" width="220" height="90"></iframe><iframe src="OTHER/other" width="120" height="40"></iframe><iframe src="OTHER/other" width="1" height="1"></iframe><img src="/dot.svg" width="40" height="40">
<div id="box"></div></section>
<script>
customElements.define('x-badge', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<style>b{color:purple;font-size:30px}</style><b>Badge</b><input id="in">'; this.shadowRoot.querySelector('input').value = 'inside'; } });
who.value = 'Typed <b>"name"</b>'; pw.value = 'hunter2-secret'; ok.checked = true; pick.selectedIndex = 1; notes.value = 'two\\nlines';
const g = chart.getContext('2d'); g.fillStyle = '#e44'; g.fillRect(10, 10, 60, 80); g.fillStyle = '#44e'; g.fillRect(90, 40, 60, 50);
for (let i = 0; i < 40; i++) box.append('Row ' + i, document.createElement('br'));
box.scrollTop = 200;
addEventListener('load', () => scrollTo(0, 30));
</script>`;

// From the same site, so what's typed, drawn and scrolled in it can be put back.
const FRAME = `<style>body{background:gold;margin:0;height:900px;padding-top:60px}</style>caf\u00e9 \u2713 a=3D <input id="in"><canvas id="c" width="60" height="30"></canvas>
<script>document.querySelector('input').value = 'typed in a frame'; const g = c.getContext('2d'); g.fillStyle = '#080'; g.fillRect(0, 0, 60, 30); addEventListener('load', () => scrollTo(0, 45));</script>`;

// The "user's Chrome": a real one with no frames, as it is off screen.
async function away(t, extraEnv = AWAY, { drawn = false } = {}) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (req.url === '/dot.svg') return res.writeHead(200, { 'content-type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle cx="4" cy="4" r="4" fill="green"/></svg>');
    if (req.url === '/frame') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(FRAME);
    if (req.url === '/other') return res.writeHead(200, { 'content-type': 'text/html' }).end('<style>html{overflow:hidden}</style>'); // blank: headless Chrome pictures another site's frame at the wrong scale
    // Signed in, or there's nothing to see: the copy has to come from this tab.
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'in=1' }).end(req.url === '/in' || /in=1/.test(req.headers.cookie) ? PAGE.replaceAll('OTHER', `http://localhost:${server.address().port}`) : 'Sign in');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = await headlessChrome(t);
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Emulation.setDeviceMetricsOverride', { width: 1000, height: 640, deviceScaleFactor: 2, mobile: false });
  const url = `http://127.0.0.1:${server.address().port}/in`;
  await page('Page.navigate', { url });
  for (let i = 0; i < 50 && (await page('Runtime.evaluate', { expression: 'document.readyState + scrollY' })).result.value !== 'complete30'; i++) await new Promise((r) => setTimeout(r, 100));
  const asked = [];
  const bear = await startAgentBear(t, ({ op, args }) => {
    if (op === 'tabs') return [{ tabId: 7, url, title: 'Books', active: true, agent: true, bear: true }];
    if (op !== 'cdp') return true;
    asked.push(args.method);
    if (args.params?.expression === DRAWS) return { result: { value: drawn } };
    if (args.method === 'Page.captureScreenshot' && !drawn) throw new Error('nothing to capture');
    return page(args.method, args.params);
  }, extraEnv);
  const shot = (...a) => promisify(execFile)(process.execPath, [path.join(root, 'cli.mjs'), 'shot', ...a], { env: bear.env });
  return { ...bear, page, asked, shot, hits: () => hits };
}

test('a page Chrome is not drawing is pictured from a copy, as it looks', { skip }, async (t) => {
  const b = await away(t);
  const file = path.join(b.home, 'copy.png');
  const before = b.hits();
  const { stdout, stderr } = await b.shot('7', file);
  assert.equal(stdout.trim(), file); // the path alone, as ever
  // The other site's frame can't be looked into. The tiny one isn't worth a word.
  assert.match(stderr, /in 1 embedded frame \(often another site's\) may be missing/);
  assert.doesNotMatch(stderr, /blank|at the top/);
  assert.ok(!b.asked.includes('Page.captureScreenshot'), 'waited on a screenshot that never comes');

  const real = (await b.page('Page.captureScreenshot', { format: 'png' })).data;
  const compare = `(async () => {
    const [a, b] = await Promise.all(${JSON.stringify([real, fs.readFileSync(file).toString('base64')])}.map(async (d) => {
      const i = await createImageBitmap(await (await fetch('data:image/png;base64,' + d)).blob());
      const c = new OffscreenCanvas(i.width, i.height).getContext('2d'); c.drawImage(i, 0, 0);
      return { w: i.width, h: i.height, d: c.getImageData(0, 0, i.width, i.height).data };
    }));
    let off = 0;
    if (a.d.length === b.d.length) for (let i = 0; i < a.d.length; i += 4) if (Math.abs(a.d[i] - b.d[i]) + Math.abs(a.d[i + 1] - b.d[i + 1]) + Math.abs(a.d[i + 2] - b.d[i + 2]) > 60) off++;
    return { a: [a.w, a.h], b: [b.w, b.h], off: off / (a.w * a.h) };
  })()`;
  const { result } = await b.page('Runtime.evaluate', { expression: compare, awaitPromise: true, returnByValue: true });
  assert.deepEqual(result.value.a, [2000, 1280]);
  assert.deepEqual(result.value.b, result.value.a);
  assert.ok(result.value.off < 0.001, `${(result.value.off * 100).toFixed(2)}% of it looks different`);

  // Nothing left behind: no copy on disk, no tab of it in the agents' browser,
  // and nothing asked of the site.
  assert.equal(b.hits(), before);
  assert.deepEqual(fs.readdirSync(path.join(b.home, 'out')).filter((f) => f.endsWith('.mhtml')), []);
  assert.equal(b.tabsFile().tabs.length, 0);
  assert.doesNotMatch(b.log(), /hunter2/);
  // And the user's page is as it was.
  assert.equal((await b.page('Runtime.evaluate', { expression: 'pw.value + box.scrollTop + document.images.length + frames[0].document.querySelector("input").value' })).result.value, 'hunter2-secret2001typed in a frame');
});

test('one that is drawn is captured as before, whoever has the screen', { skip }, async (t) => {
  const b = await away(t, AWAY, { drawn: true });
  await b.browserbear('shot', '7');
  assert.ok(b.asked.includes('Page.captureScreenshot'));
});

test('on screen, nothing extra is asked of the page', async (t) => {
  const methods = [];
  const { browserbear } = await startBear(t, ({ op, args }) => {
    if (op === 'tabs') return [{ tabId: 7, url: 'https://a.example/', title: 'A', active: true, agent: true }];
    if (op !== 'cdp') return true;
    methods.push(args.params?.expression === DRAWS ? 'DRAWS' : args.method);
    if (args.method === 'Page.captureScreenshot') return { data: 'aGk=' };
    return { result: { value: 'visible' } };
  });
  await browserbear('shot', '7');
  assert.ok(methods.includes('Page.captureScreenshot'));
  assert.ok(!methods.includes('DRAWS'));
});

test('a tab is pictured once at a time, and one that fails holds nothing up', async (t) => {
  let now = 0, most = 0, asked = 0;
  const { browserbear } = await startBear(t, async ({ op, args }) => {
    if (op === 'tabs') return [7, 8].map((tabId) => ({ tabId, url: 'https://a.example/', title: 'A', active: true, agent: true }));
    if (op !== 'cdp') return true;
    if (args.method !== 'Page.captureScreenshot') return { result: { value: 'visible' } };
    most = Math.max(most, ++now);
    const first = !asked++;
    await new Promise((r) => setTimeout(r, 200));
    now--;
    if (first) throw new Error('no picture');
    return { data: 'aGk=' };
  });
  const shots = await Promise.allSettled([1, 2, 3].map(() => browserbear('shot', '7')));
  assert.equal(most, 1);
  assert.deepEqual(shots.map((s) => s.status).sort(), ['fulfilled', 'fulfilled', 'rejected']);
});

test('whose screen it is, and what the note says is missing', () => {
  const uid = process.getuid();
  assert.equal(onScreen({ file: '/dev/null', mac: true, uid: 0 }), true);
  assert.equal(onScreen({ file: '/dev/null', mac: true, uid: uid + 1 }), false);
  assert.equal(onScreen({ file: '/nowhere', mac: true, uid }), true); // can't tell: as before
  assert.equal(onScreen({ file: '/dev/null', mac: false, uid: uid + 1 }), true);
  assert.doesNotMatch(copyNote({ canvases: 0, fields: 0, scrolls: 0 }), /blank|missing/);
  assert.match(copyNote({ canvases: 2, fields: 1, scrolls: 0 }), /2 canvases .* blank, and what's typed/);
  assert.match(copyNote({ canvases: 0, fields: 0, scrolls: 0, frames: 2 }), /in 2 embedded frames /);
});

test("the copy's parts are found by address, in whatever encoding", () => {
  const part = (h, body) => `--b\r\n${h.join('\r\n')}\r\n\r\n${body}\r\n`;
  const files = filesOf(`MIME-Version: 1.0\r\nContent-Type: multipart/related;\r\n\ttype="text/html";\r\n\tboundary="b"\r\n\r\n${[
    part(['Content-Type: text/html', 'Content-ID: <frame-1@mhtml.blink>', 'Content-Transfer-Encoding: quoted-printable', 'Content-Location: https://a.example/x#top'],
      '<meta http-equiv=3D"refresh" content=3D"0"><link href=3D"cid:css-1@mhtml.blink">caf=C3=A9 1=\r\n2'),
    part(['Content-Type: text/css', 'Content-Transfer-Encoding: quoted-printable', 'Content-Location: cid:css-1@mhtml.blink'], 'a { b: url("cid:x@y") }'),
    part(['Content-Type: image/png', 'Content-Transfer-Encoding: base64', 'Content-Location: https://a.example/i.png'], 'aGk='),
  ].join('')}--b--\r\n`);
  const css = `${COPY_ORIGIN}css-1%40mhtml.blink`;
  assert.equal(files.get(COPY_ORIGIN).body.toString().trimEnd(), `<link href="${css}">café 12`);
  assert.equal(files.get('https://a.example/x'), files.get(COPY_ORIGIN));
  assert.match(files.get(css).body.toString(), /url\("https:\/\/page-copy\.invalid\/x%40y"\)/);
  assert.equal(files.get('https://a.example/i.png').body.toString(), 'hi');
  assert.throws(() => filesOf('nonsense'), /form expected/);
});
