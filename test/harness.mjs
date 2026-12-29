// Starts the real host (which starts the real service) with the test playing
// the extension: onOp answers each { id, op, args } the host passes on.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { encodeNative, line, lineReader, nativeReader } from '../service/wire.mjs';

export const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = promisify(execFile);

export async function startBear(t, onOp, extraEnv = {}, { instance = 'inst-1', email = 'me@example.com', main = email } = {}) {
  // Short path: Unix socket paths are capped at 104 bytes on macOS.
  const home = fs.mkdtempSync(path.join('/tmp', 'browserbear-'));
  const localState = path.join(home, 'Local State');
  fs.writeFileSync(localState, JSON.stringify({ profile: { info_cache: { 'Profile 2': { name: 'Work', user_name: 'me@example.com' } } } }));
  // Set up as someone using their own Chrome has it. main: null is a fresh install.
  if (main) fs.writeFileSync(path.join(home, 'main-profile'), `${main}\n`);
  // No real Threadbear: tests that want one pass a fake tb and a thread id.
  // A fake Chrome too, so a profile that isn't connected never opens a window
  // in the real one. Its Profiles menu is empty unless a test sets FAKE_MENU.
  const env = {
    ...process.env,
    BROWSERBEAR_HOME: home,
    BROWSERBEAR_CHROME_LOCAL_STATE: localState,
    BROWSERBEAR_CHROME_CTL: path.join(root, 'test', 'fakes', 'chrome-ctl.mjs'),
    BROWSERBEAR_TB: '',
    THREADBEAR_THREAD_ID: '',
    // Nor the real agents' browser, on its real port, for a command that names
    // no profile: startAgentBear is for that, with a port of its own.
    BROWSERBEAR_AGENT_HOST: path.join(root, 'test', 'fakes', 'agent-host.mjs'),
    BROWSERBEAR_AGENT_APP: '/nonexistent/No Browser.app',
    BROWSERBEAR_AGENT_PORT: '9',
    // This user has the screen, whoever really does while the tests run: a file
    // of theirs stands in for /dev/console.
    BROWSERBEAR_CONSOLE: localState,
    ...extraEnv,
  };

  const host = spawn(process.execPath, [path.join(root, 'host', 'browserbear-host.mjs'), 'chrome-extension://x/'], { env });
  const notices = []; // { type } messages from the host and service, for the setup page
  const reply = (msg) => host.stdin.write(encodeNative(msg));
  host.stdout.on(
    'data',
    nativeReader(async (msg) => {
      if (msg.type) return notices.push(msg);
      try {
        reply({ id: msg.id, ok: true, result: await onOp(msg) });
      } catch (e) {
        reply({ id: msg.id, ok: false, error: e.message });
      }
    }),
  );
  reply({ type: 'hello', instance, email, version: 'test' });

  const browserbear = (...a) => run(process.execPath, [path.join(root, 'cli.mjs'), ...a], { env }).then((r) => r.stdout.trim());
  t.after(async () => {
    const status = JSON.parse(await browserbear('status').catch(() => '{}'));
    host.kill();
    if (status.pid) process.kill(status.pid);
    fs.rmSync(home, { recursive: true, force: true });
  });

  // The host starts the service; wait for the profile to show up.
  // Asked of status, as profiles is refused on Linux.
  for (let i = 0; i < 40 && !JSON.parse(await browserbear('status').catch(() => '{}')).profiles?.length; i++) await new Promise((r) => setTimeout(r, 150));
  const profiles = await browserbear('profiles').catch(() => '');
  return { browserbear, notices, profiles, home, env, fromExtension: reply };
}

export const CHROME = process.env.CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome-stable');
// For tests of the user's own Chrome, or of what only a Mac can be asked for.
export const macOnly = process.platform !== 'darwin' && 'Mac only';
export const noUserChrome = process.platform !== 'darwin' && "needs the user's own Chrome, which a Linux machine doesn't have";
export const noUser = process.platform !== 'darwin' && "needs the user at the screen, which a Linux machine doesn't have";
// The same Chrome as BROWSERBEAR_AGENT_APP takes it: the .app it's in.
export const AGENT_APP = CHROME.replace(/(\.app)\/.*$/, '$1');

// Every Chrome the tests start gets this. Without it Chrome reads its cookie key
// from the login keychain, and on a build macOS hasn't seen before (each new
// Playwright Chromium) that pops a "wants to use Chromium Safe Storage" password
// prompt on Mike's screen for every launch, while the launch sits waiting on it.
// Playwright passes it too; the tests launch Chrome themselves, so they must.
// Linux's own, a desktop keyring, holds up the first page 25 s where there's no desktop.
const NO_KEYCHAIN = process.platform === 'darwin' ? '--use-mock-keychain' : '--password-store=basic';

