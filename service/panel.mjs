// Threadbear's Browser panel: a list of a thread's pages, each with a still of
// the page and a button that brings its real window forward. Since 8 Nov 2026
// the panel doesn't stream pages or send input into them: Mike didn't like a
// page mirrored into Threadbear, so the pages live in real windows (the agents'
// browser, agent/agent-host.mjs, or BrowserBear's window in his own Chrome).
// It all goes over the same private socket as the CLI, and only the thread a
// page belongs to can see its still or bring it forward.
import fs from 'node:fs';
import path from 'node:path';

const AGENT = 'agent-chrome';
// How old a still can be before the panel's next ask takes a new one. The
// agents' browser takes one in about 40 ms. A page in Mike's own Chrome goes
// through the extension's debugger, which keeps Chrome's "started debugging"
// bar up, so those are taken far less often, and never once he has the tab.
const FRESH_MS = { agent: 3_000, chrome: 20_000 };

export function createPanel({ home, profiles, call, mark, handed = () => false, beforeStill = async () => {}, sameProfile = (a, b) => a === b, learnNames = async () => {} }) {
  const file = path.join(home, 'panel-tabs.json');
  let saved = [];
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const key = (instance, tabId) => `${instance}/${tabId}`;
  const tabs = new Map((Array.isArray(saved) ? saved : []).filter(t => t.instance && t.tabId != null)
    .map(t => [key(t.instance, t.tabId), { tabId: t.tabId, thread: t.thread, instance: t.instance, openedAt: t.openedAt || Date.now(), handoffs: t.handoffs || 0, handoffAt: t.handoffAt }]));
  const stills = new Map(); // key -> { data, at } or a promise of one
  const persist = () => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify([...tabs.values()]), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  const profileFor = t => profiles().find(p => p.instance === t.instance);
  // The thread's own page, with the exact profile it's in: the same tab number
  // can be in the agents' browser and in one of Mike's profiles.
  const ownTab = (thread, tabId, instance) => {
    const own = tabs.get(key(instance || AGENT, Number(tabId)));
    if (!thread || !own || own.thread !== thread) throw new Error('This page belongs to another thread, or is no longer open.');
    const profile = profileFor(own);
    if (!profile) throw new Error('This browser profile is not connected to BrowserBear.');
    return { own, profile };
  };

  function remember(tabId, thread, instance, fresh = false) {
    if (!thread) return;
    const previous = tabs.get(key(instance, tabId));
    if (!fresh && previous?.thread === thread) return;
    tabs.set(key(instance, tabId), { tabId, thread, instance, openedAt: Date.now(), handoffs: previous?.handoffs || 0 });
    stills.delete(key(instance, tabId));
    persist();
  }

  async function state() {
    const rows = await Promise.all(profiles().map(async p => {
      const list = await call(p, 'tabs', {}, 5_000).catch(() => null);
      if (!list) return [];
      const byId = new Map(list.map(t => [t.tabId, t]));
      const out = [];
      for (const own of tabs.values()) {
        if (own.instance !== p.instance) continue;
        const tab = byId.get(own.tabId);
        if (!tab) { tabs.delete(key(own.instance, own.tabId)); stills.delete(key(own.instance, own.tabId)); continue; }
        const m = mark(own.tabId) || {};
        out.push({ tabId: own.tabId, url: tab.url, title: tab.title, status: tab.status, thread: own.thread, openedAt: own.openedAt,
          handoffs: own.handoffs, handoffAt: own.handoffAt, profile: p.instance, profileName: p.name || p.dir || p.instance.slice(0, 8),
          profileEmail: p.email, bridge: p.instance !== AGENT, state: m.state, action: m.action, finish: m.finish });
      }
      return out;
    }));
    return { profiles: profiles().filter(p => p.instance !== AGENT).map(p => ({ id: p.instance, name: p.name, email: p.email })), tabs: rows.flat() };
  }

  async function takeStill(own, profile, width) {
    // The agents' browser takes its stills without a debugger bar, and its
    // panel is where the user clicks Done, so it keeps them when handed over.
    if (profile.instance === AGENT) return call(profile, 'still', { tabId: own.tabId, width }, 10_000);
    // false: a tab in the user's own Chrome window now (handed to them, still or
    // after a handoff --wait finished, or dragged there), so no debugger on it,
    // nor when looking that up fails.
    if ((await beforeStill(own.tabId).catch(() => false)) === false) throw new Error("the user's tab");
    const metrics = await call(profile, 'cdp', { tabId: own.tabId, method: 'Page.getLayoutMetrics', params: {} }, 5_000);
    const view = metrics.cssVisualViewport || metrics.visualViewport;
    const scale = Math.min(1, width / view.clientWidth);
    const { data } = await call(profile, 'cdp', { tabId: own.tabId, method: 'Page.captureScreenshot', params: {
      format: 'jpeg', quality: 60, clip: { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale },
    } }, 6_000);
    return { data, at: Date.now() };
  }

  async function still(thread, { tab, profile: instance, width }) {
    const { own, profile } = ownTab(thread, tab, instance);
    const id = key(own.instance, own.tabId);
    const have = stills.get(id);
    if (have?.then) return have;
    const agent = own.instance === AGENT;
    // Mike's own tab, handed to him: no debugger on it while he signs in.
    // The handoff on disk as well as the mark, which a restarted service
    // hasn't got until a --wait looks again (or at all, with no --wait).
    if (!agent && (handed(own.tabId) || (own.handoffs > 0 && mark(own.tabId)?.state === 'yours'))) return have || { data: null, at: null };
    if (have && Date.now() - have.at < (agent ? FRESH_MS.agent : FRESH_MS.chrome)) return have;
    const size = Math.max(160, Math.min(800, Number(width) || 480));
    const taking = takeStill(own, profile, size).then(
      s => { stills.set(id, s); return s; },
      // A page that can't be drawn just now (Chrome doesn't draw a background
      // tab) keeps its last still, or shows none.
      () => { if (have) stills.set(id, have); else stills.delete(id); return have || { data: null, at: null }; },
    );
    stills.set(id, taking);
    return taking;
  }

  // Show window: the page's real window comes to the front.
  async function show(thread, { tab, profile: instance }) {
    const { own, profile } = ownTab(thread, tab, instance);
    await call(profile, 'focus', { tabId: own.tabId }, 10_000);
    return {};
  }

  // Threadbear's "Open in Chrome ›" menu on a link: each of the user's own
  // Chrome windows, by profile, the one they were last in first. Not the
  // agents' browser, which isn't theirs to browse in. A profile whose
  // extension is too old to list its windows (or doesn't answer quickly) is
  // left out rather than hold the menu up.
  let namesAskedAt = 0;
  async function chromeWindows() {
    const mine = profiles().filter(p => p.instance !== AGENT);
    // Chrome's Local State can't be read on Mike's Mac, so a profile's name
    // comes from Chrome's Profiles menu. Asked in the background, at most once
    // a minute: the menu shows emails until the name is known.
    if (mine.some(p => p.email && !p.name) && Date.now() - namesAskedAt > 60_000) {
      namesAskedAt = Date.now();
      learnNames().catch(() => {});
    }
    const answers = await Promise.all(mine.map(p => call(p, 'windows', {}, 2_000).then(r => ({ p, r }), () => null)));
    const windows = [];
    const icons = {};
    const listed = [];
    for (const a of answers) {
      // Two copies of the extension in one profile both list its windows.
      if (!a || !Array.isArray(a.r?.windows) || listed.some(q => sameProfile(q.instance, a.p.instance))) continue;
      listed.push(a.p);
      const profile = { id: a.p.instance, name: a.p.name || null, email: a.p.email || null };
      for (const w of a.r.windows) windows.push({ profile, ...w });
      Object.assign(icons, a.r.icons);
    }
    // Most recently focused first; never-focused ones keep their order at the end.
    windows.sort((a, b) => (b.focusedAt ?? -1) - (a.focusedAt ?? -1));
    return { windows, icons };
  }

  // The link as a new tab in the window picked, which comes to the front.
  async function chromeOpen({ profile: instance, windowId, url }) {
    const p = instance !== AGENT && profiles().find(q => q.instance === instance);
    if (!p) throw new Error('This Chrome profile is not connected to BrowserBear.');
    if (!Number.isInteger(windowId)) throw new Error('Say which window.');
    if (!/^https?:\/\//i.test(String(url))) throw new Error('Only http and https links open in Chrome.');
    await call(p, 'openInWindow', { windowId, url }, 5_000);
    return {};
  }

  return { remember, state,
    handedOff(tabId, instance) {
      const t = tabs.get(key(instance, tabId));
      if (t) { t.handoffs++; t.handoffAt = Date.now(); persist(); }
    },
    forget(tabId, instance) { tabs.delete(key(instance, tabId)); stills.delete(key(instance, tabId)); persist(); },
    dispatch(conn, msg) {
      const args = msg.args || {};
      if (msg.cmd === 'panelStill') return still(msg.thread, args);
      if (msg.cmd === 'panelShow') return show(msg.thread, args);
      // Not a thread's pages, so these need no thread.
      if (msg.cmd === 'panelChromeWindows') return chromeWindows();
      if (msg.cmd === 'panelChromeOpen') return chromeOpen(args);
      throw new Error('This Browser panel is from an older Threadbear: update it to see this thread\'s pages.');
    },
    disconnected(instance) {
      for (const own of tabs.values()) if (own.instance === instance) stills.delete(key(instance, own.tabId));
    },
  };
}
