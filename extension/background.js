// BrowserBear extension: a thin pipe between the BrowserBear service on the Mac and this
// Chrome profile. All the page smarts (snapshots, refs, clicking) live in the
// service, so this file rarely has to change. It only:
//  - keeps a native-messaging port open to the host (which also keeps this
//    service worker alive: an open native port counts as activity),
//  - says hello with the profile's signed-in account, so agents can ask for
//    "Work" instead of a number that changes between connects,
//  - runs a handful of ops: list/open/close tabs, raw CDP through
//    chrome.debugger,
//  - draws the marks on agents' tabs (the thread's name and a pill).

const HOST = 'dev.browserbear.host';
// Detach the debugger this long after a tab's last command, so Chrome's
// "started debugging this browser" bar goes away between jobs.
const IDLE_DETACH_MS = 30_000;

let port = null;
const attached = new Map(); // tabId -> idle-detach timer
// Tabs with a JS dialog (alert, confirm, "Leave site?") open. They stay
// attached: Chrome tells only the session the dialog opened under that it has
// closed, and seemingly lets only that one answer it, so after an idle detach
// the service never heard the user had answered it (the sweep of 1 Dec 2026).
const dialogs = new Set();
// Cross-origin iframes run in their own process, so the tab's debugger session
// can't see into them: a payments form in one (Google Play's signup, 10 Nov)
// snapped as a bare [dialog]. Chrome attaches us to each one as a child
// session once asked (Target.setAutoAttach), and commands for it go with its
// sessionId. tabId -> Map(sessionId -> { targetId, url, parent sessionId })
const frameSessions = new Map();
const autoAttached = new Map(); // tabId -> the promise of its session asking for them
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] };
// How far the chain to the Mac gets, for the setup page. An error is kept
// through the 2 s retries until the host really answers, so the page doesn't
// flicker between "checking" and "missing".
const link = { host: 'connecting', error: null, service: false, profile: null };

// Which window is BrowserBear's, which is yours, and which tabs were handed
// over live in chrome.storage.session, which forgets everything when the
// extension reloads (browserbear reload, an update), not only when Chrome
// quits. On 6 Nov another thread's reload landed partway through an agent's
// job on the Convex dashboard: the extension forgot its own window, so the
// tab the agent had opened there counted as Mike's and every click after it
// was refused. So they're copied to local storage as they change and put back
// when the worker starts with none. Window and tab ids only mean something
// until Chrome quits, so a new Chrome session drops them, and anything that
// has since gone is left out. Known gap: an extension disabled across a
// Chrome restart misses onStartup, so if Chrome reused the old window's id
// for one of yours, that window would count as BrowserBear's until it closes.
// Rare enough, and this only guards against agents' mistakes.
const KEPT = ['bearWindow', 'userWindow', 'handedOff'];

// Only what the session holds when the copy runs: these are never taken out of
// the session while they still mean something, so a wipe mustn't be copied
// too, nor a value forgetLastRun has dropped since it changed.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !KEPT.some((k) => changes[k]?.newValue !== undefined)) return;
  queue(async () => {
    const { kept = {} } = await chrome.storage.local.get('kept');
    await chrome.storage.local.set({ kept: { ...kept, ...(await chrome.storage.session.get(KEPT)) } });
  });
});

async function restoreKept() {
  if (Object.keys(await chrome.storage.session.get(KEPT)).length) return {};
  const { kept } = await chrome.storage.local.get('kept');
  if (!kept) return;
  const back = {};
  for (const k of ['bearWindow', 'userWindow']) {
    if (kept[k] && (await chrome.windows.get(kept[k]).catch(() => null))) back[k] = kept[k];
  }
  const open = new Set((await chrome.tabs.query({})).map((t) => t.id));
  const handedOff = (kept.handedOff || []).filter((id) => open.has(id));
  if (handedOff.length) back.handedOff = handedOff;
  if (Object.keys(back).length) await chrome.storage.session.set(back);
  return back;
}

// Ops and the focus listener wait for this, so none of them reads an empty
// session in the moment after a reload. Writes to the copy queue on it too, so
// two quick changes can't each overwrite the other.
const putBack = restoreKept().catch((e) => console.warn('browserbear: cannot restore state', e));
let restored = putBack;
const queue = (job) => (restored = restored.then(job).catch((e) => console.warn('browserbear: cannot keep state', e)));
const keepHanded = (change) =>
  queue(async () => {
    const { handedOff = [] } = await chrome.storage.session.get('handedOff');
    const next = change(handedOff);
    if (next !== handedOff) await chrome.storage.session.set({ handedOff: next });
  });

// Chrome just started, so what was put back (back) is from its last run, and
// its ids may now belong to the user's windows and tabs. Only that goes: an
// agent may already have opened a tab this time.
async function forgetLastRun(back) {
  const now = await chrome.storage.session.get(KEPT);
  const stale = Object.keys(back).filter((k) => JSON.stringify(now[k]) === JSON.stringify(back[k]));
  for (const k of stale) delete now[k];
  await chrome.storage.session.remove(stale);
  await chrome.storage.local.set({ kept: now });
}
chrome.runtime.onStartup.addListener(() => queue(async () => forgetLastRun((await putBack) || {})));

function connect() {
  if (port) return;
  port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message;
    console.warn('browserbear: host disconnected', error);
    Object.assign(link, { host: 'error', error: error || 'host disconnected', service: false, profile: null });
    port = null;
    setTimeout(connect, 2000);
  });
  hello();
}

async function hello() {
  const { instance } = await chrome.storage.local.get('instance').then(async (s) => {
    if (s.instance) return s;
    const fresh = { instance: crypto.randomUUID() };
    await chrome.storage.local.set(fresh);
    return fresh;
  });
  const user = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
  const { name, version } = chrome.runtime.getManifest();
  // Id and name: another copy named the same (the Web Store's next to this
  // unpacked one) cuts this one's debugger off, and the service names it.
  post({ type: 'hello', instance, email: user.email || null, version, extensionId: chrome.runtime.id, extensionName: name });
}

function post(msg) {
  try {
    port?.postMessage(msg);
  } catch (e) {
    console.warn('browserbear: post failed', e);
  }
}

async function onMessage(msg) {
  // From the host: whether it has reached the service (it says so as soon as
  // it starts, so "up" also means Chrome could start it).
  if (msg.type === 'service') {
    Object.assign(link, { host: 'up', error: null, service: msg.up });
    if (!msg.up) link.profile = null;
    return;
  }
  // From the service, after our hello: the name agents will use for us.
  if (msg.type === 'welcome') {
    Object.assign(link, { host: 'up', error: null, service: true, profile: { name: msg.name || null, email: msg.email || null, dir: msg.dir || null } });
    return;
  }
  if (msg.type) return; // some other notice from a newer host or service
  const handler = ops[msg.op];
  try {
    if (!handler) throw new Error(`unknown op ${msg.op}`);
    await restored;
    post({ id: msg.id, ok: true, result: await handler(msg.args || {}) });
  } catch (e) {
    post({ id: msg.id, ok: false, error: String(e?.message || e) });
  }
}

// Why the page in a tab didn't load, for the service to tell agents: Chrome
// keeps debuggers out of its warning pages, so this is the only place that can
// say what went wrong. Only counts while the tab is still on the failed URL.
const loadErrors = new Map(); // tabId -> { url, error }

chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
  if (frameId === 0) loadErrors.delete(tabId);
});

chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId, url, error }) => {
  // ERR_ABORTED isn't a failure: a download, or another navigation took over.
  if (frameId === 0 && error !== 'net::ERR_ABORTED') loadErrors.set(tabId, { url, error });
});

const loadError = (t) => {
  const failed = loadErrors.get(t.id);
  return failed && failed.url === t.url ? failed.error : undefined;
};

const tabInfo = (t) => ({
  tabId: t.id,
  windowId: t.windowId,
  openerTabId: t.openerTabId,
  url: t.url || t.pendingUrl || '',
  // Without the mark's "🐻 name · ", so agents see the page's own title.
  title: (t.title || '').replace(MARK_PREFIX, ''),
  active: t.active,
  groupId: t.groupId,
  status: t.status,
  loadError: loadError(t),
});

// Which window is yours, as opposed to BrowserBear's own: the one you last had in
// front. Kept in session storage because this worker sleeps between jobs;
// the listener below wakes it for each focus change.
// Also notes when each of your windows last had the focus, so Threadbear's
// "Open in Chrome" menu can list the one you were just in first.
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const at = Date.now();
  await restored;
  const { bearWindow } = await chrome.storage.session.get('bearWindow');
  if (windowId === bearWindow) return;
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (win?.type !== 'normal') return;
  await chrome.storage.session.set({ userWindow: windowId });
  noteFocus(windowId, at);
});

// Window id -> when it last got the focus. Read and written in one queued
// step, as focus can hop between windows faster than storage answers. Only
// the most recent few are kept: ids of closed windows are never reused while
// Chrome runs, so old ones only take up room.
const FOCUS_KEPT = 50;
const noteFocus = (windowId, at) =>
  queue(async () => {
    const { focusedAt = {} } = await chrome.storage.session.get('focusedAt');
    focusedAt[windowId] = at;
    const recent = Object.entries(focusedAt).sort((a, b) => b[1] - a[1]).slice(0, FOCUS_KEPT);
    await chrome.storage.session.set({ focusedAt: Object.fromEntries(recent) });
  });

// Tab icons from Chrome's own favicon cache (the "favicon" permission), so
// nothing is fetched from the sites. Keyed by the page's origin, as a site's
// tabs nearly always share one; by the whole address for other pages; none
// for a blank or New Tab page. Kept in memory while the worker lives, so the
// menu's next look is quick.
const ICONS_KEPT = 300;
const favicons = new Map(); // key -> data URL
const iconKey = (url) => {
  if (!url || /^about:blank\b|^chrome:\/\/(newtab|new-tab-page)\b/i.test(url)) return null;
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : url;
  } catch {
    return null;
  }
};
async function iconFor(key, tab) {
  if (favicons.has(key)) {
    const data = favicons.get(key);
    favicons.delete(key); // to the back of the line, as one just used
    favicons.set(key, data);
    return data;
  }
  const res = await fetch(chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(tab.url)}&size=32`));
  if (!res.ok) throw new Error(`favicon ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const data = `data:${res.headers.get('content-type') || 'image/png'};base64,${btoa(binary)}`;
  // Chrome answers with its plain globe for a page whose icon it doesn't have
  // yet (one still loading), so that isn't kept: the next look may get the real one.
  if (tab.favIconUrl && tab.status === 'complete') {
    favicons.set(key, data);
    if (favicons.size > ICONS_KEPT) favicons.delete(favicons.keys().next().value);
  }
  return data;
}

async function userWindow() {
  const { bearWindow, userWindow: id } = await chrome.storage.session.get(['bearWindow', 'userWindow']);
  const last = id && (await chrome.windows.get(id).catch(() => null));
  if (last) return last;
  // Nothing remembered yet (Chrome just started): the last focused window,
  // unless that's BrowserBear's, then any other normal one.
  const focused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (focused && focused.id !== bearWindow) return focused;
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
  return all.find((w) => w.id !== bearWindow) || null;
}

