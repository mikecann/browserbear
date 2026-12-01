#!/usr/bin/env node
// Plays the agents' browser's host (agent/agent-host.mjs) for the service,
// which starts it as BROWSERBEAR_AGENT_HOST, so tests never start the real
// one: that starts Helium. Like the real one it writes its pid to
// agent/host.pid, and each start adds its pid to agent/fake-starts. It knows
// no tabs and opens tab 1001. SIGUSR2 drops its connection to the service and
// brings it back FAKE_AGENT_AWAY_MS later (3 s), as a host in its reconnect
// backoff after a service restart would be; any other close ends it.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { HOME, SOCKET, line, lineReader } from '../../service/wire.mjs';

const DIR = path.join(HOME, 'agent');
fs.mkdirSync(DIR, { recursive: true });
fs.appendFileSync(path.join(DIR, 'fake-starts'), `${process.pid}\n`);
fs.writeFileSync(path.join(DIR, 'host.pid'), String(process.pid));

let sock = null;
let away = false;
function connect() {
  away = false;
  sock = net.connect(SOCKET, () => sock.write(line({ type: 'hello', instance: 'agent-chrome', email: null, name: 'agent', browser: 'Fake', version: 'agent' })));
  sock.on(
    'data',
    lineReader((msg) => {
      if (msg.id === undefined) return;
      const result = msg.op === 'tabs' ? [] : msg.op === 'open' ? { tabId: 1001, url: msg.args.url, title: 'Opened', active: true, agent: true, bear: true } : msg.op === 'cdp' ? {} : true;
      sock.write(line({ id: msg.id, ok: true, result }));
    }),
  );
  sock.on('close', () => away || process.exit(0));
  sock.on('error', () => {});
}
process.on('SIGUSR2', () => {
  away = true;
  sock.destroy();
  setTimeout(connect, Number(process.env.FAKE_AGENT_AWAY_MS) || 3000);
});
connect();
