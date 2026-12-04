// The property-test helper itself: it finds a failing case and shrinks it to
// the smallest one, and replays a run from its seed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { forAll, gen } from './prop.mjs';

test('a failing case shrinks to the smallest that still fails', async () => {
  const err = await forAll(gen.array(gen.int(0, 1000)), (xs) => assert.ok(xs.every((x) => x <= 50)), { seed: 1 }).catch((e) => e);
  assert.deepEqual(err.case, [51]);
  assert.match(err.message, /PROP_SEED=1/);
});

test('strings shrink too', async () => {
  const err = await forAll(gen.string(), (s) => assert.ok(!s.includes('🐻')), { seed: 7 }).catch((e) => e);
  assert.equal(err.case, '🐻');
});

test('the same seed makes the same cases', async () => {
  const seen = [[], []];
  for (const out of seen) await forAll(gen.json(), (v) => void out.push(JSON.stringify(v)), { seed: 42, runs: 50 });
  assert.deepEqual(seen[0], seen[1]);
});
