// What a real click says when it can't be made whole. The fake extension
// plays a page whose snapshot has one button, e1 (sweep, 1 Dec 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { startBear } from './harness.mjs';

const TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
    { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 99 },
  ],
};

async function page(t, cdp) {
  const calls = [];
  const bear = await startBear(t, ({ op, args }) => {
    if (op === 'tabs') return [{ tabId: 8, url: 'https://app.example/', title: 'App', active: true, agent: true, bear: true }];
    if (op !== 'cdp') return true;
    calls.push(args);
    const own = cdp(args);
    if (own !== undefined) return own;
    // The page the click was on is still here, so it isn't waited on.
    if (args.method === 'Runtime.evaluate' && /__browserbear \?\? null, document\.readyState/.test(args.params.expression)) return { result: { value: ['here', 'complete'] } };
    const results = {
      'Accessibility.getFullAXTree': TREE,
      'DOM.getContentQuads': { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] },
      'DOM.getNodeForLocation': { backendNodeId: 99 },
      'DOM.resolveNode': { object: { objectId: 'obj-99' } },
    };
    return results[args.method] || {};
  });
  await bear.browserbear('snap', '8');
  return { ...bear, calls };
}

const mouse = (calls) => calls.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type);

test("a press the page hasn't confirmed still gets its release, and the click isn't called landed", async (t) => {
  // The press is never answered, as on a page too busy to say it's had it.
  const { browserbear, calls } = await page(t, ({ method, params }) => (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' ? new Promise(() => {}) : undefined));
  const out = await browserbear('click', '8', 'e1');
  assert.match(out, /hadn't confirmed the press after 8 s/);
  assert.doesNotMatch(out, /probably landed/);
  // Half a click otherwise: a click needs the release on the same element.
  for (let i = 0; i < 50 && !mouse(calls).includes('mouseReleased'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(mouse(calls), ['mousePressed', 'mouseReleased']);
});

test("an element that isn't drawn says so, rather than Chrome's words, and isn't clicked by script", async (t) => {
  const { browserbear, calls } = await page(t, ({ method }) => {
    if (method === 'DOM.getContentQuads') throw new Error('Could not compute content quads.');
  });
  const err = await browserbear('click', '8', 'e1').then(() => null, (e) => e.stderr);
  assert.match(err, /isn't drawn anywhere on tab 8 now \(hidden, scrolled away or redrawn\)[^]*snap 8 for fresh refs/);
  assert.doesNotMatch(err, /content quads/);
  assert.deepEqual(mouse(calls), []);
  assert.equal(calls.filter((c) => c.method === 'Runtime.callFunctionOn' && /click/i.test(c.params.functionDeclaration)).length, 0);
});
