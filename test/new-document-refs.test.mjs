// Refs name Chrome's node ids, which are per renderer process: a page on
// another site gets a new process that counts from the start again. So once a
// tab is on a new document, a ref from the last one has to be unknown, never
// whichever element of the new page got the same id. Real headless Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { CHROME, headlessChrome, startBear } from './harness.mjs';

const page = (name) => `<!doctype html><title>${name}</title><h1>${name}</h1>
${Array.from({ length: 20 }, (_, i) => `<button onclick="window.hits=(window.hits||0)+1">${name} ${i}</button>`).join('\n')}`;

test("a ref from the last document is unknown on the next, not one of the new page's elements", { skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const servers = await Promise.all(['A', 'B'].map(async (name) => {
    const s = http.createServer((req, res) => res.end(page(name)));
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    t.after(() => s.close());
    return s.address().port;
  }));
  // 127.0.0.1 and localhost are different sites, so B gets its own process.
  const [a, b] = [`http://127.0.0.1:${servers[0]}/`, `http://localhost:${servers[1]}/`];

  const send = await headlessChrome(t);
  const { targetId } = await send('Target.createTarget', { url: a });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  const loaded = async (want) => {
    for (let i = 0; i < 50; i++) {
      const { result } = await cdp('Runtime.evaluate', { expression: 'location.href + " " + document.readyState' }).catch(() => ({ result: {} }));
      if (result.value === `${want} complete`) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  await loaded(a);

  const { browserbear } = await startBear(t, async ({ op, args }) => {
    if (op === 'tabs') {
      const { result } = await cdp('Runtime.evaluate', { expression: '[location.href, document.title]', returnByValue: true }).catch(() => ({ result: { value: ['', ''] } }));
      return [{ tabId: 1, url: result.value[0], title: result.value[1], active: true, agent: true, bear: true }];
    }
    if (op === 'cdp') return cdp(args.method, args.params);
    if (op === 'frames') return [];
    return true;
  });

  const old = (await browserbear('snap', '1')).match(/(e\d+) button "A 7"/)[1];
  await cdp('Page.navigate', { url: b });
  await loaded(b);
  assert.match(await browserbear('snap', '1', '--full'), /button "B 7"/);
  const err = await browserbear("click", "1", old).then(() => null, (e) => e.stderr);
  assert.match(err || '', /unknown ref/);
  const { result } = await cdp('Runtime.evaluate', { expression: 'window.hits || 0' });
  assert.equal(result.value, 0, "a button on the new page was clicked by the old page's ref");

  // And when the page moved on by itself, with no look since.
  const fresh = (await browserbear('snap', '1', '--full')).match(/(e\d+) button "B 7"/)[1];
  await cdp('Page.navigate', { url: a });
  await loaded(a);
  assert.match(await browserbear('click', '1', fresh).then(() => '', (e) => e.stderr), /has since left; snap 1/);
  const after = await cdp('Runtime.evaluate', { expression: 'window.hits || 0' });
  assert.equal(after.result.value, 0, "a button on the page it went to was clicked by the last page's ref");
});