const ops = {
  // `agent` marks the tabs an agent opened: in BrowserBear's window, or
  // handed from there to you.
  async tabs() {
    const tabs = await chrome.tabs.query({});
    const { bearWindow, handedOff = [] } = await chrome.storage.session.get(['bearWindow', 'handedOff']);
    return tabs.map((t) => ({ ...tabInfo(t), agent: t.windowId === bearWindow || handedOff.includes(t.id), bear: t.windowId === bearWindow }));
  },

  // Opens the tab in a window of BrowserBear's own (one per profile, made the first
  // time and reused), so agents never take over the tab you're looking at.
  // It has to stay visible: Chrome holds back real clicks on tabs you can't
  // see (a click on a background tab took 15 s on 29 Oct), so it's a normal
  // window you can park on another screen, not a minimised one.
  // No tab groups: Chrome saves every group in a window that closes and pins
  // it to your bookmarks bar, and syncs it to your other devices. Agents'
  // groups ("poddle", "crypto", two "poddle"s...) piled up there with no
  // extension API to delete them (30 Oct). An old caller's `group` is ignored.
  //
  // The tab starts on about:blank and then goes to the page, as one you open
  // yourself starts on the New Tab page. A page may close a tab with only one
  // page in its history (window.close(), which Chrome allows for popups), and
  // Zoho Campaigns' Save did that to agents' tabs on 19 Nov 2026, twice. The
  // tab was the only one in that profile, so the profile shut down with it.
  // Only for web and file pages: about: and chrome: pages don't close
  // themselves, and moving about:blank to about:blank#x never came back.
  async open({ url }) {
    const viaBlank = /^(https?|file):/i.test(url);
    const first = viaBlank ? 'about:blank' : url;
    const { win, made } = await bearWindowOrNew(first);
    let tab;
    if (made) tab = made.tabs[0];
    else {
      await ungroupAll(win.id);
      tab = await chrome.tabs.create({ url: first, active: true, windowId: win.id });
    }
    if (!viaBlank) return tabInfo(await waitForLoad(tab.id));
    // Blank's own load finishes first, so it isn't taken for the page's.
    await waitForLoad(tab.id, 5_000);
    // A URL Chrome won't take mustn't leave a blank tab no one has the id of.
    return ops.navigate({ tabId: tab.id, url }).catch(async (e) => {
      await chrome.tabs.remove(tab.id).catch(() => {});
      throw e;
    });
  },

  // Navigates without the debugger, which Chrome won't attach to a tab on one
  // of its warning pages: the way out of a certificate error.
  async navigate({ tabId, url }) {
    // The old page counts as loaded until the new one starts, so wait for
    // that first. A URL that only downloads never starts loading.
    const started = new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      };
      const listener = (id, change) => {
        if (id === tabId && change.status === 'loading') finish();
      };
      const timer = setTimeout(finish, 5_000);
      chrome.tabs.onUpdated.addListener(listener);
    });
    await chrome.tabs.update(tabId, { url });
    await started;
    return tabInfo(await waitForLoad(tabId));
  },

  // Brings a tab to the front of its window without focusing the window, so
  // it renders (and takes real input) without stealing your keyboard.
  async show({ tabId }) {
    return tabInfo(await chrome.tabs.update(tabId, { active: true }));
  },

  // Lets the service pick up a new version of these files (unpacked installs).
  async reload() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return true;
  },

  async close({ tabId }) {
    await detach(tabId);
    closing.add(tabId);
    await chrome.tabs.remove(tabId).catch((e) => {
      closing.delete(tabId);
      throw e;
    });
    return true;
  },

  // Why a tab that has gone went, for the service's error to an agent that
  // still holds its id. Null when it didn't close in this profile this run.
  async closed({ tabId }) {
    await gone;
    return (await chrome.storage.session.get('closedTabs')).closedTabs?.[tabId] ?? null;
  },

  // When this profile last started (Chrome starting, or the profile opening
  // again): tab ids from before then mean nothing now.
  async started() {
    await startedNoted;
    return (await chrome.storage.local.get('startedAt')).startedAt ?? null;
  },

  // For when the agent wants you to do something in a tab (sign in, pay,
  // approve): BrowserBear's own window may be on a screen you aren't looking
  // at (a Qantas sign-in sat there unseen, 30 Oct), so the tab moves into
  // your window, comes to the front and the window is focused. Your own
  // tabs stay where they are; they just come forward.
  async handoff({ tabId }) {
    let tab = await chrome.tabs.get(tabId);
    // Not yet idle from the agent's last command, the debugger would keep
    // Chrome's bar across the page you're about to use, and Chrome cuts it off
    // anyway when your password manager's menu appears.
    await detach(tabId);
    const { bearWindow } = await chrome.storage.session.get('bearWindow');
    const agents = tab.windowId === bearWindow;
    const mine = agents && (await userWindow());
    if (mine) {
      // The agent's group label would mean nothing in your window.
      if (tab.groupId !== -1) await chrome.tabs.ungroup(tabId);
      [tab] = [].concat(await chrome.tabs.move(tabId, { windowId: mine.id, index: -1 }));
    }
    tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    // Remembered so a link to the same site (Threadbear's ask buttons) can
    // find this tab again rather than open a second one.
    // Read and written in one queued step: two handoffs at once each read the
    // list before either wrote it, and one was lost.
    if (agents) await keepHanded((list) => (list.includes(tabId) ? list : [...list, tabId]));
    return tabInfo(tab);
  },

  // What `handoff --wait` asks about a tab you're working in. Through
  // scripting rather than the debugger, which would put Chrome's bar up and
  // clear your password manager's menu while you sign in. Says only yes or no:
  // nothing from the page comes back. Every frame, as sign-ins and card forms
  // are often in one. A page that can't be scripted gives null, not "no", for both.
  async probe({ tabId, text }) {
    const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: probePage, args: [text ?? null] }).catch(() => []);
    if (!frames.some((f) => f.result != null)) return { signInForm: null, text: null };
    return { signInForm: frames.some((f) => f.result?.signInForm), text: frames.some((f) => f.result?.text) };
  },

  // Your windows and their tabs, for Threadbear's "Open in Chrome" menu: not
  // BrowserBear's own window, which is the agents'. A window never seen
  // focused (since Chrome or this extension started) has no focusedAt, except
  // the last one focused, which counts as now. That one's asked for rather
  // than taken from each window's `focused`, which is false for them all
  // while another app is in front (and true for them all in headless Chrome).
  // A window that has a time keeps it: the last one focused has the latest anyway.
  async windows() {
    const [all, last, { bearWindow, focusedAt = {} }] = await Promise.all([
      chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
      chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null),
      chrome.storage.session.get(['bearWindow', 'focusedAt']),
    ]);
    const now = Date.now();
    const mine = all.filter((w) => w.id !== bearWindow);
    const wanted = new Map(); // icon key -> a tab to look it up by
    for (const w of mine) for (const t of w.tabs || []) {
      const key = iconKey(t.url || t.pendingUrl);
      if (key && !wanted.has(key)) wanted.set(key, t);
    }
    // One icon that can't be had leaves that tab without one, not the menu empty.
    const found = {};
    await Promise.all([...wanted].map(([key, t]) => iconFor(key, { ...t, url: t.url || t.pendingUrl }).then((d) => (found[key] = d), () => {})));
    const windows = mine.map((w) => ({
      windowId: w.id,
      focused: w.focused,
      incognito: w.incognito,
      minimized: w.state === 'minimized',
      focusedAt: focusedAt[w.id] ?? (w.id === last?.id ? now : null),
      tabs: (w.tabs || []).map((t) => {
        const key = iconKey(t.url || t.pendingUrl);
        return { title: (t.title || '').replace(MARK_PREFIX, ''), url: t.url || t.pendingUrl || '', active: t.active, icon: key && found[key] ? key : null };
      }),
    }));
    return { windows, icons: found };
  },

  // Threadbear's "Open in Chrome": a link as a new tab in the window picked,
  // brought to the front. Only web pages: this mustn't become a way to open
  // file: or javascript: addresses in your profile.
  async openInWindow({ windowId, url }) {
    let protocol;
    try {
      protocol = new URL(url).protocol;
    } catch {}
    if (protocol !== 'http:' && protocol !== 'https:') throw new Error('only http and https links open in a window');
    const win = await chrome.windows.get(windowId);
    if (win.state === 'minimized') await chrome.windows.update(windowId, { state: 'normal' });
    const tab = await chrome.tabs.create({ windowId, url, active: true });
    await chrome.windows.update(windowId, { focused: true });
    return { tabId: tab.id, windowId };
  },

  async focus({ tabId }) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return tabInfo(tab);
  },

  // frames: 'clear' or 'keep' says whether another extension's frame that
  // locks the debugger out may be cleared (see blankExtensionFrames). The
  // service says, as only it knows a tab lent with claim or handed over;
  // without a word, only one in BrowserBear's own window.
  async cdp({ tabId, method, params, sessionId, frames }) {
    if (COVERED.test(method)) await hideMark(tabId);
    try {
      await attach(tabId);
      return await chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params || {});
    } catch (e) {
      const message = String(e?.message);
      const refused = message.includes('URL of different extension');
      if (!refused && !message.includes('Detached while handling command')) throw e;
      // Another extension's frame is in the tab, and Chrome won't let a
      // debugger near a tab that has one: it cut us off when the frame came
      // (1Password's menu on focusing an address field, passport.service.gov.uk,
      // 30 Oct), and refuses to attach again while it's there.
      // Not in a tab that's the user's to act in: there the frame may be what
      // they're answering. On 2 Dec 2026 Stripe's "Create key" asked for a
      // passkey in Mike's own tab, handed to him; 1Password's prompt for it
      // cut the debugger off, the agent's next look cleared it, and Stripe
      // waited on a prompt nobody could see until he reloaded the page.
      if (!(await mayClearFrames(tabId, frames))) {
        const there = await blankExtensionFrames(tabId, { blank: false });
        if (!refused && !there.length) throw e;
        const what = there.length ? `another extension's frame (${there.join(', ')})` : "another extension's frame";
        throw new Error(
          `${what} is open in tab ${tabId}, which is the user's to work in: their password manager's menu, or a prompt waiting on them (a passkey, or unlocking it with Touch ID). ` +
            `Chrome keeps BrowserBear's debugger out while it's there, and BrowserBear leaves it alone rather than clear it from under them${refused ? '' : `, so whether ${method} ran isn't known`}. ` +
            `The page itself is fine: once they've finished it goes; browserbear handoff ${tabId} --wait waits for that without the debugger`,
        );
      }
      const blocking = await blankExtensionFrames(tabId);
      // So the agent hears of it: a frame its own click brought up may have been
      // a prompt the page now waits on for good (a passkey, say).
      if (blocking.length) post({ type: 'event', event: 'cleared', tabId, ids: blocking });
      // A detach with no such frame is the tab closing or the like.
      if (!refused && !blocking.length) throw e;
      const who = `another extension's frame (${blocking.join(', ')}; a password manager's menu, usually)`;
      // A command Chrome cut off may already have run (typed text, a
      // click), so it isn't sent again; one that was refused never ran.
      if (!refused) throw new Error(`${who} appeared mid-command and Chrome detached BrowserBear. It's cleared now; snap to see whether the command ran`);
      // For one of the tab's iframes: getting back in starts a new tab session,
      // which ends that frame's one. "session" has the service ask for frames
      // again and send it once more.
      if (sessionId) {
        await attach(tabId).catch(() => {});
        throw new Error(`${who} was cleared, which ended the frame's debugger session`);
      }
      try {
        // Even with nothing found: the frame may have gone by itself already.
        await attach(tabId);
        return await chrome.debugger.sendCommand({ tabId }, method, params || {});
      } catch (again) {
        // Chrome's own wording reads as if the command were wrong or the tab
        // broken, when the page is fine and BrowserBear just can't reach it.
        if (!blocking.length) throw new Error(`Chrome won't let BrowserBear into tab ${tabId} because another extension (a password manager, usually) has a frame in it, and BrowserBear couldn't find the frame to clear it. The page itself is fine; try again, or browserbear handoff ${tabId} if a person can do this step`);
        throw new Error(`${who} is in tab ${tabId} and Chrome won't let BrowserBear in while it's there; clearing it didn't stick (${again?.message}). The page itself is fine`);
      }
    } finally {
      if (COVERED.test(method)) showMarkSoon(tabId);
    }
  },

  // The tab's cross-origin iframes, each with the sessionId cdp takes for it.
  async frames({ tabId }) {
    await attach(tabId);
    // One ask per debugger session, which every frames request in that session
    // waits on, so a second request doesn't answer before the frames arrive.
    // forgetFrames drops it whenever the session changes (attach, detach,
    // Chrome cutting us off), so the promise also says which session it was.
    let asking = autoAttached.get(tabId);
    if (!asking) {
      asking = (async () => {
        await chrome.debugger.sendCommand({ tabId }, 'Target.setAutoAttach', AUTO_ATTACH);
        // The frames already there arrive as events just after.
        await new Promise((r) => setTimeout(r, 150));
      })();
      autoAttached.set(tabId, asking);
      asking.catch(() => autoAttached.get(tabId) === asking && autoAttached.delete(tabId));
    }
    const cutOff = () => new Error(`Debugger is not attached to the tab with id: ${tabId}. (Chrome cut it off)`);
    try {
      await asking;
    } catch (e) {
      // Cut off (see attach()): only a look, so it's safe to try again.
      if (/Detached while handling|not attached/.test(String(e?.message))) throw cutOff();
      throw e;
    }
    // Cut off while waiting: the list is empty because the session ended, not
    // because the page has no frames. Checked by session, not by being attached
    // or asked at all: a newer session (another request's) may have attached
    // and asked since, and its frames haven't arrived (Codex's review, 17 Nov 2026).
    if (autoAttached.get(tabId) !== asking) throw cutOff();
    return [...(frameSessions.get(tabId) || [])].map(([sessionId, f]) => ({ sessionId, ...f }));
  },

  // Draws (or, with no mark, takes off) the marks on an agent's tab; the
  // service decides what they say (service/marks.mjs).
  async mark({ tabId, mark }) {
    const gen = (markGen.get(tabId) || 0) + 1;
    markGen.set(tabId, gen);
    // "No tab with id" tells the service it's gone.
    await chrome.tabs.get(tabId).catch((e) => {
      if (markGen.get(tabId) === gen) markGen.delete(tabId);
      throw e;
    });
    if (markGen.get(tabId) !== gen) return true;
    const all = await markStore();
    if (markGen.get(tabId) !== gen) return true;
    if (mark) all[tabId] = mark;
    else delete all[tabId];
    await chrome.storage.session.set({ marks: all });
    if (markGen.get(tabId) !== gen) return true;
    await paint(tabId, mark);
    if (mark) await keepCovered(tabId);
    return true;
  },

  async detach({ tabId }) {
    await detach(tabId);
    return true;
  },

  // download: fetches the file here, with this profile's cookies and no CORS
  // in the way (the host permission covers every site), and hands the bytes
  // to the service in chunks, which writes the file. Not chrome.downloads:
  // that can only save into ~/Downloads, which macOS keeps agents out of, so
  // they got a path they couldn't open.
  async fetchFile({ url }) {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${r.statusText} from ${r.url || url}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Dropped after a while in case the service never comes back for it.
    fetched.set(id, { bytes, timer: setTimeout(() => fetched.delete(id), FETCHED_MS) });
    return { id, size: bytes.length, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'), url: r.url };
  },

  async fetchChunk({ id, offset, length }) {
    const f = fetched.get(id);
    if (!f) throw new Error('that download is gone from the extension (it was kept for 5 minutes)');
    const end = Math.min(offset + length, f.bytes.length);
    if (end >= f.bytes.length) {
      clearTimeout(f.timer);
      fetched.delete(id);
    }
    return toBase64(f.bytes.subarray(offset, end));
  },
};

