// Random runs of looks at a handed-over tab, checked against what the wait
// promises: it can't finish on a sign-in page or before the page has settled,
// --until means exactly what it says, and "already true" only at the start.
import assert from 'node:assert/strict';
import { check, gen } from './prop.mjs';
import { createHandoffWatch, urlMatches, looksLikeSignIn, UntilAlreadyMet } from '../service/handoff-wait.mjs';

const URLS = [
  'https://app.example.com/start',
  'https://app.example.com/start?state=2',
  'https://app.example.com/start#/billing',
  'https://app.example.com/start#top',
  'https://app.example.com/done',
  'https://accounts.google.com/signin/v2',
  'https://app.example.com/login',
  'chrome-error://chromewebdata/',
  'not a url',
];
const lookGen = gen.record({
  url: gen.pick(URLS),
  title: gen.constant('t'),
  status: gen.pick(['complete', 'loading']),
  text: gen.pick([null, true, false]),
  loadError: gen.frequency([[9, gen.constant(false)], [1, gen.constant(true)]]),
  signInForm: gen.pick([null, false, true]),
  bear: gen.frequency([[15, gen.constant(false)], [1, gen.constant(true)]]),
  doneClicked: gen.frequency([[20, gen.constant(false)], [1, gen.constant(true)]]),
  dt: gen.pick([1500, 1500, 1500, 300, 4000, 16000]),
});
const run = gen.record({
  untilUrl: gen.pick([undefined, undefined, 'app.example.com/done', 'https://app.example.com/*', '*/done', 'nowhere']),
  untilText: gen.pick([undefined, undefined, 'Thanks']),
  looks: gen.array(lookGen, { min: 1, max: 40 }),
});

// Feeds the looks in until one finishes it; returns what happened at each.
function play({ untilUrl, untilText, looks }) {
  const start = 1_000_000;
  const watch = createHandoffWatch({ untilUrl, untilText, start });
  let at = start;
  const out = [];
  for (const [i, look] of looks.entries()) {
    at += look.dt;
    let why = null, threw = null;
    try {
      why = watch.see(look, at);
    } catch (e) {
      threw = e;
    }
    out.push({ i, at, look, why, threw });
    if (why || threw) break;
  }
  return out;
}

check('a Done click finishes it, whatever came before', run, (r) => {
  const steps = play(r);
  const last = steps.at(-1);
  if (last.look.doneClicked) assert.equal(last.why, 'they clicked Done in the tab');
}, { runs: 2000 });

check('only UntilAlreadyMet is ever thrown, only with --until, and never after the start', run, (r) => {
  for (const s of play(r)) {
    if (!s.threw) continue;
    assert.ok(s.threw instanceof UntilAlreadyMet, s.threw.stack);
    assert.ok(r.untilUrl || r.untilText);
    assert.ok(s.i <= 10, `thrown on look ${s.i + 1}`);
  }
}, { runs: 2000 });

check('with --until it finishes only on a look that is what was asked for', run, (r) => {
  if (!r.untilUrl && !r.untilText) return;
  const last = play(r).at(-1);
  if (!last.why || last.look.doneClicked || last.look.bear) return;
  if (r.untilUrl) assert.ok(urlMatches(r.untilUrl, last.look.url), `${last.look.url} vs ${r.untilUrl}`);
  if (r.untilText) assert.equal(last.look.text, true);
}, { runs: 2000 });

check('without --until it never finishes on a sign-in page, a failed load, or before the page settles', run, (r) => {
  if (r.untilUrl || r.untilText) return;
  const steps = play(r);
  const last = steps.at(-1);
  if (!last.why || last.look.doneClicked || last.look.bear) return;
  assert.ok(!looksLikeSignIn(last.look.url) && !last.look.signInForm, last.look.url);
  assert.ok(!last.look.loadError);
  // The page it ended on has been that page for at least 2.5 s of looks.
  const page = (u) => { try { const x = new URL(u); return x.origin + x.pathname + (/^#[/!]/.test(x.hash) ? x.hash : ''); } catch { return u; } };
  let since = last.at;
  for (let k = steps.length - 1; k >= 0 && page(steps[k].look.url) === page(last.look.url); k--) since = steps[k].at;
  assert.ok(last.at - since >= 2500, `finished after ${last.at - since} ms on ${last.look.url}`);
}, { runs: 2000 });

check('the same looks always give the same answer', run, (r) => {
  const strip = (steps) => steps.map((s) => [s.why, s.threw?.message]);
  assert.deepEqual(strip(play(r)), strip(play(r)));
}, { runs: 300 });

const piece = gen.string({ chars: 'abc./:-?=#', max: 12 });
check('a --until-url with no * matches any address holding it; with * the whole address', gen.record({ pre: piece, mid: piece, post: piece }), ({ pre, mid, post }) => {
  const url = `https://${pre}${mid}${post}`;
  assert.ok(urlMatches(mid, url));
  assert.ok(urlMatches(`${pre}${mid}*`, url));
  assert.ok(urlMatches(`https://${pre}*${post}`, url));
  assert.ok(urlMatches('*', url));
  assert.equal(urlMatches(`${pre}${mid}${post}x*`, url), false);
}, { runs: 1000 });

check('looksLikeSignIn never throws', gen.string({ chars: 'ahtps:/.loginx%[]@?#', max: 30 }), (s) => {
  assert.equal(typeof looksLikeSignIn(s), 'boolean');
});

check("moving the tab back to BrowserBear's window finishes it, from any start", run, (r) => {
  const steps = play(r);
  const firstBear = steps.findIndex((s) => s.look.bear);
  if (firstBear <= 0 || steps[0].look.bear) return;
  // Anything before it that finished or threw ends the run first.
  const s = steps[firstBear];
  if (s.look.doneClicked) return;
  assert.equal(s.why, "they moved it back to BrowserBear's window");
}, { runs: 2000 });
