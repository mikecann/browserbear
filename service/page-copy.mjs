// A picture of a page Chrome isn't drawing. While another user has the Mac's
// screen (fast user switching, or the login window), Chrome draws none of this
// user's windows: Page.captureScreenshot waits for a frame that never comes and
// times out after 20 s, though clicks, typing and reading all work (28 Dec
// 2026). Saving the page needs no frame, so shot saves a copy (MHTML, as
// "Save page as" does) and the agents' browser, which has no window and so
// draws whoever is on screen, shows that and takes the picture. The copy runs
// no scripts and reaches no network, so no sign-in leaves the user's Chrome.
import fs from 'node:fs';

// Whether this user's session is the one on the Mac's screen: macOS gives
// /dev/console to whoever is. BROWSERBEAR_CONSOLE is for tests.
export function onScreen({ file = process.env.BROWSERBEAR_CONSOLE || '/dev/console', mac = process.platform === 'darwin' || !!process.env.BROWSERBEAR_CONSOLE, uid = process.getuid?.() } = {}) {
  if (!mac) return true;
  try {
    return fs.statSync(file).uid === uid;
  } catch {
    return true;
  }
}

// Whether the page gets frames at all. Asked as well as onScreen, as a session
// watched over Screen Sharing may be drawn without having the Mac's own screen.
export const DRAWS = `new Promise((resolve) => {
  requestAnimationFrame(() => resolve(true));
  setTimeout(() => resolve(false), 1000);
})`;

// Every element of one document, into open shadow roots, in document order. In
// both pages, so the nth visible field in one is the nth in the other. frameIn
// is the document in an iframe, or null for one from another site.
const WALK = `
  const allIn = (doc) => {
    const all = [];
    (function walk(root) { for (const el of root.querySelectorAll('*')) { all.push(el); if (el.shadowRoot) walk(el.shadowRoot); } })(doc);
    return all;
  };
  const frameIn = (el) => { try { return el.contentDocument; } catch { return null; } };
  const seen = (el) => el.getClientRects().length > 0;
  const isField = (el) => /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
  const name = (el) => [el.tagName, el.id, el.getAttribute('class') || '', el.getAttribute('name') || '', el.getAttribute('type') || ''].join('|');`;

// Runs in the user's page and changes nothing there. What a saved copy leaves
// out: what's typed in fields, canvases, scroll positions inside the page, and
// the styles of web components, in the page and in each frame from the same
// site. A password's length only, never the password.
export const LEFT_OUT = `(() => {${WALK}
  let room = 20e6; // of canvas pictures
  const leftIn = (doc) => {
    const all = allIn(doc), win = doc.defaultView;
    const scrolled = (el) => el !== doc.scrollingElement && (el.scrollTop || el.scrollLeft);
    return {
      x: win.scrollX, y: win.scrollY,
      fields: all.filter((el) => isField(el) && seen(el)).map((el) => ({
        name: name(el),
        value: el.type === 'password' ? '\\u2022'.repeat(el.value.length) : el.type === 'file' ? '' : el.value,
        checked: !!el.checked, mixed: !!el.indeterminate,
        picked: el.tagName === 'SELECT' ? [...el.options].map((o) => o.selected) : null,
      })),
      scrolls: all.flatMap((el) => (scrolled(el) ? [{ name: name(el), nth: all.filter((o) => o.tagName === el.tagName && seen(o)).indexOf(el), top: el.scrollTop, left: el.scrollLeft }] : [])),
      canvases: all.filter((el) => el.tagName === 'CANVAS').map((el) => {
        const box = { name: name(el), width: el.offsetWidth, height: el.offsetHeight, display: win.getComputedStyle(el).display, data: null };
        if (!seen(el) || !box.width || !box.height) return { ...box, hidden: true };
        try {
          const data = el.toDataURL();
          if (data.length <= room) { room -= data.length; box.data = data; }
        } catch {} // drawn with another site's picture, so it can't be read
        return box;
      }),
      shadows: all.filter((el) => el.shadowRoot).map((el) => ({
        name: name(el),
        css: [...el.shadowRoot.styleSheets, ...el.shadowRoot.adoptedStyleSheets].map((s) => {
          try { return [...s.cssRules].map((r) => r.cssText).join('\\n'); } catch { return ''; }
        }).join('\\n'),
      })),
      // Ones too small to see (trackers' and sign-in helpers') don't count.
      frames: all.filter((el) => el.tagName === 'IFRAME' && seen(el) && el.offsetWidth > 9 && el.offsetHeight > 9).map((el) => {
        const inside = frameIn(el);
        return { name: name(el), left: inside?.defaultView ? leftIn(inside) : null };
      }),
    };
  };
  return { width: innerWidth, height: innerHeight, scale: devicePixelRatio, ...leftIn(document) };
})()`;

