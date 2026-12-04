// Random interleavings of calls, answers (late, duplicate and unknown ones too),
// dialogs, timeouts and the connection ending, against a model of what each
// call should have come to.
import assert from 'node:assert/strict';
import { check, gen } from './prop.mjs';
import { createCalls } from '../service/calls.mjs';

// Timers that only fire when the test moves the clock.
function fakeTimers() {
  let now = 0, seq = 0;
  const live = new Map();
  return {
    live,
    setTimeout: (fn, ms) => (live.set(++seq, { fn, at: now + ms }), seq),
    clearTimeout: (id) => live.delete(id),
    advance(ms) {
      now += ms;
      for (const [id, t] of [...live].sort((a, b) => a[1].at - b[1].at)) if (t.at <= now && live.delete(id)) t.fn();
    },
  };
}

const step = gen.frequency([
  [4, gen.record({ do: gen.constant('call'), tab: gen.int(1, 3), ms: gen.pick([1000, 5000, 30000]), writeFails: gen.frequency([[9, gen.constant(false)], [1, gen.constant(true)]]) })],
  [4, gen.record({ do: gen.constant('answer'), which: gen.int(0, 12), ok: gen.bool })],
  [1, gen.record({ do: gen.constant('dialog'), tab: gen.int(1, 3) })],
  [2, gen.record({ do: gen.constant('advance'), ms: gen.pick([500, 2000, 10000, 40000]) })],
  [1, gen.record({ do: gen.constant('end') })],
]);
const flush = () => new Promise((r) => setImmediate(r));

check('every call settles exactly once, the way the model says, and nothing is left behind', gen.array(step, { max: 40 }), async (steps) => {
  const timers = fakeTimers();
  const written = [];
  let ids = 100;
  let ended = false;
  let writeFails = false;
  const calls = createCalls({ write: (m) => { assert.ok(!ended, 'wrote after the end'); if (writeFails) throw new Error('EPIPE'); written.push(m); }, label: () => 'Work', nextId: () => ids++, timers });
  const model = []; // { id, tab, deadline, want: null | 'resolved' | 'rejected', got: [] }
  let clock = 0;
  for (const s of steps) {
    if (s.do === 'call') {
      const c = { tab: s.tab, deadline: clock + s.ms, want: null, got: [] };
      // A socket that throws on write, or one that has ended: it fails now.
      if (ended || s.writeFails) c.want = 'rejected';
      else c.id = ids;
      if (s.writeFails && !ended) ids++;
      writeFails = s.writeFails;
      calls.call('cdp', { tabId: s.tab }, s.ms).then((v) => c.got.push(['resolved', v]), (e) => c.got.push(['rejected', e.message]));
      model.push(c);
    } else if (s.do === 'answer') {
      const c = model[s.which];
      const id = c?.id ?? 999;
      const matched = calls.answer({ id, ok: s.ok, result: id, error: 'nope' });
      assert.equal(matched, !!c && c.want === null && c.id !== undefined);
      if (matched) c.want = s.ok ? 'resolved' : 'rejected';
    } else if (s.do === 'dialog') {
      calls.failTab(s.tab, new Error('a dialog'));
      for (const c of model) if (c.want === null && c.tab === s.tab) c.want = 'rejected';
    } else if (s.do === 'advance') {
      clock += s.ms;
      timers.advance(s.ms);
      for (const c of model) if (c.want === null && c.deadline <= clock) c.want = 'rejected';
    } else {
      calls.end('Work disconnected');
      ended = true;
      for (const c of model) if (c.want === null) c.want = 'rejected';
    }
    await flush();
    const open = model.filter((c) => c.want === null).length;
    assert.equal(calls.size, open, 'calls still waiting');
    assert.equal(timers.live.size, open, 'timers still running');
    for (const c of model) {
      assert.ok(c.got.length <= 1);
      if (c.want) assert.equal(c.got[0]?.[0], c.want);
      else assert.equal(c.got.length, 0);
    }
  }
  // Ending settles everything still out.
  calls.end('Work disconnected');
  await flush();
  assert.equal(calls.size, 0);
  assert.equal(timers.live.size, 0);
  for (const c of model) assert.equal(c.got.length, 1);
  assert.equal(written.length, model.filter((c) => c.id !== undefined).length);
  void writeFails;
}, { runs: 1000 });
