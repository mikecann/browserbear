// How the browserbear CLI reads its arguments, apart from cli.mjs so it can be
// tested without starting anything.
import path from 'node:path';

// Flags that take the word after them. --group is gone (Chrome kept every group
// on the bookmarks bar) but still eats its value, so old commands don't read it
// as a URL.
const VALUE_FLAGS = new Set(['profile', 'group', 'until-url', 'until-text', 'timeout', 'item', 'to', 'css', 'text', 'nth', 'reveal']);

// --flag value, --flag=value, or a bare --flag (true). After a lone `--`
// everything is a plain word, so `type 12 e3 -- --hi` types "--hi".
export function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith('--')) {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq > 2 ? a.slice(2, eq) : a.slice(2);
    const next = argv[i + 1];
    if (eq > 2) flags[key] = a.slice(eq + 1);
    else if (VALUE_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) flags[key] = argv[++i];
    else flags[key] = true;
  }
  return { cmd: pos.shift(), pos, flags };
}

// What's wrong with the flags, if anything. A flag that needs a value and
// didn't get one, or got an empty one, is said rather than sent on as `true`
// (a --profile of true used the default profile). One that takes no value
// can't be given one: --user-tab=false would have been read as yes.
const NEEDS = { nth: 'a number from 1', timeout: 'a number of seconds', reveal: 'the text of what opens it', to: 'a folder or file path', profile: 'a profile name, email or folder' };
export function flagError(flags) {
  const f = [...VALUE_FLAGS].find((k) => k !== 'group' && (flags[k] === true || (typeof flags[k] === 'string' && !flags[k].trim())));
  if (f) return `--${f} needs ${NEEDS[f] || 'a value'}`;
  const given = Object.keys(flags).find((k) => !VALUE_FLAGS.has(k) && flags[k] !== true);
  return given && `--${given} takes no value (it was given "${flags[given]}")`;
}

const nth = (flags) => (flags.nth === undefined ? undefined : Number(flags.nth));
// --open-profile: open a window for a profile that isn't the main one.
const openProfile = (flags) => !!flags['open-profile'];

// The request's args for a command, or null if there's no such command.
export function argsFor(cmd, pos, flags) {
  const [a, b, ...rest] = pos;
  switch (cmd) {
    case 'profiles':
    case 'status':
    case 'reload':
    case 'tabs':
      return { profile: flags.profile, openProfile: openProfile(flags) };
    case 'open':
      return { profile: flags.profile, url: a, openProfile: openProfile(flags) };
    case 'claim':
      return { profile: flags.profile, match: pos.join(' '), openProfile: openProfile(flags) };
    case 'snap':
      return { tab: a, full: !!flags.full };
    case 'click':
    case 'hover':
      return { tab: a, ref: b, css: flags.css, text: flags.text, nth: nth(flags), script: cmd === 'click' && !!flags.script, reveal: cmd === 'click' ? flags.reveal : undefined };
    case 'type':
      return { tab: a, ref: b === '-' ? undefined : b, text: rest.join(' '), submit: !!flags.submit, replace: !!flags.replace };
    case 'key':
      return { tab: a, key: b };
    case 'goto':
      return { tab: a, url: b };
    case 'fill':
      return { tab: a, item: flags.item, submit: !!flags.submit };
    case 'read':
    case 'show':
    case 'focus':
    case 'handoff':
    case 'close':
    case 'release':
      return { tab: a };
    case 'shot':
      return { tab: a, file: b && path.resolve(b) };
    case 'eval':
      return { tab: a, js: [b, ...rest].join(' ') };
    case 'cdp':
      return { tab: a, method: b, params: rest[0] };
    case 'upload':
      // Resolved here, from where the agent is: the service runs in BrowserBear's folder.
      return { tab: a, ref: b, files: rest.map((f) => path.resolve(f)) };
    case 'download':
      return { tab: a, url: b, filename: rest[0] };
    case 'secret':
      return { tab: a, ref: b, css: flags.css, text: flags.text, nth: nth(flags) };
    case 'dialog':
      return { tab: a, action: b, text: rest.join(' ') || undefined };
    default:
      return null;
  }
}