// Runs in the copy. Puts those back and returns how many of each it couldn't,
// for a note to the agent: a wrong picture is worse than a gap it knows about.
export const putBack = (left) => `(() => {${WALK}
  const missing = { fields: 0, canvases: 0, scrolls: 0, frames: 0 };
  const waits = [];
  // In order, so ones the copy dropped (hidden ones) are stepped over.
  const match = (wants, have) => {
    let i = 0;
    return wants.map((w) => {
      const at = have.findIndex((el, n) => n >= i && name(el) === w.name);
      if (at < 0) return null;
      i = at + 1;
      return have[at];
    });
  };
  const putIn = (doc, left) => {
    let all = allIn(doc);
    for (const el of all) if (el.localName === 'browserbear-mark') el.remove();
    match(left.shadows, all.filter((el) => el.shadowRoot)).forEach((el, i) => {
      if (!el || !left.shadows[i].css) return;
      const style = doc.createElement('style');
      style.textContent = left.shadows[i].css;
      el.shadowRoot.prepend(style);
    });
    // A page without scripts shows a canvas as empty text, so a picture goes in its place.
    match(left.canvases, all.filter((el) => el.tagName === 'CANVAS')).forEach((el, i) => {
      const c = left.canvases[i];
      if (c.hidden) return;
      if (!el || !c.data) missing.canvases++;
      if (!el) return;
      const img = doc.createElement('img');
      for (const a of el.attributes) if (!/^(width|height|src)$/i.test(a.name)) img.setAttribute(a.name, a.value);
      if (c.data) img.src = c.data;
      img.style.cssText += ';box-sizing:border-box;width:' + c.width + 'px;height:' + c.height + 'px;display:' + (c.display === 'inline' ? 'inline-block' : c.display);
      el.replaceWith(img);
    });
    all = allIn(doc);
    const fields = all.filter((el) => isField(el) && seen(el));
    const same = fields.length === left.fields.length && fields.every((el, i) => name(el) === left.fields[i].name);
    if (!same) missing.fields += left.fields.filter((f) => f.value || f.checked).length;
    else fields.forEach((el, i) => {
      const f = left.fields[i];
      if (f.picked) [...el.options].forEach((o, n) => { o.selected = !!f.picked[n]; });
      else if (el.type === 'checkbox' || el.type === 'radio') { el.checked = f.checked; el.indeterminate = f.mixed; }
      else if (el.type !== 'file') el.value = f.value;
    });
    match(left.frames, all.filter((el) => el.tagName === 'IFRAME')).forEach((el, i) => {
      const inside = left.frames[i].left && el && frameIn(el);
      if (inside?.defaultView) putIn(inside, left.frames[i].left);
      else missing.frames++;
    });
    for (const s of left.scrolls) {
      const el = all.filter((o) => o.tagName === s.name.split('|')[0] && seen(o))[s.nth];
      if (el && name(el) === s.name) el.scrollTo({ top: s.top, left: s.left, behavior: 'instant' });
      else missing.scrolls++;
    }
    doc.defaultView.scrollTo({ top: left.y, left: left.x, behavior: 'instant' });
    waits.push(doc.fonts.ready, ...[...doc.images].map((i) => i.decode().catch(() => {})));
  };
  putIn(document, ${JSON.stringify(left).replace(/</g, '\\u003c')});
  return Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 3000))]).then(() => missing);
})()`;

