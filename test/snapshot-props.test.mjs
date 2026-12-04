// Random tests for snapshots: refs, diffs and what compact() lets out, over
// random accessibility trees (cycles, missing children and all).
import assert from 'node:assert/strict';
import { check, gen } from './prop.mjs';
import { RefMap, compact, cut, diff, sameApartFromFocus } from '../service/snapshot.mjs';

const lineGen = gen.pick(['# Title', '[dialog "Pay"]', 'e1 button "Save"', 'e2 link "Home"', 'e3 textbox "Name" = "x"', 'e4 checkbox "Kids" [checked]', '[alert]', '## Billing', 'e5 button "Save" [focused]']);
const list = gen.array(lineGen, { max: 12 });

const count = (lines) => {
  const m = new Map();
  for (const l of lines) m.set(l, (m.get(l) || 0) + 1);
  return m;
};

check('a diff says "(no change)" only when nothing changed', gen.record({ a: list, b: list }), ({ a, b }) => {
  const d = diff(a, b);
  assert.equal(d.text === '(no change)', a.join('\n') === b.join('\n') || (count(a).size === count(b).size && [...count(a)].every(([l, n]) => count(b).get(l) === n)));
}, { runs: 1000 });

check("a diff applied to the last snapshot gives the new one's lines", gen.record({ a: list, b: list }), ({ a, b }) => {
  const d = diff(a, b);
  if (d.full) return assert.equal(d.text, b.join('\n'));
  const have = count(a);
  for (const l of d.text.split('\n')) {
    if (l.startsWith('- ')) have.set(l.slice(2), have.get(l.slice(2)) - 1);
    else if (l.startsWith('+ ')) have.set(l.slice(2), (have.get(l.slice(2)) || 0) + 1);
  }
  for (const [l, n] of count(b)) assert.equal(have.get(l) || 0, n, `count of ${l}`);
  for (const [l, n] of have) assert.equal(n, count(b).get(l) || 0, `count of ${l}`);
  const unchanged = /\((\d+) unchanged\)$/.exec(d.text);
  if (unchanged) assert.equal(Number(unchanged[1]), b.length - d.text.split('\n').filter((l) => l.startsWith('+ ')).length);
}, { runs: 1000 });

check('nothing but focus moving is the same snapshot', gen.record({ a: list, flip: gen.array(gen.bool, { max: 12 }) }), ({ a, flip }) => {
  assert.ok(sameApartFromFocus(a, a));
  const b = a.map((l, i) => (flip[i] && /^e\d/.test(l) && !l.includes('focused') ? (l.endsWith(']') ? l.replace(/\]$/, ', focused]') : `${l} [focused]`) : l));
  assert.ok(sameApartFromFocus(a, b), `${a} vs ${b}`);
});

check('a ref stays on its node and no two nodes share one', gen.array(gen.int(1, 30), { max: 60 }), (ids) => {
  const refs = new RefMap();
  const first = new Map();
  for (const id of ids) {
    const r = refs.ref(id);
    if (first.has(id)) assert.equal(r, first.get(id));
    first.set(id, r);
    assert.equal(refs.node(r), id);
  }
  assert.equal(new Set(first.values()).size, first.size);
});