const fetched = new Map(); // fetchFile id -> the bytes the service hasn't taken yet
const FETCHED_MS = 5 * 60_000;

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---- Marks on agents' tabs ----
// The tab's title becomes "🐻 thread · page title" and its icon gets a dot,
// so you can tell agents' tabs apart in the tab strip; in the page a pill
// says what the agent is doing, with Open thread, Stop and ✕ (leave this
// tab alone). Kept in session storage so a tab that navigates gets them
// back, even after this worker has slept.
const MARK_PREFIX = /^🐻 [^·]{1,40} · /;
const DOTS = { working: '#22c55e', yours: '#f59e0b', idle: '#9ca3af' };

// The promise of the store, so marks for several tabs at once share it. Each
// that found none loaded one of its own and saved it whole, so the last kept
// only its tab's: after a reload empties session storage, a hello re-sends
// every tab's mark together, and the others lost theirs (the sweep of 1 Dec
// 2026). A read that fails is tried again next time.
let marks = null;
function markStore() {
  marks ||= chrome.storage.session.get('marks').then(
    (s) => s.marks || {},
    (e) => {
      marks = null;
      throw e;
    },
  );
  return marks;
}

const markGen = new Map(); // tabId -> latest ops.mark generation
const paintState = new Map(); // tabId -> { gen, running, next, abort }

