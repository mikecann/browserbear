// Starting the agents' browser's host. Two hosts answering as the one browser
// knock each other off the service for as long as it runs, so one that's only
// reconnecting is waited for, not joined by a second (sweep, 1 Dec 2026). The
// host here is test/fakes/agent-host.mjs; the real one would start Helium.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { root, startBear } from './harness.mjs';

const until = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await check()) return;
  throw new Error('timed out waiting');
};

async function bear(t) {
  const b = await startBear(t, ({ op }) => (op === 'tabs' ? [] : true), {
    BROWSERBEAR_AGENT_HOST: path.join(root, 'test', 'fakes', 'agent-host.mjs'),
    // Never the real browser, even if the fake weren't used.
    BROWSERBEAR_AGENT_APP: '/nonexistent/No Browser.app',
    BROWSERBEAR_AGENT_PORT: '9',
  });
  const dir = path.join(b.home, 'agent');
  fs.mkdirSync(dir, { recursive: true });
  const starts = () => (fs.existsSync(path.join(dir, 'fake-starts')) ? fs.readFileSync(path.join(dir, 'fake-starts'), 'utf8').trim().split('\n').map(Number) : []);
  t.after(() => starts().forEach((pid) => { try { process.kill(pid); } catch {} }));
  // The lock of a host that has gone, so the first ask doesn't wait for it.
  fs.writeFileSync(path.join(dir, 'host.pid'), String(spawnSync(process.execPath, ['-e', '']).pid));
  const connected = async () => JSON.parse(await b.browserbear('status')).profiles.includes('agent');
  return { ...b, starts, connected };
}

test("a host that's only reconnecting is waited for, not joined by a second", async (t) => {
  const { browserbear, starts, connected } = await bear(t);
  assert.match(await browserbear('tabs', '--profile', 'agent'), /^agent:/);
  assert.equal(starts().length, 1);

  // Dropped, and back in 3 s, as after a service restart.
  process.kill(starts()[0], 'SIGUSR2');
  await until(async () => !(await connected()));
  assert.match(await browserbear('tabs', '--profile', 'agent'), /^agent:/);
  assert.equal(starts().length, 1, 'a second host was started');
});

test('a host that has gone is started again at once, without waiting for it', async (t) => {
  const { browserbear, starts, connected } = await bear(t);
  await browserbear('tabs', '--profile', 'agent');
  process.kill(starts()[0], 'SIGTERM');
  await until(async () => !(await connected()));
  const at = Date.now();
  assert.match(await browserbear('tabs', '--profile', 'agent'), /^agent:/);
  assert.equal(starts().length, 2);
  assert.ok(Date.now() - at < 5000, `took ${Date.now() - at} ms`);
});