// Where the copy's page and the parts of it saved without an address are served.
export const COPY_ORIGIN = 'https://page-copy.invalid/';

// The saved page's files, by address: { type, body (a Buffer) }, the page itself
// at COPY_ORIGIN. Chrome could open the .mhtml as it is, but it shows every
// field and button in one as disabled, so they're served as an ordinary page.
export function filesOf(mhtml) {
  const [head, ...rest] = mhtml.split(/\r?\n\r?\n/);
  const boundary = /boundary="([^"]+)"/i.exec(head)?.[1];
  if (!boundary) throw new Error("Chrome's copy of the page isn't in the form expected");
  const files = new Map();
  // The page's own policy would block what's put back; a refresh would leave the copy.
  const plain = (html) => html.replace(/<meta\b[^>]*\bhttp-equiv=["']?(content-security-policy|refresh)\b[^>]*>/gi, '')
    // Chrome writes web components with the attribute's old name, which only an .mhtml still has read.
    .replace(/<template shadowmode=/g, '<template shadowrootmode=');
  const served = (text) => text.replace(/\bcid:([^"'()\s<>&]+)/g, (_, id) => COPY_ORIGIN + encodeURIComponent(id));
  for (const part of rest.join('\r\n\r\n').split(`--${boundary}`)) {
    const at = /\r?\n\r?\n/.exec(part);
    if (!at) continue;
    const headers = Object.fromEntries(part.slice(0, at.index).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).filter(Boolean).map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
    if (!headers['content-type']) continue;
    const raw = part.slice(at.index + at[0].length);
    const how = headers['content-transfer-encoding']?.toLowerCase();
    let body = how === 'base64' ? Buffer.from(raw, 'base64') : how === 'quoted-printable' ? unquote(raw) : Buffer.from(raw);
    const type = headers['content-type'].split(';')[0].trim();
    const text = /^text\/|svg|xml/.test(type);
    if (/^text\/(html|css)$/.test(type) || type === 'application/xhtml+xml') body = Buffer.from(served(type === 'text/css' ? body.toString() : plain(body.toString())));
    const file = { type: text ? `${type}; charset=utf-8` : type, body };
    if (!files.size) files.set(COPY_ORIGIN, file);
    const id = /^<(.+)>$/.exec(headers['content-id'] || '')?.[1];
    if (id) files.set(COPY_ORIGIN + encodeURIComponent(id), file);
    const from = headers['content-location'];
    if (from) files.set(from.startsWith('cid:') ? served(from) : from.split('#')[0], file);
  }
  if (!files.size) throw new Error("Chrome's copy of the page was empty");
  return files;
}
const unquote = (text) => Buffer.from(text.replace(/=\r?\n/g, '').replace(/[^\x00-\x7f]/g, (c) => Buffer.from(c).toString('latin1')).replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');

// What to tell the agent about a picture made this way.
export function copyNote(missing) {
  const gaps = [
    missing.canvases && `${missing.canvases} canvas${missing.canvases === 1 ? '' : 'es'} (charts, maps) left blank`,
    missing.fields && "what's typed in its fields is missing",
    missing.scrolls && 'parts that scroll by themselves may be at the top',
    missing.frames && `what's typed, drawn or scrolled in ${missing.frames} embedded frame${missing.frames === 1 ? '' : 's'} (often another site's) may be missing`,
  ].filter(Boolean);
  return `(another user has this Mac's screen, so Chrome isn't drawing this page: that's a picture of a copy of it, with animations where they stopped and some fonts and icons plainer${gaps.length ? `, and ${gaps.join(', and ')}` : ''})`;
}