// Serialize paints per tab and drop stale generations: a slow favicon fetch
// must not redraw a mark after release/navigation, and retries on a wedged tab
// coalesce into one pending job instead of piling up executeScript calls.
function paint(tabId, mark) {
  let s = paintState.get(tabId);
  if (!s) paintState.set(tabId, (s = { gen: 0, running: null, next: null, abort: null }));
  const gen = ++s.gen;
  s.next = { mark, gen };
  s.abort?.abort();
  if (!s.running) {
    s.running = (async () => {
      try {
        while (s.next) {
          const job = s.next;
          s.next = null;
          let icon = null;
          if (job.mark) {
            const ac = new AbortController();
            s.abort = ac;
            try {
              icon = await badgedIcon(tabId, job.mark.state, ac.signal).catch(() => null);
            } finally {
              if (s.abort === ac) s.abort = null;
            }
          }
          if (s.gen !== job.gen) continue;
          // Pages extensions can't script (the Web Store, chrome://) go unmarked.
          await chrome.scripting.executeScript({ target: { tabId }, func: drawMark, args: [job.mark, icon] }).catch(() => {});
        }
      } finally {
        s.running = null;
        if (!s.next && paintState.get(tabId) === s) paintState.delete(tabId);
      }
    })();
  }
  return s.running;
}

// A page that navigates loses what was drawn on it.
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (change.status !== 'complete') return;
  const mark = (await markStore())[tabId];
  if (!mark) return;
  await paint(tabId, mark);
  await keepCovered(tabId);
});

// Tabs that closed this run, and why, as far as Chrome says: the last 100.
// Chrome doesn't say whether you closed a tab or its page did (window.close()
// in a popup), only whether its whole window went.
const closing = new Set(); // tabs the close op is closing
let gone = Promise.resolve();
chrome.tabs.onRemoved.addListener((tabId, { isWindowClosing }) => {
  const why = closing.delete(tabId) ? 'browserbear' : isWindowClosing ? 'window' : 'chrome';
  gone = gone.then(async () => {
    const { closedTabs = {} } = await chrome.storage.session.get('closedTabs');
    closedTabs[tabId] = { at: Date.now(), why };
    // Oldest first by when they closed: a low id can be a tab that was open a long time.
    const ids = Object.keys(closedTabs).sort((a, b) => closedTabs[a].at - closedTabs[b].at);
    for (const id of ids.slice(0, Math.max(0, ids.length - 100))) delete closedTabs[id];
    await chrome.storage.session.set({ closedTabs });
  }).catch((e) => console.warn('browserbear: cannot note a closed tab', e));
});

// Waited for by `started`: the service asks as soon as Chrome reconnects, which
// can be before this write lands, and the last run's time let a claim from
// before the restart pass to the tab given its number (Codex's review).
let startedNoted = null;
chrome.runtime.onStartup.addListener(() => {
  startedNoted = chrome.storage.local.set({ startedAt: Date.now() });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  loadErrors.delete(tabId);
  markGen.delete(tabId);
  clearTimeout(covered.get(tabId)?.timer);
  covered.delete(tabId);
  keepHanded((list) => (list.includes(tabId) ? list.filter((id) => id !== tabId) : list));
  const ps = paintState.get(tabId);
  if (ps) { ps.gen++; ps.next = null; ps.abort?.abort(); paintState.delete(tabId); }
  const all = await markStore();
  if (!(tabId in all)) return;
  delete all[tabId];
  await chrome.storage.session.set({ marks: all });
});

// The pill's buttons.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.id !== chrome.runtime.id || msg?.type !== 'mark-action' || !sender.tab) return;
  const tab = sender.tab;
  if (msg.action === 'release') ops.mark({ tabId: tab.id, mark: null }).catch(() => {});
  // The service opens the thread in Threadbear's Mac app (Chrome would ask first).
  if (['open', 'stop', 'release', 'done'].includes(msg.action)) post({ type: 'event', event: 'mark', action: msg.action, tabId: tab.id });
});

// The pill is in the page, so it would catch an agent's real clicks (and
// the check for what's on top of the target) and be in its screenshots: it
// steps aside for those commands and comes back just after.
const COVERED = /^(Input\.|DOM\.getNodeForLocation$|Page\.captureScreenshot$)/;
// tabId -> { n: covered commands under way, hiding: whether the pill was
// hidden (a promise), timer: its return }. Counted: with two at once (the
// panel's still and an agent's click), the first to finish brought the pill
// back while the click was still landing, where it could take the click.
const covered = new Map();

async function hideMark(tabId) {
  let c = covered.get(tabId);
  if (!c) covered.set(tabId, (c = { n: 0, hiding: null, timer: null }));
  c.n++;
  clearTimeout(c.timer);
  c.hiding ??= markStore().then((all) => tabId in all && setMarkHidden(tabId, true).then(() => true), () => false);
  await c.hiding;
}

// A pill drawn while a covered command is under way (a new page's, or a mark
// that came then) is drawn showing: it goes out of the way too, and is marked
// hidden so the command's end brings it back. Without that, a pill first drawn
// mid-command stayed hidden for good.
async function keepCovered(tabId) {
  const c = covered.get(tabId);
  if (!c) return;
  // The promise is the hiding itself, so a command after waits for it.
  c.hiding = setMarkHidden(tabId, true).then(() => true);
  await c.hiding;
}

function showMarkSoon(tabId) {
  const c = covered.get(tabId);
  if (!c || --c.n > 0) return;
  c.timer = setTimeout(async () => {
    if (covered.get(tabId) !== c || c.n > 0) return;
    covered.delete(tabId);
    // Not if another command has started since, while this waited.
    if ((await c.hiding) && !covered.has(tabId)) setMarkHidden(tabId, false);
  }, 600);
}

function setMarkHidden(tabId, hidden) {
  return chrome.scripting
    .executeScript({ target: { tabId }, func: (h) => window.__browserbearMark?.hide(h), args: [hidden] })
    .catch(() => {});
}

// The page's own icon with the state's dot on it, as a data URL. Fetched
// here rather than in the page, where another site's icon can't be drawn
// onto a canvas and read back.
const icons = new Map(); // "href|state" -> data URL
async function badgedIcon(tabId, state, signal) {
  const [{ result: href } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: siteIcon });
  if (signal?.aborted) return null;
  const key = `${href}|${state}`;
  if (icons.has(key)) return icons.get(key);
  let bitmap = null;
  try {
    const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(3_000)]) : AbortSignal.timeout(3_000);
    const res = await fetch(href, { signal: fetchSignal });
    if (res.ok) bitmap = await createImageBitmap(await res.blob());
  } catch {} // no icon, timed out, or an SVG, which a worker can't decode
  if (signal?.aborted) return null;
  bitmap ||= await createImageBitmap(await (await fetch(chrome.runtime.getURL('icons/icon-32.png'))).blob());
  const canvas = new OffscreenCanvas(32, 32);
  const g = canvas.getContext('2d');
  g.drawImage(bitmap, 0, 0, 32, 32);
  g.beginPath();
  g.arc(24, 24, 8, 0, Math.PI * 2);
  g.fillStyle = '#fff';
  g.fill();
  g.beginPath();
  g.arc(24, 24, 6, 0, Math.PI * 2);
  g.fillStyle = DOTS[state] || DOTS.idle;
  g.fill();
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const url = `data:image/png;base64,${btoa(bin)}`;
  if (icons.size >= 200) icons.delete(icons.keys().next().value);
  icons.set(key, url);
  return url;
}