// A real headless Chrome, and a send(method, params, sessionId) for its CDP.
export async function headlessChrome(t) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'browserbear-chrome-'));
  const chrome = spawn(CHROME, ['--headless', NO_KEYCHAIN, '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    // Chrome keeps writing to its profile until it has really gone.
    const gone = new Promise((r) => chrome.once('exit', r));
    chrome.kill();
    await gone;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  const portFile = path.join(profile, 'DevToolsActivePort');
  // Chrome writes the port, then the path, so wait for both.
  const read = () => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').split('\n') : []);
  for (let i = 0; i < 100 && !read()[1]; i++) await new Promise((r) => setTimeout(r, 100));
  const [port, wsPath] = read();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  t.after(() => ws.close());
  let next = 1;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    msg.error ? w.reject(new Error(msg.error.message)) : w.resolve(msg.result);
  };
  return (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

// startBear, whose --profile agent is the real host (agent/agent-host.mjs) and
// a real windowless Chrome, on a port and in a folder of the test's own.
// browsers() is the browser processes running on that folder.
export async function startAgentBear(t, onOp = ({ op }) => (op === 'tabs' ? [] : true), extraEnv = {}) {
  let bear = null;
  const processes = () => execFileSync('/bin/ps', ['-A', '-ww', '-o', 'pid=,args=']).toString().split('\n')
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m) => bear && m?.[2].includes(`--user-data-dir=${bear.home}/`)).map(([, pid, args]) => ({ pid: Number(pid), args }));
  // Registered first, so it runs before startBear removes the folder. The host
  // goes when its browser does.
  t.after(async () => {
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      for (const { pid } of processes()) try { process.kill(pid, signal); } catch {}
      for (let i = 0; i < 50 && processes().length; i++) await new Promise((r) => setTimeout(r, 100));
    }
  });
  const port = await freePort();
  bear = await startBear(t, onOp, { BROWSERBEAR_AGENT_HOST: '', BROWSERBEAR_AGENT_APP: AGENT_APP, BROWSERBEAR_AGENT_PORT: String(port), BROWSERBEAR_AGENT_FLAGS: NO_KEYCHAIN, BROWSERBEAR_AGENT_WINDOW: '', ...extraEnv }, { main: null });
  const rpc = (cmd, args = {}, thread = 'thread-one') => new Promise((resolve, reject) => {
    const conn = net.createConnection(path.join(bear.home, 'browserbear.sock'));
    conn.on('connect', () => conn.write(line({ id: 1, cmd, args, thread })));
    conn.on('data', lineReader((m) => { conn.end(); m.ok ? resolve(m.result) : reject(new Error(m.error)); }));
    conn.on('error', reject);
  });
  const agentFile = (name) => path.join(bear.home, 'agent', name);
  return {
    ...bear, port, rpc, agentFile,
    // The browser's own process, not its helpers (--type=renderer and so on).
    browsers: () => processes().filter(({ args }) => !args.includes(' --type=')),
    tabsFile: () => JSON.parse(fs.readFileSync(agentFile('tabs.json'), 'utf8')),
    log: () => fs.readFileSync(agentFile('host.log'), 'utf8'),
  };
}

