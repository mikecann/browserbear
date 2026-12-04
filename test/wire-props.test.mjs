// Random tests for both wire formats: whatever messages are sent, cut into
// whatever pieces a pipe or socket hands over, the reader gets exactly those
// messages, in order, once each.
import assert from 'node:assert/strict';
import { check, gen } from './prop.mjs';
import { encodeNative, nativeReader, line, lineReader } from '../service/wire.mjs';

// Cuts bytes into pieces of the sizes given, round and round.
function cut(bytes, sizes) {
  const out = [];
  for (let at = 0, i = 0; at < bytes.length; i++) {
    const n = sizes[i % sizes.length];
    out.push(bytes.subarray(at, at + n));
    at += n;
  }
  return out;
}

const messages = gen.array(gen.json(3), { max: 8 });
const sizes = gen.array(gen.int(1, 64), { min: 1, max: 6 });
const read = (makeReader, chunks) => {
  const got = [];
  const feed = makeReader((m) => got.push(m));
  for (const c of chunks) feed(c);
  return got;
};

check('native messaging: every frame arrives whole, however the bytes are cut', gen.record({ msgs: messages, sizes }), ({ msgs, sizes }) => {
  const bytes = Buffer.concat(msgs.map(encodeNative));
  // Only objects are messages: a bare null or number is dropped, as on the socket.
  assert.deepEqual(read(nativeReader, cut(bytes, sizes)), msgs.filter((m) => m && typeof m === 'object'));
}, { runs: 500 });

check('native messaging: a frame that is not JSON is skipped, and the ones after it still arrive', gen.record({ before: messages, junk: gen.string({ chars: '{}[]"x,:', max: 8 }), after: messages, sizes }), ({ before, junk, after, sizes }) => {
  let parsed;
  try { parsed = JSON.parse(junk); } catch {}
  const isMsg = parsed && typeof parsed === 'object';
  const head = Buffer.alloc(4);
  const body = Buffer.from(junk);
  head.writeUInt32LE(body.length);
  const bytes = Buffer.concat([...before.map(encodeNative), head, body, ...after.map(encodeNative)]);
  let got;
  assert.doesNotThrow(() => (got = read(nativeReader, cut(bytes, sizes))));
  assert.deepEqual(got, [...before, ...(isMsg ? [parsed] : []), ...after].filter((m) => m && typeof m === 'object'));
}, { runs: 300 });

check('socket lines: every object arrives whole, however the bytes are cut (inside characters too)', gen.record({ msgs: messages, sizes }), ({ msgs, sizes }) => {
  // Only objects are messages on the socket: a bare array or string is dropped.
  const objects = msgs.filter((m) => m && typeof m === 'object');
  const bytes = Buffer.from(msgs.map(line).join(''));
  assert.deepEqual(read(lineReader, cut(bytes, sizes)), objects);
}, { runs: 500 });

check('socket lines: junk lines between messages are skipped without losing a message', gen.record({
  parts: gen.array(gen.oneOf(gen.map(gen.json(2), (m) => ({ m })), gen.map(gen.string({ chars: 'ab{}[]" \r', max: 10 }), (junk) => ({ junk }))), { max: 10 }),
  sizes,
}), ({ parts, sizes }) => {
  const text = parts.map((p) => ('junk' in p ? p.junk + '\n' : line(p.m))).join('');
  const expected = [];
  for (const l of text.split('\n')) {
    try {
      const v = JSON.parse(l);
      if (v && typeof v === 'object') expected.push(v);
    } catch {}
  }
  assert.deepEqual(read(lineReader, cut(Buffer.from(text), sizes)), expected);
}, { runs: 500 });