// Runs in the page. Only fields you can see: sites hide spare password fields
// (Google's first sign-in step has one). Text matches as you'd read it, whatever
// its case or line breaks.
function probePage(text) {
  const tidy = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const fields = document.querySelectorAll('input[type=password], input[autocomplete="one-time-code"]');
  return {
    signInForm: [...fields].some((f) => f.checkVisibility()),
    text: text != null && tidy(document.body?.innerText || '').includes(tidy(text)),
  };
}

// Runs in the page. The site's icon, before the mark replaced it.
function siteIcon() {
  const saved = window.__browserbearMark?.siteIcon;
  const link = document.querySelector('link[rel~="icon" i]:not([data-browserbear]), link[rel="browserbear-icon"]');
  return saved || link?.href || new URL('/favicon.ico', location.href).href;
}

// Runs in the page (the extension's isolated world, which shares the DOM):
// draws the mark, keeps the title and icon ours while the site changes its
// own, and with no mark puts everything back.
function drawMark(mark, icon) {
  const PREFIX = /^🐻 [^·]{1,40} · /;
  // Coalesce rapid <head> edits (React/Next.js reconciliation) into one pass,
  // and yield any channel a reactive page keeps reverting (cubic.dev, 27 Nov
  // 2026: fighting <head> in a MutationObserver microtask flooded Chrome's
  // browser process with title/favicon IPCs until PartitionAlloc OOM'd).
  const ENFORCE_DELAY_MS = 100;
  const FIGHT_WINDOW_MS = 2_000;
  const FIGHT_LIMIT = 5;

  let m = window.__browserbearMark;
  if (!m && !mark) return;
  if (!m) {
    // Leftovers from before the extension reloaded, whose scripts can't be
    // reached any more (and stop themselves: see enforce).
    document.querySelectorAll('browserbear-mark, link[data-browserbear]').forEach((el) => el.remove());
    m = window.__browserbearMark = {
      siteTitle: document.title.replace(PREFIX, ''),
      saved: new Map(),
      hidden: false,
      timer: 0,
      hits: { title: [], icon: [], host: [] },
      titleYielded: false,
      iconYielded: false,
      hostYielded: false,
    };
    for (const l of document.querySelectorAll('link[rel="browserbear-icon"]')) m.saved.set(l, 'icon');

    m.host = document.createElement('browserbear-mark');
    // Out of the accessibility tree, so agents' snapshots don't see it.
    m.host.setAttribute('aria-hidden', 'true');
    m.host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    const root = m.host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      :host{all:initial}
      .glow{position:fixed;inset:0;pointer-events:none;transition:box-shadow .3s}
      .pill{position:fixed;top:12px;right:12px;display:flex;align-items:center;gap:8px;max-width:min(560px,calc(100vw - 24px));
        padding:6px 6px 6px 12px;border-radius:999px;background:#111827;color:#e5e7eb;pointer-events:auto;
        font:13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.25);opacity:.96}
      .dot{width:8px;height:8px;border-radius:50%;flex:none}
      .working .dot{animation:pulse 1.4s ease-in-out infinite}
      .pill.thanks{background:#15803d;color:#fff;padding-right:12px}
      .pill.thanks .dot{background:#fff !important;animation:none}
      .fading{animation:fade .7s ease 2.2s forwards}
      @keyframes fade{to{opacity:0}}
      button.done{background:#16a34a}
      button.done:hover{background:#22c55e}
      @keyframes pulse{50%{box-shadow:0 0 0 5px rgba(34,197,94,.25)}}
      .text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .text b{color:#fff;font-weight:600}
      button{all:unset;cursor:pointer;padding:4px 10px;border-radius:999px;background:#374151;color:#fff;font-size:12px;white-space:nowrap}
      button:hover{background:#4b5563}
      .x{padding:4px 7px;background:none;color:#9ca3af}
      .idle{padding-top:4px;padding-bottom:4px;opacity:.85}
    </style><div class=glow></div><div class=pill><i class=dot></i><span class=text></span>
      <button class=done title="I've finished here, carry on">Done</button><button class=open>Open thread</button><button class=stop>Stop</button><button class=x title="Leave this tab alone">✕</button></div>`;
    const $ = (sel) => root.querySelector(sel);
    m.parts = { glow: $('.glow'), pill: $('.pill'), dot: $('.dot'), text: $('.text'), open: $('.open'), stop: $('.stop'), done: $('.done') };
    const send = (action) => chrome.runtime.sendMessage({ type: 'mark-action', action }).catch(() => {});
    $('.open').onclick = () => send('open');
    $('.stop').onclick = () => send('stop');
    $('.done').onclick = () => send('done');
    $('.x').onclick = () => send('release');

    m.hide = (hidden) => {
      m.hidden = hidden;
      m.host.style.display = hidden ? 'none' : '';
    };

    const hasPrefix = (t) => PREFIX.test(t) || (!!m.mark && t.startsWith(`🐻 ${m.mark.name} · `));

    m.restoreIcons = () => {
      m.iconLink?.remove();
      m.iconLink = null;
      for (const [l, rel] of m.saved) {
        if (l.isConnected && l.rel === 'browserbear-icon') l.rel = rel;
      }
      m.saved.clear();
      for (const l of document.querySelectorAll('link[rel="browserbear-icon"]')) l.rel = 'icon';
    };

    m.stop = () => {
      clearTimeout(m.timer);
      m.timer = 0;
      m.observer.disconnect();
    };

    m.observe = () => {
      if (!m.mark || !chrome.runtime?.id) return;
      const watchHead = !m.titleYielded || !m.iconYielded;
      if (!m.hostYielded || watchHead) {
        m.observer.observe(document.documentElement, { childList: true });
      }
      if (watchHead && document.head) {
        m.observer.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['rel', 'href'] });
      }
    };

    const fighting = (channel) => {
      const now = Date.now();
      const recent = m.hits[channel].filter((t) => now - t < FIGHT_WINDOW_MS);
      recent.push(now);
      m.hits[channel] = recent;
      return recent.length >= FIGHT_LIMIT;
    };

    // Sites change their title and icon (Gmail's unread count): the page's
    // new one is kept for later and ours put back. Disconnected around our own
    // edits so they never re-trigger us, and any channel a reactive page keeps
    // reverting yields rather than looping.
    m.enforce = (fromObserver = false) => {
      // A script from before the extension reloaded: it can't reach the
      // extension any more, so it bows out rather than fight the new one.
      if (!chrome.runtime?.id || !m.mark) return m.stop();
      m.observer.disconnect();
      try {
        if (!m.titleYielded) {
          if (!hasPrefix(document.title)) m.siteTitle = document.title;
          const title = `🐻 ${m.mark.name} · ${m.siteTitle}`;
          if (document.title !== title) {
            if (fromObserver && fighting('title')) {
              m.titleYielded = true;
              if (hasPrefix(document.title)) document.title = m.siteTitle;
            } else {
              document.title = title;
            }
          }
        }

        if (!m.iconYielded) {
          for (const l of m.saved.keys()) if (!l.isConnected) m.saved.delete(l);
          if (!m.icon) {
            if (m.iconLink || m.saved.size) m.restoreIcons();
          } else {
            const pageIcons = document.querySelectorAll('link[rel~="icon" i]:not([data-browserbear])');
            const linkDrifted = !m.iconLink?.isConnected || m.iconLink.getAttribute('rel') !== 'icon' || m.iconLink.getAttribute('href') !== m.icon;
            const needIcon = pageIcons.length > 0 || linkDrifted;
            if (needIcon) {
              if (fromObserver && fighting('icon')) {
                m.iconYielded = true;
                m.restoreIcons();
              } else {
                for (const l of pageIcons) {
                  if (!m.saved.has(l)) m.saved.set(l, l.rel);
                  m.siteIcon = l.href;
                  l.rel = 'browserbear-icon';
                }
                if (linkDrifted) {
                  if (m.iconLink?.isConnected && m.iconLink.href && m.iconLink.getAttribute('href') !== m.icon) m.siteIcon = m.iconLink.href;
                  m.iconLink?.remove();
                  m.iconLink = Object.assign(document.createElement('link'), { rel: 'icon', href: m.icon });
                  m.iconLink.dataset.browserbear = '';
                  (document.head || document.documentElement).append(m.iconLink);
                }
              }
            }
          }
        }

        if (!m.hostYielded && !m.host.isConnected) {
          if (fromObserver && fighting('host')) {
            m.hostYielded = true;
          } else {
            document.documentElement.append(m.host);
          }
        }
      } finally {
        m.observe();
      }
    };

    m.schedule = () => {
      if (!chrome.runtime?.id || !m.mark) return m.stop();
      if (m.timer) return;
      m.timer = setTimeout(() => {
        m.timer = 0;
        m.enforce(true);
      }, ENFORCE_DELAY_MS);
    };
    m.observer = new MutationObserver(() => m.schedule());
  }

  if (!mark) {
    m.stop();
    const hadPrefix = PREFIX.test(document.title) || (!!m.mark && document.title.startsWith(`🐻 ${m.mark.name} · `));
    m.mark = null;
    m.host.remove();
    m.restoreIcons();
    if (hadPrefix) document.title = m.siteTitle;
    delete window.__browserbearMark;
    return;
  }

  m.stop();
  m.mark = mark;
  m.icon = icon;
  if (m.iconLink && m.iconLink.getAttribute('href') !== icon) {
    m.iconLink.remove();
    m.iconLink = null;
  }
  const colour = { working: '#22c55e', yours: '#f59e0b', idle: '#9ca3af' }[mark.state] || '#9ca3af';
  const p = m.parts;
  p.pill.className = `pill ${mark.state}${mark.thanks ? ' thanks fading' : ''}`;
  p.glow.className = `glow${mark.thanks ? ' fading' : ''}`;
  p.dot.style.background = colour;
  p.text.textContent = '';
  p.text.append('🐻 ', Object.assign(document.createElement('b'), { textContent: mark.name }), ` · ${mark.action}`);
  p.open.style.display = mark.url ? '' : 'none';
  p.stop.style.display = mark.stop ? '' : 'none';
  p.done.style.display = mark.finish ? '' : 'none';
  // The glow only while it's busy or waiting on you; an idle tab just keeps the small pill.
  p.glow.style.boxShadow = mark.state === 'idle' ? 'none' : `inset 0 0 0 3px ${colour}, inset 0 0 24px ${colour}55`;
  m.enforce(false);
}

// BrowserBear's window, or one made for the first tab, one open at a time from
// looking to making. Two opens at once with none (an agent's parallel
// commands, two threads starting together) made two, and the tab in the one
// that wasn't kept counted as the user's, so the agent's first click there was
// refused; sharing the one being made still let an open that had read the old
// window's id make another (the sweep of 1 Dec 2026, and Gemini's review).
let windowTurn = Promise.resolve();
function bearWindowOrNew(first) {
  const turn = windowTurn.then(async () => {
    const win = await bearWindow();
    if (win) return { win };
    const made = await chrome.windows.create({ url: first, focused: false, width: 1280, height: 900 });
    await chrome.storage.session.set({ bearWindow: made.id });
    return { win: made, made };
  });
  windowTurn = turn.catch(() => {});
  return turn;
}

async function bearWindow() {
  const { bearWindow: id } = await chrome.storage.session.get('bearWindow');
  if (!id) return null;
  return chrome.windows.get(id).catch(() => null);
}

// Groups left in BrowserBear's window by older versions: ungrouping, unlike
// closing the window, doesn't leave a saved group on your bookmarks bar.
async function ungroupAll(windowId) {
  const grouped = (await chrome.tabs.query({ windowId })).filter((t) => t.groupId !== -1);
  if (grouped.length) await chrome.tabs.ungroup(grouped.map((t) => t.id));
}

function waitForLoad(tabId, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved.removeListener(removed);
      // The tab may have closed meanwhile: that's an error, not a hang.
      chrome.tabs.get(tabId).then(resolve, reject);
    };
    const listener = (id, change) => {
      if (id === tabId && change.status === 'complete') done();
    };
    // A slow page still comes back after the timeout; the agent can look at
    // it and decide, rather than getting an error.
    const timer = setTimeout(done, timeoutMs);
    // Closed while loading: done looks it up and fails, rather than wait it out.
    const removed = (id) => id === tabId && done();
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.onRemoved.addListener(removed);
    chrome.tabs.get(tabId).then((t) => t.status === 'complete' && done(), () => done());
  });
}

// tabId -> the attach under way, shared by commands that arrive together. A
// detach meanwhile cancels it, so the attach finishing after can't count the
// tab attached when Chrome has let go: every command then failed as "not
// attached" until 30 s of quiet. Ours (release, handoff) fails the command
// for good, worded so the service doesn't retry it: retried as a cut-off, a
// goto attached again and navigated a tab just released. Chrome's own is
// said as a cut-off, which the service does retry.
const attaching = new Map();

async function attach(tabId) {
  if (!attached.has(tabId)) {
    let a = attaching.get(tabId);
    // One that was cancelled finishes undoing itself before a new one starts.
    while (a?.cancelled) {
      await a.done.catch(() => {});
      a = attaching.get(tabId);
    }
    if (!a) {
      forgetFrames(tabId);
      const me = { cancelled: false };
      // Cancelled once Chrome had attached: let go again, or the debugger
      // (and Chrome's bar) stayed on a tab just handed to the user, with no
      // idle timer to take it off.
      me.done = debuggerOn(tabId)
        .then(async () => {
          if (me.cancelled) await chrome.debugger.detach({ tabId }).catch(() => {});
        })
        .finally(() => attaching.get(tabId) === me && attaching.delete(tabId));
      attaching.set(tabId, a = me);
    }
    // Checked even when the attach failed: letting go mid-attach can fail its
    // Page.enable as "not attached", which the service would send again, into
    // a tab just released or handed over (Codex's and Gemini's reviews).
    const failed = await a.done.then(() => null, (e) => e);
    if (a.cancelled === 'ours') throw new Error(`BrowserBear let go of tab ${tabId} (released or handed over) as this command was starting, so it didn't run`);
    if (failed) throw failed;
    if (a.cancelled) throw new Error(`Debugger is not attached to the tab with id: ${tabId}. (Chrome cut it off as it attached)`);
  }
  clearTimeout(attached.get(tabId));
  // A dialog waiting on an answer isn't idle.
  attached.set(tabId, setTimeout(() => (dialogs.has(tabId) ? attach(tabId) : detach(tabId)), IDLE_DETACH_MS));
}

async function debuggerOn(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    // So dialogs (like "Leave site?") are reported from the first command.
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch((e) => {
      // Chrome cut us off as we attached (canceled_by_user, when its
      // "debugging this browser" bar can't show: another copy of BrowserBear
      // with this name is debugging a tab, see CUT_OFF). Said the way
      // Chrome says it before a command is sent, so the service knows the
      // command never ran and tries again: "Detached while handling command"
      // would read as one that may have (Zoho, 17 Nov 2026).
      if (/Detached while handling|not attached/.test(String(e?.message))) throw new Error(`Debugger is not attached to the tab with id: ${tabId}. (Chrome cut it off as it attached)`);
      throw e;
    });
  } catch (e) {
    if (!String(e?.message).includes('Another debugger is already attached')) throw e;
    // Fine if it's ours from before a worker restart, which a command shows.
    // It may be another's: DevTools, or a second copy of BrowserBear in this
    // profile (the Web Store's next to an unpacked one, 19 Nov 2026), and
    // then every command would fail as "not attached" while it's counted ours.
    // Browser-side, so a page stuck in a dialog or a loop still answers.
    const ours = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo').then(() => true, () => false);
    // Worded so the service doesn't take it for Chrome cutting us off, and retry.
    if (!ours) throw new Error(`another debugger has tab ${tabId} (DevTools open on it, or a second copy of BrowserBear in this profile: browserbear profiles says), so BrowserBear can't get in. The page itself is fine; close DevTools there, or remove the extra BrowserBear at chrome://extensions`);
  }
}

// Points other extensions' frames in the tab at about:blank (and hides them),
// and says whose they were. Blanking rather than removing, so the extension
// that put one there is less likely to notice and make another. Frames inside
// closed shadow roots (1Password's) count too: chrome.dom can see into those.
// With blank: false it only names them.
async function blankExtensionFrames(tabId, { blank = true } = {}) {
  const results = await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      args: [chrome.runtime.id, blank],
      func: (self, blank) => {
        const ids = [];
        // chrome.dom throws on anything that isn't an HTML element, and one
        // svg on the page would then lose the whole scan, leaving the tab
        // locked (BTC Markets' sign-in page, 1 Nov).
        const shadowOf = (el) => (el instanceof HTMLElement && chrome.dom?.openOrClosedShadowRoot?.(el)) || el.shadowRoot;
        const visit = (root) => {
          for (const el of root.querySelectorAll('*')) {
            const shadow = shadowOf(el);
            if (shadow) visit(shadow);
            if (!['IFRAME', 'FRAME', 'EMBED', 'OBJECT'].includes(el.tagName)) continue;
            const m = /^chrome-extension:\/\/([a-p]{32})/.exec(el.src || el.data || '');
            // 1Password's sign-on frame says about:blank, then sends itself to its
            // own page, so its src gives nothing away (auth.convex.dev, 2 Nov). A
            // really blank frame shares our origin; that one's document is shut to us.
            const moved = el.tagName === 'IFRAME' && /^(about:blank)?$/.test(el.src) && el.contentDocument === null;
            if (m ? m[1] === self : !moved) continue;
            ids.push(m ? m[1] : 'a frame hiding its address');
            if (!blank) continue;
            el.style.setProperty('display', 'none', 'important');
            if (el.tagName === 'OBJECT') el.data = 'about:blank';
            else el.src = 'about:blank';
          }
        };
        visit(document);
        return ids;
      },
    })
    .catch(() => []);
  const ids = [...new Set(results.flatMap((r) => r.result || []))];
  // Give the blanked frames a moment to actually navigate away.
  if (blank && ids.length) await new Promise((r) => setTimeout(r, 200));
  return ids;
}

// Whether another extension's frame in the tab may be cleared to get the
// debugger in (see ops.cdp). Without a word from the service, only in
// BrowserBear's window: a user's page is left as it is. Not by handedOff,
// which keeps a tab after its handoff has finished; the service knows that.
async function mayClearFrames(tabId, frames) {
  if (frames === 'clear' || frames === 'keep') return frames === 'clear';
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const { bearWindow } = await chrome.storage.session.get('bearWindow');
  return !!tab && bearWindow != null && tab.windowId === bearWindow;
}

function forgetFrames(tabId, by = 'ours') {
  // An attach under way is cancelled, not dropped: it lets go itself once
  // Chrome answers, and commands after wait for that.
  // Ours wins over Chrome's: a release after Chrome cut it off still means
  // the command mustn't be sent again.
  const a = attaching.get(tabId);
  if (a && (by === 'ours' || !a.cancelled)) a.cancelled = by;
  frameSessions.delete(tabId);
  autoAttached.delete(tabId);
  dialogs.delete(tabId);
}

async function detach(tabId) {
  forgetFrames(tabId);
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  // An attach still under way lets go itself once it's on; waited for (a
  // little), so a handoff doesn't put the tab in front of the user and then
  // get Chrome's debugging bar and a Page.enable after (Gemini's review).
  const a = attaching.get(tabId);
  if (a) await Promise.race([a.done.catch(() => {}), new Promise((r) => setTimeout(r, 2_000))]);
  // Even when not remembered: a worker restarted since attaching forgets, and
  // release then left Chrome's bar up. Detaching a tab we're not on just fails.
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  forgetFrames(tabId, 'chrome');
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  post({ type: 'event', event: 'detached', tabId, reason });
});

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
  if (method === 'Target.attachedToTarget' && params.targetInfo?.type === 'iframe') {
    if (!frameSessions.has(tabId)) frameSessions.set(tabId, new Map());
    const { targetId, url } = params.targetInfo;
    frameSessions.get(tabId).set(params.sessionId, { targetId, url, parent: sessionId || null });
    // A cross-origin frame inside that one (reCAPTCHA in a payments form).
    chrome.debugger.sendCommand({ tabId, sessionId: params.sessionId }, 'Target.setAutoAttach', AUTO_ATTACH).catch(() => {});
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    frameSessions.get(tabId)?.delete(params.sessionId);
    return;
  }
  // The rest is about the tab itself, not one of its frames.
  if (sessionId) return;
  // Only what the service needs to know about; everything else stays here.
  if (method === 'Page.javascriptDialogOpening') {
    dialogs.add(tabId);
    post({ type: 'event', event: 'dialog', tabId, params });
  }
  if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(tabId);
    post({ type: 'event', event: 'dialogClosed', tabId });
  }
});

// The setup page: a checklist of what this profile still needs. It opens by
// itself on first install, and from the toolbar button (the manifest's action
// has no popup, so a click lands here).
const SETUP_URL = chrome.runtime.getURL('setup.html');

async function openSetup() {
  const [tab] = await chrome.tabs.query({ url: SETUP_URL });
  if (!tab) return chrome.tabs.create({ url: SETUP_URL });
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

chrome.action.onClicked.addListener(() => openSetup());

// The setup page polls this every second or so.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || msg?.type !== 'setup-status') return;
  connect(); // in case the worker slept and lost its port
  reply({ link: { ...link } });
});

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(({ reason }) => {
  connect();
  if (reason === 'install') openSetup();
});
// Alarms wake a sleeping worker, so a lost port gets reopened within a minute
// even if the reconnect timer died with the worker.
chrome.alarms.create('browserbear-reconnect', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(connect);
connect();
