// A Chrome profile nobody has signed in to connects with no email, so
// BrowserBear can't match it to Chrome's list of profiles. A stranger's first
// profile is often like that (Tinker Desk, 11 Dec 2026): `profiles` said it
// wasn't connected, and the short id errors printed for it was refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startBear } from './harness.mjs';

test('a profile not signed in to Chrome is listed and found by its short id', async (t) => {
  const { browserbear } = await startBear(t, ({ op }) => (op === 'tabs' ? [] : true), {}, { instance: '9f1a402cdeadbeef', email: '' });
  const out = await browserbear('profiles');
  assert.match(out, /○ Work \(me@example\.com, Profile 2\): extension not connected/);
  assert.match(out, /● 9f1a402c: a profile not signed in to Chrome.*--profile 9f1a402c/);
  assert.match(await browserbear('tabs', '--profile', '9f1a402c'), /^9f1a402c:/);
  assert.match(await browserbear('tabs', '--profile', '9F1A402C'), /^9f1a402c:/);
});