const ROLES = ['button', 'link', 'textbox', 'heading', 'dialog', 'generic', 'StaticText', 'checkbox', 'none', 'iframe'];
const NAMES = ['', 'Save', 'Password', 'API key', 'Name', 'Card number', 'passport number', `${'b'.repeat(78)}🐻x`, '🐻'.repeat(50)];
const SECRET = 'hunter2-SECRET';
const tree = gen.map(
  gen.array(gen.record({
    role: gen.pick(ROLES),
    name: gen.pick(NAMES),
    value: gen.pick([undefined, '', 'plain', SECRET]),
    ignored: gen.frequency([[4, gen.constant(false)], [1, gen.constant(true)]]),
    children: gen.array(gen.int(0, 25), { max: 4 }),
    parent: gen.int(0, 25),
    masked: gen.bool,
    clickable: gen.frequency([[4, gen.constant(false)], [1, gen.constant(true)]]),
    file: gen.frequency([[6, gen.constant(false)], [1, gen.constant(true)]]),
    frame: gen.frequency([[6, gen.constant(false)], [1, gen.constant(true)]]),
  }), { min: 1, max: 25 }),
  (specs) => {
    const nodes = specs.map((s, i) => ({
      nodeId: String(i),
      ...(i ? { parentId: String(s.parent % i) } : {}),
      role: { value: s.role },
      name: { value: s.name },
      ...(s.value === undefined ? {} : { value: { value: s.value } }),
      ignored: s.ignored,
      backendDOMNodeId: 100 + i,
      childIds: s.children.map(String),
    }));
    const pick = (key) => specs.flatMap((s, i) => (s[key] ? [100 + i] : []));
    return {
      nodes,
      masked: new Set(pick('masked')),
      clickable: new Map(pick('clickable').map((id) => [id, { label: 'card' }])),
      files: new Map(pick('file').map((id) => [id, { id: 'f', label: 'Upload' }])),
      frames: new Map(pick('frame').map((id) => [id, [`[frame pay.example]`, `e99${id} button "Pay"`]])),
      secretNamed: new Set(specs.flatMap((s, i) => (/Password|API key|Card number/.test(s.name) ? [100 + i] : []))),
    };
  },
);

check('compact never throws, and every ref it prints leads back to a node in the tree', tree, (t) => {
  const refs = new RefMap();
  const lines = compact(t.nodes, refs, t.files, t.masked, t.frames, t.clickable);
  const ids = new Set(t.nodes.map((n) => n.backendDOMNodeId));
  for (const l of lines) {
    const m = /^(e\d+) /.exec(l);
    if (!m || l.includes('"Pay"')) continue;
    assert.ok(ids.has(refs.node(m[1])), `${l} points nowhere`);
  }
  // The same tree twice gives the same lines.
  assert.deepEqual(compact(t.nodes, refs, t.files, t.masked, t.frames, t.clickable), lines);
}, { runs: 1000 });

check('a value in a password-like or masked field never comes out', tree, (t) => {
  const refs = new RefMap();
  const lines = compact(t.nodes, refs, t.files, t.masked, t.frames, t.clickable);
  for (const l of lines) {
    if (!l.includes(SECRET)) continue;
    const id = refs.node(/^(e\d+) /.exec(l)?.[1]);
    assert.ok(!t.masked.has(id) && !t.secretNamed.has(id), `leaked: ${l}`);
  }
}, { runs: 1000 });

check('no control is listed twice', tree, (t) => {
  const lines = compact(t.nodes, new RefMap(), t.files, t.masked, t.frames, t.clickable).filter((l) => /^e\d+ /.test(l) && !l.includes('"Pay"'));
  const refsSeen = lines.map((l) => l.split(' ')[0]);
  assert.equal(new Set(refsSeen).size, refsSeen.length, lines.join('\n'));
}, { runs: 1000 });

check('every line compact prints is whole text, never half an emoji', tree, (t) => {
  for (const l of compact(t.nodes, new RefMap(), t.files, t.masked, t.frames, t.clickable)) assert.ok(l.isWellFormed(), l);
}, { runs: 500 });

check('cut keeps to its length and never splits a character', gen.record({ s: gen.string({ chars: 'a🐻é—', max: 40 }), n: gen.int(2, 30) }), ({ s, n }) => {
  const c = cut(s, n);
  assert.ok(c.length <= n && c.isWellFormed());
  if (s.length <= n) assert.equal(c, s);
  else assert.ok(c.endsWith('…') && s.startsWith(c.slice(0, -1)));
}, { runs: 1000 });

check('after a new document, old refs are unknown and new ones never reuse their names', gen.record({ before: gen.array(gen.int(1, 30), { max: 20 }), after: gen.array(gen.int(1, 30), { max: 20 }) }), ({ before, after }) => {
  const refs = new RefMap();
  const old = new Set(before.map((id) => refs.ref(id)));
  refs.forget();
  for (const r of old) assert.equal(refs.node(r), undefined);
  for (const id of after) assert.ok(!old.has(refs.ref(id)));
});
