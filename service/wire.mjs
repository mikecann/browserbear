// The two wire formats BrowserBear speaks, and where its files live.
//  - Chrome native messaging: 4-byte little-endian length, then JSON.
//  - Everything on the local socket: one JSON object per line.
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const HOME = process.env.BROWSERBEAR_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'BrowserBear');
export const SOCKET = path.join(HOME, 'browserbear.sock');
export const LOGS = path.join(HOME, 'logs');
export const OUT = path.join(HOME, 'out'); // screenshots and page dumps

export function encodeNative(msg) {
  const body = Buffer.from(JSON.stringify(msg));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

// Feed it chunks from stdin; it calls onMessage once per complete frame.
export function nativeReader(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      onMessage(JSON.parse(body.toString('utf8')));
    }
  };
}

// Sockets hand over bytes in pieces that can end inside a character, so they're
// decoded across pieces: decoding each on its own turned "—" and "🐻" in a page
// that came in more than 8 KB at a time into "���". A line that isn't JSON is
// skipped: thrown from a socket's data handler it took the whole service, and
// every agent's commands, down with it.
export function lineReader(onMessage) {
  const decoder = new StringDecoder('utf8');
  let parts = []; // the line so far, joined once it ends, so a long one isn't rescanned per piece
  return (chunk) => {
    let text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let nl;
    while ((nl = text.indexOf('\n')) >= 0) {
      parts.push(text.slice(0, nl));
      const line = parts.join('');
      parts = [];
      text = text.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      // A message is an object: a bare null or number would throw in the handler.
      if (msg && typeof msg === 'object') onMessage(msg);
    }
    if (text) parts.push(text);
  };
}

export const line = (msg) => JSON.stringify(msg) + '\n';
