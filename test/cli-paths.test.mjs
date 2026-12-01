// Paths an agent gives the CLI are its own: relative to where it ran the
// command, not to the service, which runs in BrowserBear's folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { root, startBear } from './harness.mjs';

const run = promisify(execFile);

test("upload takes a relative path from the agent's folder", async (t) => {
  const { env } = await startBear(t, ({ op }) => {
    if (op === 'tabs') return [{ tabId: 1, url: 'https://example.com/', title: 'Example', active: true, agent: true, bear: true }];
    throw new Error(`no ${op} here`);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserbear-cwd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'talk.mp3'), 'abcd');
  const upload = (file) => run(process.execPath, [path.join(root, 'cli.mjs'), 'upload', '1', '#file', file], { env, cwd: dir });
  // It gets as far as the page (which this fake can't do), rather than "no such file".
  const err = await upload('talk.mp3').then(() => null, (e) => e.stderr);
  assert.doesNotMatch(err ?? '', /no such file/);
  // And a missing one is named where the agent would look for it.
  await assert.rejects(upload('missing.mp3'), (e) => e.stderr.includes(`no such file: ${path.join(fs.realpathSync(dir), 'missing.mp3')}`) || e.stderr.includes(`no such file: ${path.join(dir, 'missing.mp3')}`));
});