// Playwright's Chromium, or nothing: branded Chrome won't load unpacked
// extensions from the command line. Builds are tried newest first on a real
// page and the first that loads it is used, so a broken install is skipped
// rather than failing every test. (On 17 Nov chromium-1255 looked broken, but it
// was only stuck on the keychain prompt NO_KEYCHAIN now avoids.)
// BROWSERBEAR_CFT names one outright.
const CACHE = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
const binaryIn = (build) => path.join(CACHE, build, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
const builds = () =>
  (fs.existsSync(CACHE) ? fs.readdirSync(CACHE) : [])
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort((a, b) => b.split('-')[1] - a.split('-')[1]) // numerically: 999 is older than 1000
    .map(binaryIn)
    .filter((f) => fs.existsSync(f));

// Probing takes a few seconds a build, so each answer is kept, keyed by the
// binary's path and when it was installed: a reinstall is asked again.
// v2: answers from before NO_KEYCHAIN were keychain hangs, not broken builds.
const PROBED = path.join(os.tmpdir(), 'browserbear-cft-probe-v2.json');

// Whether a build loads a page from a local server headless, as the tests do.
async function loads(binary) {
  const server = http.createServer((req, res) => res.end('<p>browserbear-probe-ok</p>'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'browserbear-probe-'));
  try {
    // --dump-dom prints the page once it's loaded. A broken build prints
    // nothing and hangs on teardown, hence the timeout.
    const { stdout } = await run(binary, ['--headless=new', NO_KEYCHAIN, '--no-first-run', `--user-data-dir=${profile}`, '--dump-dom', `http://127.0.0.1:${server.address().port}/`], { timeout: 30_000 }).catch((e) => e);
    return String(stdout || '').includes('browserbear-probe-ok');
  } finally {
    server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function pickChromium() {
  if (process.env.BROWSERBEAR_CFT) return fs.existsSync(process.env.BROWSERBEAR_CFT) ? process.env.BROWSERBEAR_CFT : null;
  let seen = {};
  try {
    seen = JSON.parse(fs.readFileSync(PROBED, 'utf8'));
  } catch {}
  for (const binary of builds()) {
    const key = `${binary}@${fs.statSync(binary).mtimeMs}`;
    if (!(key in seen)) {
      seen[key] = await loads(binary);
      // Written whole and renamed, as test files run in parallel processes.
      const tmp = `${PROBED}.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(seen));
      fs.renameSync(tmp, PROBED);
      if (!seen[key]) console.error(`harness: skipping ${binary}: it can't load a page (see test/harness.mjs)`);
    }
    if (seen[key]) return binary;
  }
  // The installed Chrome can do it on Linux, over a pipe (loadUnpacked). The
  // Mac could too, but its tests stay on Playwright's.
  return process.platform === 'linux' && fs.existsSync(CHROME) ? CHROME : null;
}

// Branded Chrome ignores --load-extension, but takes one from whoever holds the
// pipe it was started with.
async function loadUnpacked(chrome, dir) {
  const [to, from] = [chrome.stdio[3], chrome.stdio[4]];
  const answer = new Promise((resolve, reject) => {
    let got = '';
    from.on('data', (d) => (got += d).includes('\0') && resolve(JSON.parse(got.split('\0')[0])));
    from.once('close', () => reject(new Error(`Chrome went before it loaded ${dir}`)));
  });
  to.write(`${JSON.stringify({ id: 1, method: 'Extensions.loadUnpacked', params: { path: dir } })}\0`);
  const { error } = await answer;
  if (error) throw new Error(`Chrome didn't load ${dir}: ${error.message}`);
  from.removeAllListeners('data');
}

export const CFT = await pickChromium();
const BEAR_ID = 'iljcldkflmlnmfhbllafbbfnchhoccok'; // from the manifest's key

// The real extension in Chrome for Testing, and an inWorker(expression) that
// runs in its service worker, resolving to its value or rejecting with its error.
export async function extensionInChrome(t, otherExtensions = []) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'browserbear-cft-'));
  const dirs = [path.join(root, 'extension'), ...otherExtensions];
  const exts = dirs.join(',');
  const branded = CFT === CHROME;
  const chrome = spawn(CFT, ['--headless=new', NO_KEYCHAIN, '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', ...(branded ? ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging'] : [`--disable-extensions-except=${exts}`, `--load-extension=${exts}`]), 'about:blank'], { stdio: branded ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore' });
  t.after(async () => {
    const gone = new Promise((r) => chrome.once('exit', r));
    chrome.kill();
    await gone;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const read = () => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').split('\n') : []);
  // Chrome for Testing can take a while on its first start.
  for (let i = 0; i < 400 && !read()[1]; i++) await new Promise((r) => setTimeout(r, 100));
  const [port, wsPath] = read();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  t.after(() => ws.close());
  if (branded) for (const dir of dirs) await loadUnpacked(chrome, dir);
  let next = 1;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });

  let worker;
  for (let i = 0; i < 50 && !worker; i++) {
    const { result } = await send('Target.getTargets');
    worker = result.targetInfos.find((x) => x.type === 'service_worker' && x.url.includes(BEAR_ID));
    if (!worker) await new Promise((r) => setTimeout(r, 200));
  }
  if (!worker) throw new Error("BrowserBear's service worker never started");
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  const inWorker = async (expression) => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  // Attaching can beat the worker's own start, when it has no chrome.* yet.
  for (let i = 0; i < 50 && !(await inWorker("typeof ops !== 'undefined' && !!globalThis.chrome?.tabs")); i++) await new Promise((r) => setTimeout(r, 100));
  return inWorker;
}
