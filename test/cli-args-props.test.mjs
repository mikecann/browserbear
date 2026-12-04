// Random command lines through the CLI's argument reader.
import assert from 'node:assert/strict';
import { check, gen } from './prop.mjs';
import { parse, argsFor, flagError } from '../service/cli-args.mjs';

const VALUE = ['profile', 'until-url', 'until-text', 'timeout', 'item', 'to', 'css', 'text', 'nth', 'reveal'];
const BOOL = ['full', 'submit', 'replace', 'script', 'wait', 'id', 'user-tab'];
const word = gen.string({ chars: 'ab -=é/*.1', max: 8 });
const plain = gen.map(word, (w) => (w.startsWith('--') ? `x${w}` : w));
const COMMANDS = ['profiles', 'tabs', 'open', 'claim', 'snap', 'click', 'hover', 'type', 'key', 'goto', 'read', 'shot', 'eval', 'upload', 'download', 'secret', 'dialog', 'show', 'handoff', 'close', 'release', 'reload', 'status', 'fill', 'focus', 'cdp', 'nope'];

// A command line built from parts, and what it should read as.
const cmdline = gen.record({
  cmd: gen.pick(COMMANDS),
  parts: gen.array(gen.oneOf(
    gen.map(plain, (w) => ({ pos: w })),
    gen.map(gen.record({ k: gen.pick(VALUE), v: plain, eq: gen.bool }), (f) => ({ flag: f })),
    gen.map(gen.pick(BOOL), (k) => ({ bool: k })),
  ), { max: 8 }),
  tail: gen.array(word, { max: 3 }),
});

function build({ cmd, parts, tail }) {
  const argv = [cmd];
  const pos = [];
  const flags = {};
  for (const p of parts) {
    if ('pos' in p) argv.push(p.pos), pos.push(p.pos);
    else if ('bool' in p) argv.push(`--${p.bool}`), (flags[p.bool] = true);
    else {
      // A value that looks like a flag can only go in with =.
      const eq = p.flag.eq || p.flag.v.startsWith('--');
      argv.push(...(eq ? [`--${p.flag.k}=${p.flag.v}`] : [`--${p.flag.k}`, p.flag.v]));
      flags[p.flag.k] = p.flag.v;
    }
  }
  if (tail.length) argv.push('--', ...tail), pos.push(...tail);
  return { argv, cmd, pos, flags };
}

check('flags, values and words come back out as they went in, in any order', cmdline, (c) => {
  const { argv, cmd, pos, flags } = build(c);
  assert.deepEqual(parse(argv), { cmd, pos, flags });
}, { runs: 2000 });

check('--flag=value reads the same as --flag value', gen.record({ k: gen.pick(VALUE), v: plain }), ({ k, v }) => {
  assert.deepEqual(parse(['snap', `--${k}=${v}`]), parse(['snap', `--${k}`, v]));
});

check('a value flag left without its value is reported, never sent as true', gen.record({ k: gen.pick(VALUE), after: gen.pick([[], ['--full'], ['--submit', 'x']]) }), ({ k, after }) => {
  const { flags } = parse(['click', '12', `--${k}`, ...after]);
  assert.match(flagError(flags), new RegExp(`^--${k} needs `));
});

check('argsFor never throws, and is null only for a command there is none of', cmdline, (c) => {
  const { cmd, pos, flags } = parse(build(c).argv);
  const args = argsFor(cmd, pos, flags);
  assert.equal(args === null, cmd === 'nope');
  // Whatever goes to the service has to survive JSON.
  if (args) assert.doesNotThrow(() => JSON.stringify(args));
}, { runs: 2000 });

check('type sends every word after the ref, spaces and all', gen.array(plain, { min: 1, max: 5 }), (words) => {
  const { cmd, pos, flags } = parse(['type', '7', 'e3', '--', ...words]);
  assert.equal(argsFor(cmd, pos, flags).text, words.join(' '));
});

check('a flag that takes no value is refused one, so --user-tab=false is never a yes', gen.record({ k: gen.pick(BOOL), v: plain }), ({ k, v }) => {
  const { flags } = parse(['close', '42', `--${k}=${v}`]);
  assert.match(flagError(flags), new RegExp(`^--${k} takes no value`));
});

check('well-formed flags have nothing wrong with them', cmdline, (c) => {
  const { flags } = parse(build(c).argv);
  if (Object.values(flags).every((v) => v === true || (typeof v === 'string' && v.trim()))) assert.equal(flagError(flags), undefined);
}, { runs: 1000 });
