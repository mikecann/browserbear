// Native messaging host. Chrome starts one of these per profile whose BrowserBear
// extension calls connectNative, and kills it when the port closes. It just
// relays: Chrome frames on stdin/stdout <-> JSON lines on the service socket.
// It never exits on its own while Chrome is connected, because an open port is
// what keeps the extension's service worker awake.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME, LOGS, SOCKET, encodeNative, line, lineReader, nativeReader } from '../service/wire.mjs';

fs.mkdirSync(LOGS, { recursive: true, mode: 0o700 });
const logFile = fs.createWriteStream(path.join(LOGS, 'host.log'), { flags: 'a' });
// stdout belongs to Chrome, so nothing may be printed: log to the file only.
const log = (...a) => logFile.write(`${new Date().toISOString()} [${process.pid}] ${a.join(' ')}\n`);

let sock = null;
let hello = null; // resent on every reconnect, so a restarted service knows us
const queue = [];
// Chrome starts the host with the caller's origin, so even an extension too
// old to say its id has one: the service tells copies of BrowserBear apart by it.
const extensionId = /^chrome-extension:\/\/([^/]+)/.exec(process.argv[2] || '')?.[1] || null;

process.stdin.on(
  'data',
  nativeReader((msg) => {
    if (msg.type === 'hello') {
      msg = { ...msg, extensionId: msg.extensionId || extensionId };
      hello = msg;
    }
    if (sock) sock.write(line(msg));
    else queue.push(msg);
  }),
);
process.stdin.on('end', () => {
  log('chrome closed the port');
  process.exit(0);
});

// Chrome shuts the port on a message over 1 MB, and with it every call in
// flight in this profile (a `type -` of a long file). That one call fails
// instead, said back to the service as the extension's answer would be.
const CHROME_MAX = 1024 * 1024;
const toChrome = (msg) => {
  const frame = encodeNative(msg);
  if (frame.length - 4 <= CHROME_MAX) return process.stdout.write(frame);
  log('too big for Chrome:', msg.op, frame.length);
  if (msg.id != null && sock) sock.write(line({ id: msg.id, ok: false, error: `${msg.op} is too big to send to Chrome (${Math.ceil(frame.length / 1024)} KB; it takes 1 MB at most)` }));
};
// Tells the extension's setup page how far the chain gets. The first one also
// proves Chrome managed to start this host.
let serviceUp = null;
const sayService = (up) => {
  if (serviceUp === up) return;
  serviceUp = up;
  toChrome({ type: 'service', up });
};

// Once per few seconds at most. Cleared on every failed connect, it started
// another service on each retry (250 ms, 500 ms, ...) until one listened, and
// two starting at once over a stale socket could cut each other off.
const START_EVERY_MS = 5_000;
let startedAt = 0;
function startService() {
  if (Date.now() - startedAt < START_EVERY_MS) return;
  startedAt = Date.now();
  const service = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'service', 'service.mjs');
  log('starting service', service);
  spawn(process.execPath, [service], { detached: true, stdio: 'ignore', cwd: HOME }).unref();
}

function connect(delay = 0) {
  setTimeout(() => {
    const s = net.createConnection(SOCKET);
    s.on('connect', () => {
      log('connected to service');
      // Back to a quick retry next time: left doubled, a host took 5 s to come
      // back after every restart once the service had restarted a few times.
      delay = 0;
      sock = s;
      sayService(true);
      if (hello) s.write(line(hello));
      for (const m of queue.splice(0)) if (m !== hello) s.write(line(m));
    });
    s.on('data', lineReader(toChrome));
    s.on('error', (e) => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') startService();
      else log('socket error', e.message);
    });
    s.on('close', () => {
      if (sock === s) log('service went away');
      sock = null;
      sayService(false);
      connect(Math.min(5000, delay * 2 || 250));
    });
  }, delay);
}

log('host up', process.argv.slice(2).join(' '));
sayService(false);
connect();
