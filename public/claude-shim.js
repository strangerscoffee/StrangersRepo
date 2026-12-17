// claude-shim.js: the diary's data connection. The page (public/diary/*.js) talks to its data only through
// window.claude.use(name), the API it was first written against in Claude (docs/runtime-api.md);
// this implements it against the Worker's /api routes. Loaded after /shared/core.js and before the diary's scripts.
//
// It also keeps the diary usable on bad Wi-Fi: a change that can't reach the server is queued on this
// device (localStorage), shown straight away, and sent in order once the connection is back. The page
// hears about it through a "diary:connection" event ({offline, pending}).
(() => {
  "use strict";

  /* ---------- the signed-in person ---------- */

  const { goSignIn } = SC; // public/shared/core.js

  // Never settles when redirecting to sign-in, so the page doesn't start up with no one signed in. With no
  // connection yet (4G dropping as the page opens), it asks again, waiting a little longer each time, rather than
  // failing: the page starts as soon as it's answered.
  const mePromise = SC.startSession({ clear: clearIdentityData }).then(me => me || new Promise(() => {}));

  // Safari can bring a page back from memory (going back to a tab) after the session has ended: check, and go to
  // sign-in rather than show a page that can't load anything.
  SC.recheckOnPageshow(() => goSignIn());

  // Sign-off asks for a typed name; start it from the signed-in person's. The page fills the box from
  // localStorage on its first render, before we know who's signed in, so clear the last person's name
  // straight away (devices are shared) and set this person's once known.
  try { localStorage.removeItem("sfbb.signName"); } catch (e) {}
  mePromise.then((me) => { try { localStorage.setItem("sfbb.signName", me.user.name); } catch (e) {} });

  /* ---------- API calls ---------- */

  const OFFLINE = "unavailable";
  let identityInvalid = false;
  function clearIdentityData() {
    identityInvalid = true;
    for (const subscription of subs.values()) { subscription.raw = undefined; subscription.last = undefined; }
    subs.clear(); vers.clear(); clearTimeout(timer); clearTimeout(retryTimer); line?.dispose();
    // Keep the owner's unsent queue in its existing key; never replay it as the replacement account.
  }

  async function call(url, init) {
    const me = await mePromise;
    if (identityInvalid || !(await SC.ensureSession())) throw { code: OFFLINE, message: "Verify your sign-in before continuing." };
    init = Object.assign({}, init);
    const headers = new Headers(init.headers || {});
    headers.set("x-expected-user-id", me.user.id); headers.set("x-expected-user-role", me.user.role);
    init.headers = headers;
    let res;
    try {
      res = await fetch(url, init);
    } catch (e) {
      throw { code: OFFLINE, message: "Couldn't reach the diary. Check your connection." };
    }
    let body = null;
    try { body = await res.json(); } catch (e) { /* not JSON */ }
    if (body && body.code === "session_changed") throw { code: "session_changed", message: body.message };
    if (res.status === 401) goSignIn();
    // A gateway error means the request didn't get through: treat it like no connection.
    if (res.status === 502 || res.status === 503 || res.status === 504) throw { code: OFFLINE, message: "The diary didn't respond. Try again." };
    if (res.status === 401) throw { code: "unauthenticated", message: (body && body.message) || "Signed out." };
    if (!res.ok) throw Object.assign({}, body || {}, { code: (body && body.code) || OFFLINE, message: (body && body.message) || `HTTP ${res.status}`, retry: res.status >= 500, httpStatus: res.status });
    return body;
  }

  const api = (op, body, signal) =>
    call("/api/db/" + op, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  /** A write; afterwards this device knows the document's new version. */
  async function send(op, body) {
    // A timed-out checkbox request might still reach the Worker. Its version guard prevents it from
    // reapplying after its retry and newer taps. Merge the same items onto a newer row on a real conflict.
    const guard = body.ifVersion === undefined && isChecklistEdit(op, body);
    if (guard) body = { ...body, ifVersion: vers.get(body.path) ?? 0 };
    // Handover creation uses a fresh document ID. Keep old journal entries insert-only as well, so a
    // recovered response cannot replace checklist progress or reopen a note someone has cleared.
    const handover = isHandoverCreate(op, body);
    if (handover) body = { ...body, ifVersion: 0 };
    for (let retries = 0; ; retries++) {
      try {
        const r = await api(op, body);
        if (isPage(body.path) && (r?.ok !== true || !Number.isInteger(r.ver))) {
          throw { code: OFFLINE, message: "The diary didn't confirm the save." };
        }
        if (r && typeof r.ver === "number") {
          seen(body.path, r.ver);
          retainConfirmedWrite(op, body, r.ver);
        }
        return guard ? { ...r, checklistBaseVersion: body.ifVersion } : r;
      } catch (e) {
        if (e?.code !== "conflict" || !e.current) throw e;
        seen(body.path, e.current.ver);
        if (handover && e.current.exists && e.current.data?.by === body.data.by && e.current.data.at === body.data.at &&
            e.current.data.day === body.data.day && e.current.data.kind === body.data.kind) {
          return { ok: true, ver: e.current.ver };
        }
        if (!guard || retries >= 4 || !e.current.exists || !(e.current.ver > body.ifVersion)) throw e;
        body = { ...body, ifVersion: e.current.ver };
      }
    }
  }

  /* ---------- versions: what this device has seen of each document ----------
   Every write gets a new version from the server (docs/runtime-api.md, "Changes from several devices"). A save
   that replaces a document (or a list in it) says which version it was based on, so the server refuses it with
   `conflict` if another device changed it meanwhile, instead of silently overwriting that change. */
  const vers = new Map(); // path -> highest version seen
  const seen = (path, v) => { if (typeof v === "number" && v > (vers.get(path) || 0)) vers.set(path, v); };
  // Day and week pages normally merge without a version. Checklist requests use the guard in send().
  const isPage = (path) => /(^|\/)(days|weeks)\/[^/]+$/.test(path);
  const isEditorSet = (op, path) => op === "set" && /^(?:sites\/[^/]+\/)?(?:plans|inspections)\/[^/]+$/.test(path);
  const isHandoverCreate = (op, body) => op === "set" && (body.ifVersion === undefined || body.ifVersion === 0) &&
    /^(?:sites\/[^/]+\/)?handover\/[^/]+$/.test(body.path) && body.data?.cleared === null &&
    typeof body.data.by === "string" && typeof body.data.at === "number" && typeof body.data.day === "string";
  const isTaskFormWrite = (op, body) => (op === "set" ? body.data : body.patch)?.linkId &&
    /^(?:sites\/[^/]+\/)?(?:extras|cleaning|fire)\/[^/]+$/.test(body.path);
  function isChecklistEdit(op, body) {
    if (!isPage(body.path)) return false;
    const edit = op === "set" ? body.data : body.patch;
    return [edit?.items, edit?.opening?.items, edit?.closing?.items].some(isObjV);
  }
  const hasArray = (v) => Array.isArray(v) || (isObjV(v) && !("$op" in v) && Object.values(v).some(hasArray));
  function isObjV(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
  /** The version a write is based on: the page's own (opts.ifVersion), else what this device last saw, for a
   * replace, a delete, or an update that replaces a list. undefined: no check (a new document, or a merge). */
  function baseFor(op, body, opts) {
    if (opts && opts.ifVersion !== undefined) return opts.ifVersion;
    if (isPage(body.path)) return undefined;
    if (op === "update" && !hasArray(body.patch)) return undefined;
    return vers.get(body.path);
  }

  /* ---------- the offline queue ---------- */

  let queue = [];     // projection of the device journal, shared by tabs for this account
  let queueKey = "";
  let recoveringQueue = false;
  let peerSettledWrite = false;
  let offline = false;
  let flushing = null;
  let onlineGeneration = 0;
  let lastQueuedAt = 0;
  const consumed = new Set(); // avoid retrying in this tab if acknowledging storage fails
  const volatile = new Map(); // storage failure: still try to send, but never claim this survives closing
  const fireCollection = /^(?:sites\/[^/]+\/)?fire$/;
  const isPrivateWrite = path => /(^|\/)(staff|contacts|onboarding|accidents)\/[^/]+$/.test(path);
  const journalPrefix = () => queueKey + ":";
  function syncQueue() {
    if (!queueKey) return;
    const loaded = new Map(volatile);
    try {
      let legacy;
      try { legacy = JSON.parse(localStorage.getItem(queueKey) || "[]"); } catch { legacy = []; }
      // Preserve legacy private drafts under the owner's old key, but don't put them on the replay path.
      for (const [i, w] of (Array.isArray(legacy) ? legacy : []).entries()) {
        if (!w?.path || isPrivateWrite(w.path)) continue;
        const id = "legacy-" + i;
        if (!consumed.has(id) && localStorage.getItem(journalPrefix() + id) !== "sent") loaded.set(id, { ...w, id, queuedAt: 0, legacyIndex: i });
      }
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(journalPrefix())) continue;
        const raw = localStorage.getItem(key);
        if (!raw || raw === "sent") continue;
        let item;
        try { item = JSON.parse(raw); } catch { continue; }
        if (!item?.id || consumed.has(item.id) || !item.path || isPrivateWrite(item.path)) continue;
        loaded.set(item.id, item);
      }
      // This tab removes its own acknowledged and refused entries before resyncing.
      // The journal carries no outcome for a pending entry removed by a peer.
      const known = new Set(queue.map(w => w.id));
      const peerSettled = queue.some(w => !loaded.has(w.id));
      queue = [...loaded.values()].sort((a,b) => a.queuedAt-b.queuedAt || (a.legacyIndex??0)-(b.legacyIndex??0) || a.id.localeCompare(b.id));
      // Non-checklist writes are journaled only after a failed save or behind an existing wait.
      // Ordinary online checklist taps use the journal too, so their arrival alone is expected.
      const peerRecovery = queue.some(w => !known.has(w.id) && !isChecklistEdit(w.op, w));
      recoveringQueue ||= peerRecovery;
      peerSettledWrite ||= peerSettled;
      return peerSettled || peerRecovery;
    } catch {
      // Retain known data while blocked from storage rather than replacing the queue with an empty one.
      queue = [...new Map([...queue.map(w => [w.id,w]), ...volatile]).values()];
    }
  }
  mePromise.then((me) => {
    if (identityInvalid) return;
    queueKey = "sfbb.queue." + me.user.id;
    syncQueue();
    if (queue.length) {
      recoveringQueue = true;
      announce(); flush();
    }
  });
  window.addEventListener("storage", e => {
    if (identityInvalid || !queueKey || (e.key != null && e.key !== queueKey && !e.key.startsWith(journalPrefix()))) return;
    syncQueue();
    announce(); redeliver();
    if (queue.length) flush(); else refresh();
  });
  function storeWrite(w) {
    w.id = randomId();
    w.queuedAt = lastQueuedAt = Math.max(Date.now(), lastQueuedAt+1, (queue.at(-1)?.queuedAt||0)+1);
    try { localStorage.setItem(journalPrefix() + w.id, JSON.stringify(w)); }
    catch { volatile.set(w.id, w); }
    queue.push(w);
  }
  function forgetWrite(w) {
    try {
      if (w.legacyIndex != null) localStorage.setItem(journalPrefix() + w.id, "sent");
      else localStorage.removeItem(journalPrefix() + w.id);
    } catch { consumed.add(w.id); /* replay may be needed after reopening if storage has become inaccessible */ }
    volatile.delete(w.id);
  }

  function announce() {
    const pending = queue.length, peerSettled = peerSettledWrite;
    if (!pending) { recoveringQueue = false; peerSettledWrite = false; }
    window.dispatchEvent(new CustomEvent("diary:connection", { detail: {
      offline, pending, volatile: volatile.size, recovering: recoveringQueue,
      retrying: recoveringQueue && retryTimer !== null, peerSettled,
    } }));
  }

  function setOffline(v) {
    if (offline === v) return;
    offline = v;
    announce();
  }

  const checklistReports = new Map(); // live UI observers only; the journal still stores ordinary writes
  function settleChecklistReport(id, status) {
    const settle = checklistReports.get(id);
    if (settle) { checklistReports.delete(id); settle(status); }
  }

  let dropped = 0; // changes refused for good since the page loaded (the page says so rather than "all saved")
  let retryWait = 0, retryTimer = null;
  function retryLater() {
    if (identityInvalid) return;
    retryWait = Math.min(retryWait ? retryWait * 2 : 5000, 120000);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (recoveringQueue) announce();
      flush();
    }, retryWait);
    if (recoveringQueue) announce();
  }

  /** Sends queued changes in order. Stops at the first that can't get through (still offline). */
  function flush() {
    if (flushing) return flushing;
    if (!queue.length || identityInvalid || retryTimer) return;
    const drain = async () => {
      if (syncQueue()) announce();
      while (queue.length && !identityInvalid) {
        const w = queue[0];
        const startedOnlineGeneration = onlineGeneration;
        let result, refused = false;
        const ifVersion = w.after && !isPage(w.path) ? vers.get(w.path) : w.ifVersion;
        try {
          if (w.op === "update") {
            try { result = await send("update", { path: w.path, patch: w.patch, ifVersion }); }
            catch (e) {
              // A day or week page that doesn't exist yet is created by merging; anything else that's gone was
              // deleted meanwhile, and stays deleted (no nameless stub brought back).
              if (e?.code !== "not_found" || !isPage(w.path)) throw e;
              const key = parentOf(w.path).endsWith("days") ? "date" : "week";
              result = await send("set", { path: w.path, data: { ...w.patch, [key]: idOf(w.path) }, ifVersion });
            }
          } else if (w.op === "set") result = await send("set", { path: w.path, data: w.data, ifVersion });
          else await send("delete", { path: w.path, ifVersion });
        } catch (e) {
          if (identityInvalid) return;
          if (e && e.code === OFFLINE) {
            // A failed attempt may have been in flight when the browser reconnected. Retry this
            // entry under the same lock, with current session proof, before arming a backoff.
            if (startedOnlineGeneration !== onlineGeneration && navigator.onLine !== false && !e.httpStatus) continue;
            setOffline(true); retryLater(); break;
          }
          // Signed out, busy or a fault on the server: keep everything and try again later (after signing in,
          // for a session that ended). Only a change that's refused for good is dropped.
          if (e && (e.code === "unauthenticated" || e.code === "session_changed" || e.code === "session_unverified" || e.code === "rate_limited" || e.code === "internal" || e.code === "quota_exceeded" || e.code === "aborted" || e.retry)) {
            recoveringQueue = true;
            retryLater();
            break;
          }
          refused = true;
          dropped++;
          const msg = e && e.code === "conflict" ? "It was changed on another device while this one was offline, so this device's change wasn't saved. Check it and do it again." : e && e.message;
          window.dispatchEvent(new CustomEvent("diary:dropped", { detail: { path: w.path, message: msg, conflict: e && e.code === "conflict" } }));
        }
        if (identityInvalid) return;
        forgetWrite(w);
        queue = queue.filter(entry => entry.id !== w.id);
        syncQueue();
        announce();
        if (isPage(w.path) || isEditorSet(w.op, w.path) || isTaskFormWrite(w.op, w) || isHandoverCreate(w.op, w)) redeliver();
        settleChecklistReport(w.id, refused ? { status: "refused" } :
          { status: "saved", version: result?.ver, baseVersion: result?.checklistBaseVersion });
      }
      if (!queue.length) { setOffline(false); retryWait = 0; }
    };
    // Browsers supporting Web Locks replay a shared journal in only one tab at a time.
    const locks = globalThis.navigator?.locks;
    flushing = Promise.resolve().then(() => locks
      ? locks.request(queueKey, { ifAvailable: true }, lock => lock ? drain() : retryLater())
      : drain()).finally(() => { flushing = null; refresh(); });
    return flushing;
  }

  window.addEventListener("online", () => {
    onlineGeneration++;
    const wasWaiting = retryTimer !== null;
    clearTimeout(retryTimer);
    retryTimer = null;
    retryWait = 0;
    if (wasWaiting && recoveringQueue) announce();
    flush();
  });

  /** Checklist edits enter the queue immediately. Other writes can go straight to the server. */
  async function write(op, body, opts) {
    await mePromise;
    if (identityInvalid) throw { code: "session_changed", message: "The signed-in account changed. Reload to continue." };
    syncQueue();
    const ifVersion = baseFor(op, body, opts);
    if (ifVersion !== undefined) body = Object.assign({}, body, { ifVersion });
    // Personal drafts never enter shared-profile localStorage or optimistic overlays. Preserve already queued
    // legacy work, but require an authenticated online reply for every new private-collection write (accident entries too).
    if (isPrivateWrite(body.path)) {
      if (!(await SC.ensureSession({ force: true }))) throw { code: OFFLINE, message: "Private records need a connection to save. Your draft is still here; reconnect and try again." };
      if (queue.some((entry) => entry.path === body.path)) {
        await flush();
        if (queue.some((entry) => entry.path === body.path)) throw { code: OFFLINE, message: "An earlier change to this record is waiting. Reconnect and save it before retrying this draft." };
      }
      try { await send(op, body); }
      catch (error) { refresh(); throw error?.code === OFFLINE ? { code: OFFLINE, message: "The private save wasn't confirmed. Your draft is still here; reconnect and try again." } : error; }
      if (!queue.length) setOffline(false);
      refresh(); return;
    }
    // Resuming the starter fire list can only continue from confirmed writes, never queued ones.
    if (opts?.requireConfirmedFireAdd) {
      if (op !== "set" || !fireCollection.test(parentOf(body.path)) || body.ifVersion !== 0)
        throw new TypeError("Confirmed fire setup is for new checks only.");
      if (queue.length) throw { code: "confirmation_blocked", message: "Wait for this device’s changes to sync, then resume." };
      try {
        const result = await send(op, body);
        if (result?.ok !== true || !Number.isInteger(result.ver)) throw { code: OFFLINE, message: "The diary didn't confirm the save." };
        setOffline(false);
      } finally { refresh(); }
      return;
    }
    // Record checklist taps before sending anything, so a second tap can take effect while the first saves.
    if (!queue.length && !isChecklistEdit(op, body)) {
      try {
        await send(op, body);
        setOffline(false);
        // Discard needs the latest note immediately. Temperature amendments wait for the next snapshot.
        const edit = op === "set" ? body.data : body.patch;
        const note = isPage(body.path) && (edit?.problems || edit?.notes);
        if (note || isEditorSet(op, body.path) || isTaskFormWrite(op, body)) redeliver();
        refresh();
        return;
      } catch (e) {
        if (!(e && e.code === OFFLINE)) { refresh(); throw e; }
        setOffline(true);
      }
    }
    syncQueue();
    const viewed = opts?.reportChecklistSave;
    // A refused write can advance vers before the rendered checklist catches up.
    const canUndo = viewed && !queue.some(w => w.path === body.path) && checklistViewMatches(body.path, viewed);
    // A later change to a document already waiting is based on that earlier one, whatever its version turns out to be.
    const after = !isPage(body.path) && queue.some((w) => w.path === body.path);
    const v = after ? { after: true } : ifVersion !== undefined ? { ifVersion } : {};
    const entry = Object.assign(op === "update" ? { op, path: body.path, patch: body.patch } : op === "set" ? { op, path: body.path, data: body.data } : { op, path: body.path }, v);
    storeWrite(entry);
    const queued = () => settleChecklistReport(entry.id, { status: "queued", memoryOnly: volatile.has(entry.id) });
    const checklistResult = viewed && isChecklistEdit(op, body)
      ? new Promise(resolve => {
        const timer = setTimeout(queued, 6000);
        checklistReports.set(entry.id, outcome => { clearTimeout(timer); resolve(outcome); });
      }) : null;
    announce();
    redeliver();
    const draining = flush();
    if (checklistResult) {
      // Offline, an earlier blocked write, or replay owned by another tab cannot confirm this write.
      void Promise.resolve(draining).then(queued, queued);
      return { checklistResult, canUndo };
    }
  }

  /* ---------- applying local changes to what the page sees ---------- */

  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  // The server's update semantics: nested plain objects merge; everything else (null included) replaces.
  function merge(base, patch) {
    const out = isObj(base) ? Object.assign({}, base) : {};
    for (const [k, v] of Object.entries(patch)) out[k] = isObj(v) && "$op" in v ? applyOp(out[k], v) : isObj(v) && isObj(out[k]) ? merge(out[k], v) : isObj(v) ? merge({}, v) : v;
    return out;
  }
  // The server's list operations (src/paths.ts), so a change waiting offline shows as it will be saved.
  function applyOp(cur, v) {
    if (v.$op === "max") return typeof cur === "number" && cur > v.value ? cur : v.value;
    const list = Array.isArray(cur) ? cur : [];
    if (v.$op === "remove") return list.filter((x) => !(isObj(x) && (v.values || []).includes(x[v.key])));
    const same = (a, b) => (v.key ? isObj(a) && isObj(b) && a[v.key] !== undefined && a[v.key] === b[v.key] : JSON.stringify(a) === JSON.stringify(b));
    const all = [...(v.items || []).filter((x) => !list.some((y) => same(x, y))), ...list];
    if (v.order === "desc" && v.key) all.sort((a, b) => ((isObj(b) ? b[v.key] : 0) > (isObj(a) ? a[v.key] : 0) ? 1 : (isObj(b) ? b[v.key] : 0) < (isObj(a) ? a[v.key] : 0) ? -1 : 0));
    return all.slice(0, v.max || 500);
  }
  const parentOf = (path) => path.slice(0, path.lastIndexOf("/"));
  const idOf = (path) => path.slice(path.lastIndexOf("/") + 1);
  function applyWrite(data,w) {
    if(w.op==="set")return data&&isHandoverCreate(w.op,w)?data:merge(isPage(w.path)?data:{},w.data);
    let patch=w.patch;
    if (/(^|\/)(cleaning|extras|fire)\/[^/]+$/.test(w.path) && patch &&
        (Object.hasOwn(patch,"taskIfLatest")||Object.hasOwn(patch,"taskIfNotNewer"))) {
      const {taskIfLatest,taskIfNotNewer,lastAt,lastBy,lastSet,...entry}=patch;
      const latest=data?.lastAt??null;
      const changed=taskIfNotNewer!==undefined ? latest!==null&&latest>taskIfNotNewer : latest!==taskIfLatest;
      patch=changed?entry:{...entry,...(lastAt===undefined?{}:{lastAt}),...(lastBy===undefined?{}:{lastBy}),...(lastSet===undefined?{}:{lastSet})};
    }
    return merge(data,patch);
  }

  function overlay(spec, res, confirmed = []) {
    if (identityInvalid || (!queue.length && !confirmed.length) || !res || spec.kind === "summary") return res;
    const writes = confirmed.length ? [...confirmed, ...queue] : queue;
    if (spec.kind === "doc") {
      let exists = res.exists, data = res.data;
      for (const w of writes) {
        if (w.path !== spec.path) continue;
        exists = w.op !== "delete";
        data = exists ? applyWrite(data, w) : undefined;
      }
      return Object.assign({}, res, { exists, data });
    }
    let docs = (res.docs || []).slice();
    for (const w of writes) {
      if (parentOf(w.path) !== spec.path) continue;
      const id = idOf(w.path), i = docs.findIndex((d) => d.id === id);
      if (w.op === "delete") { if (i >= 0) docs.splice(i, 1); continue; }
      const data = applyWrite(docs[i]?.data, w);
      const updated = { ...docs[i], id, data, ver: w.ver ?? docs[i]?.ver ?? 0 };
      if (i >= 0) docs[i] = updated; else docs.push(updated);
    }
    return Object.assign({}, res, { docs: ordered(spec, docs) });
  }

  // A list in the server's order (queryStatement in src/docs.ts): by the field as SQLite's json_extract sorts it
  // (missing and null first, then numbers with true/false as 1/0, then text, then lists and objects as JSON text),
  // the id breaking ties, both in the query's direction; then cut to its limit.
  function sortKey(v) {
    if (v === undefined || v === null) return [0, 0];
    if (typeof v === "boolean") return [1, v ? 1 : 0];
    if (typeof v === "number") return [1, v];
    if (typeof v === "string") return [2, v];
    return [2, JSON.stringify(v)];
  }
  function ordered(spec, docs) {
    if (spec.orderBy) {
      const f = spec.orderBy, dir = spec.dir === "desc" ? -1 : 1;
      const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
      docs = docs.map((d) => [sortKey(d.data ? d.data[f] : undefined), d]);
      docs.sort(([ka, a], [kb, b]) => dir * (cmp(ka[0], kb[0]) || cmp(ka[1], kb[1]) || cmp(a.id, b.id)));
      docs = docs.map(([, d]) => d);
    }
    return spec.limit ? docs.slice(0, spec.limit) : docs;
  }

  // Only what changed since this device's copy (the server sends {id, ver, data} or {id, ver, deleted}), merged in.
  function applyDelta(spec, raw, changes) {
    const byId = new Map(((raw && raw.docs) || []).map((d) => [d.id, d]));
    for (const c of changes) {
      if (c.deleted) byId.delete(c.id);
      else byId.set(c.id, { id: c.id, data: c.data, ver: c.ver });
    }
    return ordered(spec, [...byId.values()]);
  }

  /* ---------- live updates: one batched poll for every subscription ---------- */

  // Every so often a list is fetched whole anyway, so a copy kept up to date by changes alone never drifts for long
  // (say a record whose date was moved out of the latest 400 lets an older one back in).
  const FULL_EVERY_MS = 10 * 60 * 1000;
  const VISIBLE_MS = 5000;
  const HIDDEN_MS = 30000;
  const subs = new Map();
  let nextKey = 1, seq = null, timer = null, inflight = false, again = false, pushedDocs = null;
  let wakeChangeCheck = null;

  // A poll may have started before a save or queue replay finished. Keep the acknowledged edit on top of
  // each active snapshot until that snapshot actually contains the saved version or a later one.
  function retainConfirmedWrite(op, body, ver) {
    if (!isPage(body.path) && !isEditorSet(op, body.path) && !isTaskFormWrite(op, body)) return;
    const parent = parentOf(body.path);
    const write = { ...body, op, ver };
    for (const s of subs.values()) {
      if ((s.spec.kind === "doc" && s.spec.path === body.path) || (s.spec.kind === "col" && s.spec.path === parent)) s.confirmed.push(write);
    }
  }

  function snapshotVersion(s, path) {
    if (s.spec.kind === "doc") return s.raw.docVer ?? s.raw.ver ?? 0;
    return s.raw.docs.find((d) => d.id === idOf(path))?.ver ?? s.raw.ver ?? 0;
  }

  function checklistViewMatches(path, { version, part, items }) {
    return [...subs.values()].some(({ spec, raw }) => {
      if (!raw || !((spec.kind === "doc" && spec.path === path) ||
                    (spec.kind === "col" && spec.path === parentOf(path)))) return false;
      const row = spec.kind === "doc"
        ? (raw.exists ? { ver: raw.docVer ?? raw.ver, data: raw.data } : null)
        : raw.docs?.find(d => d.id === idOf(path));
      if ((row?.ver ?? 0) !== version) return false;
      const serverItems = (part ? row?.data?.[part] : row?.data)?.items;
      return Object.entries(items).every(([id, value]) => !!serverItems?.[id] === value);
    });
  }

  function subscribe(spec, deliver, onError) {
    const key = String(nextKey++);
    // A list that replaces another of the same documents in the same order (say the latest 90 days becoming the
    // latest 400) starts from that one's copy until its own arrives, so nothing on the page goes blank meanwhile.
    let raw, confirmed = [];
    if (spec.kind !== "doc") for (const o of subs.values()) {
      if (o.raw && o.raw.docs && o.spec.kind !== "doc" && o.spec.path === spec.path && o.spec.orderBy === spec.orderBy && o.spec.dir === spec.dir) {
        raw = { ...o.raw, docs: ordered(spec, o.raw.docs) };
        confirmed = o.confirmed.slice();
        break;
      }
    }
    subs.set(key, { spec, deliver, onError, ver: undefined, last: undefined, raw, confirmed });
    // An in-flight poll has already captured its queries. Remember to fetch this one as soon as it finishes.
    refresh();
    return () => { subs.delete(key); if (!subs.size) clearTimeout(timer); };
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(pollNow, ms);
  }

  function refresh() {
    if (inflight) { again = true; wakeChangeCheck?.(); }
    else schedule(0);
  }

  function deliver(s) {
    if (s.raw === undefined) return;
    s.confirmed = s.confirmed.filter((write) => write.ver > snapshotVersion(s, write.path)).sort((a, b) => a.ver - b.ver);
    const res = overlay(s.spec, s.raw, s.confirmed);
    const text = JSON.stringify(res);
    if (text === s.last) return; // same as last time: don't re-render
    s.last = text;
    try { s.deliver(res); } catch (e) { console.error(e); }
  }

  /** Re-sends every subscription's last result with the queued changes applied. */
  function redeliver() {
    for (const s of subs.values()) deliver(s);
  }

  async function pollNow() {
    if (identityInvalid) return;
    if (inflight) { again = true; return; }
    if (!subs.size) return;
    inflight = true;
    const entries = [...subs];
    try {
      // When every subscription is up to date, first ask the tiny "has anything changed?" (GET /api/changes, one
      // number) rather than sending every query (a few KB, every few seconds, on every open device).
      if (seq != null && pushedDocs === null && !queue.length && entries.every(([, s]) => s.ver !== undefined)) {
        let c;
        // A new subscriber or a confirmed push can require a document read while the
        // small counter request is still waiting for the network.
        const changed = new Promise(resolve => { wakeChangeCheck = () => resolve(null); });
        try { c = await Promise.race([SC.readChanges(), changed]); }
        catch { throw { code: OFFLINE }; }
        finally { wakeChangeCheck = null; }
        if ((!c || c.docs === seq) && pushedDocs === null) {
          if (c) setOffline(false);
          return;
        }
      }
      const now = Date.now();
      const pushedAtStart = pushedDocs;
      const r = await api("poll", { since: seq, queries: entries.map(([key, s]) => Object.assign({ key, ver: s.ver }, s.spec,
        s.spec.kind !== "doc" && s.raw && s.raw.docs && now - (s.fullAt || 0) < FULL_EVERY_MS ? { delta: true } : null)) });
      seq = r.seq;
      if (pushedDocs === pushedAtStart || pushedDocs === seq) pushedDocs = null;
      if (!queue.length) setOffline(false);
      for (const [key, res] of Object.entries(r.results || {})) {
        const s = subs.get(key);
        if (!s) continue;
        s.ver = res.ver;
        if (res.delta) s.raw = { ver: res.ver, docs: applyDelta(s.spec, s.raw, res.delta) };
        else { s.raw = res; if (s.spec.kind !== "doc") s.fullAt = now; }
        if (s.spec.kind === "doc") seen(s.spec.path, res.docVer != null ? res.docVer : res.ver);
        else for (const d of res.delta || res.docs || []) seen(s.spec.path + "/" + d.id, d.ver);
        deliver(s);
      }
      if (queue.length) flush();
    } catch (e) {
      if (!identityInvalid && e && e.code === OFFLINE) setOffline(true);
      if (e && e.code === "invalid_argument") for (const [, s] of entries) if (s.onError) try { s.onError(e); } catch (_) {}
    } finally {
      inflight = false;
      if (!identityInvalid && subs.size) schedule(again ? 0 : idleMs());
      again = false;
    }
  }

  document.addEventListener("visibilitychange", () => { if (!document.hidden && subs.size && !inflight) schedule(0); });

  // Live updates (SC.live, public/shared/core.js): while the server's live line is open it says the moment the
  // diary changes, so an idle page doesn't ask every 5 seconds; it only checks once a minute in case a message was
  // missed. When the line drops, polling goes back to every 5 seconds.
  const LIVE_MS = 60000;
  let line;
  mePromise.then(() => {
    if (identityInvalid) return;
    line = SC.live(m => {
      if (m.open === true) { if (subs.size) refresh(); }
      else if (m.open === false) { if (subs.size && !inflight) schedule(document.hidden ? HIDDEN_MS : VISIBLE_MS); }
      else if (typeof m.docs === "number" && m.docs !== seq && subs.size) {
        // A real revision can fetch the changed subscriptions during a cooldown on /api/changes.
        pushedDocs = m.docs;
        if (wakeChangeCheck) wakeChangeCheck(); else refresh();
      }
    });
  });
  const idleMs = () => (offline ? 4000 : line && line.open() && !queue.length ? LIVE_MS : document.hidden ? HIDDEN_MS : VISIBLE_MS);

  /* ---------- db ---------- */

  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const docSnap = (id, exists, data, ver) => ({ id, exists, ver: ver || 0, data: () => (exists ? copy(data) : undefined) });
  // A concurrent write can advance the reference while this query is in flight.
  // dataVersion belongs to the returned data, including any confirmed write overlaid on it.
  const querySnap = (docs, base) => ({ docs: docs.map((d) => ({
    id: d.id, ver: (base && vers.get(base + "/" + d.id)) || d.ver || 0,
    dataVersion: d.ver || 0, data: () => copy(d.data),
  })) });

  function segments(path) {
    if (typeof path !== "string") throw new TypeError("Path must be a string");
    const parts = path.split("/");
    if (parts.some((p) => !p)) throw new TypeError(`Invalid path: ${path}`);
    return parts;
  }

  const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
  function randomId() {
    const b = crypto.getRandomValues(new Uint8Array(20));
    return Array.from(b, (x) => ALNUM[x % 36]).join("");
  }

  function docRef(path) {
    const parts = segments(path);
    if (parts.length % 2 !== 0) throw new TypeError(`Not a document path: ${path}`);
    const id = parts[parts.length - 1];
    const spec = { kind: "doc", path };
    return {
      id,
      path,
      async get() {
        let r;
        try { r = await api("get", { path }); seen(path, r && r.ver); }
        catch (e) { if (e && e.code === OFFLINE && queue.some((w) => w.path === path)) r = { exists: false }; else throw e; }
        r = overlay(spec, r);
        return docSnap(id, r.exists, r.data, vers.get(path));
      },
      // opts.ifVersion: the version the change is based on (from snap.ver or version()), to refuse it with
      // `conflict` if the document has changed since; null: no check. Left out: what this device last saw.
      set: (data, opts) => write("set", { path, data }, opts),
      update: (patch, opts) => write("update", { path, patch }, opts),
      delete: (opts) => write("delete", { path }, opts),
      /** The latest version of this document this device has seen (0 if none). */
      version: () => vers.get(path) || 0,
      onSnapshot(next, error) {
        return subscribe(spec, (r) => next(docSnap(id, r.exists, r.data, vers.get(path))), error);
      },
    };
  }

  function query(path, opts) {
    const spec = () => ({ kind: "col", path, orderBy: opts.orderBy, dir: opts.dir, limit: opts.limit });
    return {
      orderBy: (field, dir) => query(path, Object.assign({}, opts, { orderBy: field, dir: dir === "desc" ? "desc" : "asc" })),
      limit: (n) => query(path, Object.assign({}, opts, { limit: n })),
      async get() {
        const raw = await api("query", spec());
        for (const d of raw.docs || []) seen(path + "/" + d.id, d.ver);
        const r = overlay(spec(), raw);
        return querySnap(r.docs, path);
      },
      onSnapshot(next, error) {
        return subscribe(spec(), (r) => next(querySnap(r.docs, path)), error);
      },
    };
  }

  function collectionRef(path) {
    const parts = segments(path);
    if (parts.length % 2 !== 1) throw new TypeError(`Not a collection path: ${path}`);
    return Object.assign(query(path, {}), {
      id: parts[parts.length - 1],
      path,
      doc: (id) => docRef(path + "/" + (id || randomId())),
      async inspectionPeriod(from, to, signal) {
        // Reports certify saved records. Wait for this device's pending writes instead of mixing versions.
        const pending = () => queue.some(write => parentOf(write.path) === path);
        const ensureSaved = () => {
          if (pending()) throw {code:"inspection_pending",message:"This device has unsaved records. Wait for them to sync, then retry the report."};
        };
        const docs = [];
        let after = null, bytes = 0;
        do {
          ensureSaved();
          if (signal?.aborted) throw new DOMException("Report read cancelled.", "AbortError");
          const page = await api("query", {path, inspectionPeriod:{from,to,after}}, signal);
          if (!Array.isArray(page?.docs) || !Number.isSafeInteger(page.bytes) || page.bytes < 0 ||
              (page.next !== null && (!page.docs.length || typeof page.next?.id !== "string" ||
               !Number.isSafeInteger(page.next.version) || typeof page.next.day !== "string" || page.next.id === after?.id))) {
            throw new Error("The inspection record page was incomplete.");
          }
          bytes += page.bytes;
          docs.push(...page.docs);
          after = page.next;
          if (bytes > 4 * 1024 * 1024 || docs.length > 5000 || (after && docs.length >= 5000)) {
            throw {code:"inspection_large",message:"This period contains too many records to display in one report. Choose a shorter period to include every record."};
          }
        } while (after);
        ensureSaved();
        return querySnap(docs, path);
      },
      async confirmedFireNames() {
        if (!fireCollection.test(path)) throw new TypeError("Choose a fire safety list.");
        // Do not merge pending local drafts into a resume preflight, or treat a capped list as complete.
        const limit = 200, snapshot = await api("query", { path, limit });
        if (!Array.isArray(snapshot?.docs) || snapshot.docs.length >= limit ||
            snapshot.docs.some(d => typeof d?.data?.name !== "string"))
          throw { code: "confirmation_blocked", message: "Couldn't check the full fire safety list. Review the recorded checks before continuing." };
        return snapshot.docs.map(d => d.data.name);
      },
      async add(data) {
        const ref = docRef(path + "/" + randomId());
        await ref.set(data);
        return ref;
      },
    });
  }

  // Every site at a glance (src/summary.ts): settings, the days from..to, the first day, extra checks and cleaning
  // (without logs), and maintenance jobs open or done in the last 14 days. Live like a query.
  const summaryRef = (from, to) => ({
    onSnapshot(next, error) { return subscribe({ kind: "summary", from, to }, (r) => next(copy(r.summary)), error); },
  });
  const db = { doc: docRef, collection: collectionRef, summary: summaryRef };

  /* ---------- user ---------- */

  const user = {
    async me() {
      const { user: u, quickSwitch, capabilities, links } = await mePromise;
      return { id: u.recordId, userId: u.id, name: u.name, avatarUrl: "", role: u.role, quickPin: !!u.quickPin, quickSwitch: !!quickSwitch, notifSeen: u.notifSeen || 0, staffOrders: !!capabilities?.staffOrders, links };
    },
    async can(perm) { return perm === "data.write"; }, // every role records entries; section limits are separate
    async profiles(ids) {
      try { return await api("profiles", { ids }); }
      catch (e) { if (e && e.code === OFFLINE) return null; throw e; } // null: keep the names already shown
    },
    // Notifications seen up to `at` (ms), for this person on every device. Returns the stored time, or null offline.
    async seenNotifications(at) {
      try { return (await call("/api/auth/notifications/seen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ at }) })).seen; }
      catch (e) { if (e && e.code === OFFLINE) return null; throw e; }
    },
    // Everyone with an active account: [{id: "web:<name>", name, role}]. null when offline.
    async team() {
      try { return (await call("/api/auth/team")).team; }
      catch (e) { if (e && e.code === OFFLINE) return null; throw e; }
    },
  };

  /* ---------- assets (allergen PDFs) ---------- */

  const assets = {
    async upload(file, opts) {
      const type = (opts && opts.type) || file.type || "application/octet-stream";
      return call("/api/assets", { method: "POST", headers: { "content-type": type }, body: file });
    },
    async delete(id) {
      return call("/api/assets/" + encodeURIComponent(id), { method: "DELETE" });
    },
  };

  /* ---------- rota (src/rota.ts): who's on shift today ---------- */

  const rota = {
    // Today's published shifts at a site: {site, day, published, shifts:[{name, me, open, start, end, job}], rotaUrl}.
    // null when offline, so the page keeps what it showed.
    async today(site) {
      try { return await call("/api/rota/today?handover=1&site=" + encodeURIComponent(site)); }
      catch (e) { if (e && e.code === OFFLINE) return null; throw e; }
    },
    // Where the rota lives, for links: {rota, diary}.
    async links() {
      try { return await call("/api/rota/links"); }
      catch (e) { return null; }
    },
  };

  const services = { db, user, assets, rota };
  window.claude = { use: async (n) => services[n] ?? null };
})();
