// Seeded random tests that shrink, with no dependencies.
//
// Every generator draws numbers from one Source, which records them. A failing
// case is then made smaller by editing that list of numbers (dropping runs of
// it, zeroing and halving entries) and replaying the generator over it, so any
// generator built from the ones here shrinks without writing a shrinker for it.
// That's Hypothesis's trick; the list is the whole state of a case.
//
//   check('reads every frame', gen.array(gen.json()), (msgs) => { ... });
//
// PROP_SEED=<n> replays a run; PROP_RUNS=<n> overrides how many cases each
// property tries (more on Tinker Desk, fewer while iterating).
import test from 'node:test';
import { inspect } from 'node:util';

// sfc32: small, fast and good enough for picking test cases.
function rng(seed) {
  let a = 0x9e3779b9, b = 0x243f6a88, c = 0xb7e15162, d = seed >>> 0;
  const next = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    const t = (a + b + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = ((c << 21) | (c >>> 11)) + t;
    return t >>> 0;
  };
  for (let i = 0; i < 12; i++) next();
  return next;
}

// Replays `choices` if given, else draws fresh ones from `random`. Running past
// the end of a replayed list gives zeros: the smallest of everything.
export class Source {
  constructor(choices, random) {
    this.choices = choices;
    this.random = random;
    this.drawn = [];
  }
  // A whole number in [0, n).
  draw(n) {
    if (n <= 1) return 0;
    let v;
    if (this.choices) v = Math.min(this.choices[this.drawn.length] ?? 0, n - 1);
    else v = this.random() % n;
    this.drawn.push(v);
    return v;
  }
}

export const gen = {
  int: (lo, hi) => (s) => lo + s.draw(hi - lo + 1),
  bool: (s) => s.draw(2) === 1,
  // First item is what it shrinks to.
  pick: (items) => (s) => items[s.draw(items.length)],
  oneOf: (...gens) => (s) => gens[s.draw(gens.length)](s),
  // Weighted: [[3, genA], [1, genB]]
  frequency: (pairs) => (s) => {
    let n = s.draw(pairs.reduce((t, [w]) => t + w, 0));
    for (const [w, g] of pairs) if ((n -= w) < 0) return g(s);
    return pairs[0][1](s);
  },
  constant: (v) => () => v,
  // Each element is preceded by a "more?" draw, so deleting a run of the list
  // deletes whole elements rather than shifting every one after it.
  array: (g, { min = 0, max = 20 } = {}) => (s) => {
    const out = [];
    while (out.length < min) out.push(g(s));
    while (out.length < max && s.draw(4) !== 0) out.push(g(s));
    return out;
  },
  string: ({ chars = 'ab\n "\\—🐻é{}', max = 20 } = {}) => (s) => {
    const all = [...chars];
    return gen.array(gen.pick(all), { max })(s).join('');
  },
  record: (shape) => (s) => Object.fromEntries(Object.entries(shape).map(([k, g]) => [k, g(s)])),
  map: (g, f) => (s) => f(g(s)),
  // Any JSON value; objects and arrays nest up to `depth`.
  json: (depth = 2) => (s) => {
    const leaf = gen.oneOf(gen.constant(null), gen.bool, gen.int(-1000, 1000), gen.string());
    if (depth <= 0) return leaf(s);
    return gen.frequency([
      [3, leaf],
      [1, gen.array(gen.json(depth - 1), { max: 4 })],
      [1, (s2) => Object.fromEntries(gen.array(gen.record({ k: gen.string({ max: 6 }), v: gen.json(depth - 1) }), { max: 4 })(s2).map(({ k, v }) => [k, v]))],
    ])(s);
  },
};

async function fails(g, choices, prop) {
  const src = new Source(choices, null);
  let value;
  try {
    value = g(src);
  } catch {
    return null; // the generator itself can't make a case from this list
  }
  try {
    await prop(value);
    return null;
  } catch (error) {
    return { choices: src.drawn, value, error };
  }
}

// Shorter, or as long and smaller at the first place they differ: so every
// step is progress and shrinking ends.
function smallerList(a, b) {
  if (a.length !== b.length) return a.length < b.length;
  const i = a.findIndex((x, j) => x !== b[j]);
  return i >= 0 && a[i] < b[i];
}

// Smaller lists, then smaller numbers in them, until nothing smaller fails.
async function shrink(g, failure, prop, budget = 2000) {
  let best = failure;
  let tries = 0;
  const attempt = async (choices) => {
    if (tries++ > budget) return false;
    const f = await fails(g, choices, prop);
    if (f && smallerList(f.choices, best.choices)) {
      best = f;
      return true;
    }
    return false;
  };
  let improved = true;
  while (improved && tries <= budget) {
    improved = false;
    for (const size of [8, 4, 2, 1]) {
      for (let i = 0; i + size <= best.choices.length; ) {
        const c = best.choices;
        if (await attempt([...c.slice(0, i), ...c.slice(i + size)])) improved = true;
        else i++;
      }
    }
    // Each number down to the smallest that still fails, by halving the gap.
    for (let i = 0; i < best.choices.length; i++) {
      let lo = 0;
      while (lo < best.choices[i]) {
        const c = [...best.choices];
        c[i] = lo + ((best.choices[i] - lo) >> 1);
        if (await attempt(c)) improved = true;
        else lo = c[i] + 1;
        if (i >= best.choices.length) break;
      }
    }
  }
  return best;
}

// Runs prop over `runs` generated cases. Throws with the smallest failing case
// and the seed that found it.
export async function forAll(g, prop, { runs = 200, seed } = {}) {
  runs = Number(process.env.PROP_RUNS) || runs;
  seed = Number(process.env.PROP_SEED) || seed || ((Date.now() ^ (Math.random() * 2 ** 32)) >>> 0);
  const random = rng(seed);
  for (let i = 0; i < runs; i++) {
    const src = new Source(null, random);
    const value = g(src);
    let error;
    try {
      await prop(value);
      continue;
    } catch (e) {
      error = e;
    }
    const small = await shrink(g, { choices: src.drawn, value, error }, prop);
    const err = new Error(
      `property failed after ${i + 1} cases (PROP_SEED=${seed} to replay)\n` +
        `smallest case: ${inspect(small.value, { depth: 6, breakLength: 100 })}\n` +
        `${small.error?.stack || small.error}`,
    );
    err.case = small.value;
    throw err;
  }
  return { runs, seed };
}

// A node:test test that runs a property.
export function check(name, g, prop, opts) {
  test(name, () => forAll(g, prop, opts).then(() => {}));
}

// Picks which of `n` things happens next, for stateful tests that shuffle events.
export const shuffle = (items) => (s) => {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = s.draw(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
