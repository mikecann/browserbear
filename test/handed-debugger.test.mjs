// A tab handed to the user is theirs to work in, so BrowserBear keeps out of
// its way there. On 2 Dec 2026 Stripe's "Create key" asked for a passkey in
// Mike's own tab, handed to him. 1Password's prompt for it cut the debugger
// off (Chrome does that when another extension's frame appears), the agent's
// next look had the extension clear the frame to get back in, and Stripe
// waited on a prompt nobody could see. The agent was also watching the tab
// with eval every 5 s, which kept the debugger on it the whole time.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { startBear, root } from './harness.mjs';

test('frames are kept in handed tabs, release detaches, and looking at a handed tab says so', async (t) => {
  const cdp = [];
  const detached = [];
  let clearOnce = false;
  let clearThenFail = false;
  const { env, fromExtension } = await startBear(t, ({ op, args }) => {
    if (op === 'tabs') {
      return [
        { tabId: 4, url: 'https://dashboard.stripe.example/apikeys', title: 'API keys', active: true, agent: false, bear: false },
        { tabId: 5, url: 'https://agent.example/', title: 'Agent', active: true, agent: true, bear: true },
      ];
    }
    if (op === 'handoff') return { tabId: args.tabId, url: 'https://dashboard.stripe.example/apikeys', title: 'API keys', active: true };
    if (op === 'detach') return detached.push(args.tabId), true;
    if (op === 'cdp') {
      cdp.push([args.tabId, args.method, args.frames]);
      // The extension clearing a frame that kept it out, as it does on its way in.
      if (clearOnce && args.method === 'Runtime.evaluate') {
        clearOnce = false;
        fromExtension({ type: 'event', event: 'cleared', tabId: args.tabId, ids: ['aeblfdkhhhdcdjpifhhbdiojplfjncoa'] });
      }
      if (clearThenFail && args.method === 'Runtime.evaluate' && /title/.test(args.params?.expression)) {
        clearThenFail = false;
        fromExtension({ type: 'event', event: 'cleared', tabId: args.tabId, ids: ['aeblfdkhhhdcdjpifhhbdiojplfjncoa'] });
        throw new Error("another extension's frame (aeblfdkhhhdcdjpifhhbdiojplfjncoa) appeared mid-command and Chrome detached BrowserBear. It's cleared now; snap to see whether the command ran");
      }
      if (args.method === 'Runtime.evaluate') return { result: { type: 'string', value: 'page' } };
      return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' } }] };
    }
    return true;
  });
  const run = (...a) => promisify(execFile)(process.execPath, [path.join(root, 'cli.mjs'), ...a], { env });
  const framesSent = (tab) => [...new Set(cdp.filter(([id]) => id === tab).map(([, , f]) => f ?? null))];

  // An agent's own tab: its frames may be cleared.
  const plain = await run('eval', '5', 'document.title');
  assert.deepEqual(framesSent(5), ['clear']);
  assert.equal(plain.stderr, '');
  // When it had to clear one to get in, the agent hears of it, and what to do
  // if that was a prompt the page waits on.
  clearOnce = true;
  const cleared = await run('eval', '5', 'document.title');
  assert.match(cleared.stderr, /note: another extension's frame \(aeblfdkhhhdcdjpifhhbdiojplfjncoa\) was in tab 5 .*cleared it.*passkey.*reload it.*handoff 5 --wait/);
  assert.equal((await run('eval', '5', 'document.title')).stderr, '', 'only the command it happened in');
  // A frame that came mid-command fails it, and the note still comes.
  clearThenFail = true;
  await assert.rejects(run('eval', '5', 'document.title'), (e) => {
    assert.match(e.stderr, /note: another extension's frame .* was in tab 5 .*passkey/);
    assert.match(e.stderr, /appeared mid-command/);
    return true;
  });

  // Mike's tab, lent with claim: the agent's to clear frames in.
  await run('claim', '4');
  cdp.length = 0;
  const lent = await run('eval', '4', 'document.title');
  assert.deepEqual(framesSent(4), ['clear']);
  assert.doesNotMatch(lent.stderr, /handed to the user/);

  // Handed to him: kept, and a look says it attached the debugger anyway.
  await run('handoff', '4');
  cdp.length = 0;
  const look = await run('eval', '4', 'document.title');
  assert.equal(look.stdout.trim(), 'page');
  assert.deepEqual(framesSent(4), ['keep']);
  assert.match(look.stderr, /note: tab 4 is handed to the user, and this attached BrowserBear's debugger to it.*handoff 4 --wait watches without it/);

  // release lets go of the debugger now, not when it's been idle 30 s.
  assert.match((await run('release', '4')).stdout, /let go of tab 4; its marks are off and BrowserBear's debugger has let go of it/);
  assert.deepEqual(detached, [4]);

  // An extension too old to keep frames would clear the user's prompt, so a
  // handed tab is off limits to the debugger there, unless they've finished.
  fromExtension({ type: 'hello', instance: 'inst-1', email: 'me@example.com', version: '0.3.8' });
  await new Promise((r) => setTimeout(r, 300));
  cdp.length = 0;
  await assert.rejects(run('eval', '4', 'document.title'), (e) => {
    assert.match(e.stderr, /tab 4 is handed to the user, and .*BrowserBear extension \(0\.3\.8\) is too old to leave their password manager alone there.*handoff 4 --wait.*--user-tab/);
    return true;
  });
  // claim takes a look too, so it's kept out the same way.
  await assert.rejects(run('claim', '4'), (e) => (assert.match(e.stderr, /too old to leave their password manager alone/), true));
  assert.deepEqual(cdp, []);
  assert.equal((await run('eval', '4', 'document.title', '--user-tab')).stdout.trim(), 'page');
  // Not the agent's own tabs.
  assert.equal((await run('eval', '5', 'document.title')).stdout.trim(), 'page');
});
