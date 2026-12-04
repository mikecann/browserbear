// The service's calls to one connected profile's extension. Each settles
// exactly once: by its answer, its timer, a dialog opening in its tab, or the
// connection ending. Once the connection has ended a new call fails at once:
// written to a socket nobody reads, it waited out its whole timer and then
// said it timed out (a `goto` across a `browserbear reload` took 30 s to fail).
export function createCalls({ write, label, nextId, makeError = (m) => new Error(m), timers = globalThis }) {
  const pending = new Map(); // id -> { resolve, reject, timer, tabId }
  let ended = null; // why, once the connection has gone

  const take = (id) => {
    const w = pending.get(id);
    if (!w) return null;
    pending.delete(id);
    timers.clearTimeout(w.timer);
    return w;
  };

  return {
    get size() {
      return pending.size;
    },
    get ended() {
      return ended;
    },
    call(op, args = {}, timeoutMs = 30_000) {
      if (ended) return Promise.reject(Object.assign(new Error(ended), { notSent: true }));
      const id = nextId();
      return new Promise((resolve, reject) => {
        const timer = timers.setTimeout(() => {
          take(id);
          reject(Object.assign(new Error(`${op} timed out after ${timeoutMs / 1000}s in ${label()}`), { timedOut: true }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, tabId: args.tabId });
        try {
          write({ id, op, args });
        } catch (e) {
          take(id);
          reject(Object.assign(e, { notSent: true }));
        }
      });
    },
    // An answer: { id, ok, result } or { id, ok: false, error }. A late or
    // unknown one is dropped.
    answer(msg) {
      const w = take(msg.id);
      if (!w) return false;
      if (msg.ok) w.resolve(msg.result);
      else w.reject(makeError(msg.error));
      return true;
    },
    // Fails whatever was waiting on one tab (a dialog came up in it).
    failTab(tabId, error) {
      for (const [id, w] of pending) if (w.tabId === tabId) take(id).reject(error);
    },
    end(why) {
      ended ??= why;
      for (const id of [...pending.keys()]) take(id).reject(new Error(why));
    },
  };
}
