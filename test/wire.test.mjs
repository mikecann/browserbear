// The JSON-lines reader every socket in BrowserBear uses (CLI, host, service,
// agents' browser), fed the way a Unix socket really delivers: in pieces that
// can end anywhere, including inside a character.
import test from 'node:test';
import assert from 'node:assert/strict';
import { line, lineReader } from '../service/wire.mjs';

test('a character split between two reads comes through whole', () => {
  const got = [];
  const read = lineReader((m) => got.push(m));
  const bytes = Buffer.from(line({ title: 'Sign in — Café 🐻' }));
  // Cut inside the em dash, then inside the bear.
  const dash = bytes.indexOf(Buffer.from('—')) + 1;
  const bear = bytes.indexOf(Buffer.from('🐻')) + 2;
  read(bytes.subarray(0, dash));
  read(bytes.subarray(dash, bear));
  read(bytes.subarray(bear));
  assert.deepEqual(got, [{ title: 'Sign in — Café 🐻' }]);
});

test('several lines in one read, and a line over several reads', () => {
  const got = [];
  const read = lineReader((m) => got.push(m));
  read(Buffer.from(line({ a: 1 }) + line({ b: 2 }) + '{"c":'));
  read(Buffer.from('3}'));
  read(Buffer.from('\n'));
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }, { c: 3 }]);
});

test('one line that is not JSON is skipped, not thrown out of the socket handler', () => {
  const got = [];
  const read = lineReader((m) => got.push(m));
  assert.doesNotThrow(() => read(Buffer.from('not json\nnull\n42\n' + line({ ok: true }))));
  assert.deepEqual(got, [{ ok: true }]);
});

test('a big line (a download) over many reads', () => {
  const big = 'x'.repeat(8 * 1024 * 1024);
  const bytes = Buffer.from(line({ big }));
  const got = [];
  const read = lineReader((m) => got.push(m));
  for (let i = 0; i < bytes.length; i += 8192) read(bytes.subarray(i, i + 8192));
  assert.equal(got[0].big.length, big.length);
});
