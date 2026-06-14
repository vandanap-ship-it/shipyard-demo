/* WL Sync Bridge - shared backend layer for the prototype's localStorage data.
 *
 * v2 (round 17): hardened load + save reliability.
 *
 * Load:
 *   - Cache-first hydrate. On boot, the prototype reads from the LAST GOOD
 *     localStorage cache immediately (zero-blocking) - no synchronous XHR,
 *     no blank-page wait on Neon cold start. Then we fetch fresh data
 *     asynchronously and call render() if the result differs.
 *   - First-time visitors with no cache get a tiny loading overlay until
 *     the async hydrate returns.
 *
 * Save:
 *   - Each PUT retries with exponential backoff (1s, 3s, 9s). After three
 *     failures the payload is parked in a persistent retry queue
 *     (localStorage `wl_retry_queue`).
 *   - On boot the queue is drained before any user writes.
 *   - beforeunload warning fires if there are unsaved / unsynced writes.
 *   - Click the sync indicator while in error state to force a retry.
 *
 * Conflict resolution:
 *   - Per-item last-write-wins via _updatedAt timestamps. When bootstrap
 *     data arrives, each item is merged individually: the version with the
 *     higher _updatedAt wins. Items only on the server (created by another
 *     user) are added; items only in local (optimistic writes in flight)
 *     are kept. Tombstones (deletedIds) prevent deleted items from being
 *     resurrected by the next bootstrap.
 *   - `wl_users` is read-only on the server (derived from the User table).
 *   - `wl_session` is local-only; the auth bridge in workspace.html sets it
 *     from /api/auth/me.
 */
(function () {
  'use strict';

  // ── Error reporting ────────────────────────────────────────────────
  // Capture window.onerror + unhandledrejection so client-side bugs reach
  // the admin team via the /api/log-error endpoint instead of dying silent.
  // Rate-limited to avoid spamming the server with the same error in a loop.
  var _reportedThisSession = new Set();
  function reportClientError(kind, message, stack, meta) {
    try {
      var key = kind + ':' + (message || '').slice(0, 200);
      if (_reportedThisSession.has(key)) return;
      _reportedThisSession.add(key);
      var ses = null;
      try { ses = JSON.parse(localStorage.getItem('wl_session') || 'null'); } catch (e) {}
      fetch('/api/log-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: kind,
          message: message,
          stack: stack,
          url: location.href,
          userAgent: navigator.userAgent,
          userId: ses && ses.userId,
          meta: meta,
        }),
        credentials: 'same-origin',
      }).catch(function () { /* best-effort, can't report errors about error reporting */ });
    } catch (e) { /* swallow */ }
  }
  window.addEventListener('error', function (ev) {
    reportClientError('window.onerror', ev.message, ev.error && ev.error.stack, {
      filename: ev.filename, lineno: ev.lineno, colno: ev.colno,
    });
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev.reason;
    var msg = reason && reason.message ? reason.message : String(reason);
    reportClientError('unhandledrejection', msg, reason && reason.stack);
  });
  // Expose for the prototype's try/catches to use deliberately.
  window._wlReportError = reportClientError;

  // ── 412 LWW-merge diagnostic logger ─────────────────────────────────
  // Emits a structured event each time the bridge resolves a 412 conflict
  // (server ETag changed since this client last read). At ~50 active users,
  // 412s on hot keys (tasks, mt_items) will start appearing daily, and when
  // a team member reports "I saved a subtask and now it's gone", we need
  // evidence of which item ID lost the LWW comparison.
  //
  // What gets logged:
  //   key                 - which syncable key (tasks, mt_items, ...)
  //   counts              - server / client / merged / tombstoned
  //   tombstonedFromServerCount  - server items dropped because client had
  //                                already deleted them locally
  //   clientOnlyIds       - items the client added that the server didn't
  //                         have (these survive the merge unchanged)
  //   serverOnlyIds       - items the server has that the client didn't
  //                         (concurrent edits from OTHER users this client
  //                         is now seeing for the first time)
  //   conflicts[]         - id-collision rows. For each: which side won,
  //                         _updatedAt on each side, time gap in ms. This
  //                         is the smoking gun if any single user's edit
  //                         is reported lost - find the id, find the entry
  //                         where their _updatedAt was the LOSER.
  //
  // Rate-limit: at most one log per (key, second). Without it, a
  // rapid-edit user could spam the endpoint.
  // Sent to /api/log-error, the same sink as window.onerror events, so the
  // admin "error_log" PrototypeData key collects them centrally.
  var _last412LogAt = {};   // key -> last log epoch ms
  function _log412Merge(key, serverData, clientData, merged, tombstones) {
    try {
      var now = Date.now();
      if (_last412LogAt[key] && now - _last412LogAt[key] < 1000) return;
      _last412LogAt[key] = now;

      var sArr = Array.isArray(serverData) ? serverData : [];
      var cArr = Array.isArray(clientData) ? clientData : [];
      var mArr = Array.isArray(merged) ? merged : [];

      // ID sets
      var sIds = new Set();
      var cIds = new Set();
      for (var i = 0; i < sArr.length; i++) {
        if (sArr[i] && sArr[i].id) sIds.add(sArr[i].id);
      }
      for (var j = 0; j < cArr.length; j++) {
        if (cArr[j] && cArr[j].id) cIds.add(cArr[j].id);
      }
      var tombstonedFromServer = [];
      sIds.forEach(function (id) {
        if (tombstones && tombstones.has && tombstones.has(id)) tombstonedFromServer.push(id);
      });
      var clientOnlyIds = [];
      cIds.forEach(function (id) { if (!sIds.has(id)) clientOnlyIds.push(id); });
      var serverOnlyIds = [];
      sIds.forEach(function (id) {
        if (!cIds.has(id) && !(tombstones && tombstones.has && tombstones.has(id))) {
          serverOnlyIds.push(id);
        }
      });

      // Build a fast id -> item lookup so we don't O(n²)
      var sById = {};
      for (var si = 0; si < sArr.length; si++) {
        if (sArr[si] && sArr[si].id) sById[sArr[si].id] = sArr[si];
      }
      var cById = {};
      for (var ci = 0; ci < cArr.length; ci++) {
        if (cArr[ci] && cArr[ci].id) cById[cArr[ci].id] = cArr[ci];
      }

      // Conflicts: ids on BOTH sides. Record who won LWW + the time gap.
      var conflicts = [];
      cIds.forEach(function (id) {
        if (!sIds.has(id)) return;
        var s = sById[id], c = cById[id];
        var sTs = (s && s._updatedAt) || 0;
        var cTs = (c && c._updatedAt) || 0;
        // Match the merge's tiebreak: client wins on equal.
        var winner = cTs >= sTs ? 'client' : 'server';
        conflicts.push({
          id: id,
          winner: winner,
          serverUpdatedAt: sTs,
          clientUpdatedAt: cTs,
          gapMs: Math.abs(cTs - sTs),
        });
      });
      // Cap to keep the payload tidy.
      var CAP = 25;

      var ses = null;
      try { ses = JSON.parse(localStorage.getItem('wl_session') || 'null'); } catch (e) {}

      var payload = {
        kind: 'bridge-412-merge',
        message: '412 merge ' + key + ' s=' + sArr.length + ' c=' + cArr.length + ' m=' + mArr.length + ' conflicts=' + conflicts.length,
        stack: null,
        url: location.href,
        userAgent: navigator.userAgent,
        userId: ses && ses.userId,
        meta: {
          key: key,
          serverCount: sArr.length,
          clientCount: cArr.length,
          mergedCount: mArr.length,
          tombstonedFromServerCount: tombstonedFromServer.length,
          clientOnlyCount: clientOnlyIds.length,
          serverOnlyCount: serverOnlyIds.length,
          conflictCount: conflicts.length,
          tombstonedFromServer: tombstonedFromServer.slice(0, CAP),
          clientOnlyIds: clientOnlyIds.slice(0, CAP),
          serverOnlyIds: serverOnlyIds.slice(0, CAP),
          conflicts: conflicts.slice(0, CAP),
          timestamp: new Date(now).toISOString(),
        },
      };
      fetch('/api/log-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'same-origin',
      }).catch(function () { /* best-effort */ });
    } catch (e) { /* swallow - logging must never break the merge */ }
  }

  // ── Per-attempt PUT failure diagnostic logger ──────────────────────
  // Unlike reportClientError, this BYPASSES the per-session dedup so we
  // capture every failed PUT attempt (timeout, 5xx, 4xx, network). The
  // server-side rate-limit (per userId+key+status, 1/min) prevents log
  // spam. Why this exists: "save failed" banners are being reported by
  // multiple users with the existing logger producing zero entries in
  // error_log - the session-dedup was hiding 99% of the signal. This
  // path is opt-in via `noDedupe:true` + `noEmail:true` flags so the
  // existing window.onerror flow stays unchanged.
  var _lastPutFailureLogAt = {};   // dedup-key -> last log epoch ms
  function _logPutFailure(meta) {
    try {
      // Client-side rate-limit too, as defence-in-depth. Same (key+status)
      // bucket for 1s, so a flapping endpoint doesn't fire 50 fetches.
      var bucket = (meta && meta.key || '?') + '|' + (meta && meta.status || meta && meta.errorKind || '?');
      var now = Date.now();
      if (_lastPutFailureLogAt[bucket] && now - _lastPutFailureLogAt[bucket] < 1000) return;
      _lastPutFailureLogAt[bucket] = now;

      var ses = null;
      try { ses = JSON.parse(localStorage.getItem('wl_session') || 'null'); } catch (e) {}

      fetch('/api/log-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'put-attempt-failure',
          message: 'PUT ' + (meta.key || '?') + ' attempt ' + (meta.attempt || '?') +
                   (meta.status ? ' status=' + meta.status : '') +
                   (meta.errorKind ? ' err=' + meta.errorKind : '') +
                   ' duration=' + (meta.durationMs || 0) + 'ms' +
                   (meta.willRetry ? ' will-retry' : ' final'),
          stack: null,
          url: location.href,
          userAgent: navigator.userAgent,
          userId: ses && ses.userId,
          meta: meta,
          noEmail: true,    // don't email per-attempt diagnostics - would flood
          noDedupe: true,   // record every entry even when message-shape repeats
        }),
        credentials: 'same-origin',
      }).catch(function () { /* best-effort */ });
    } catch (e) { /* swallow - logging must never break the write path */ }
  }

  // ── Constants ──────────────────────────────────────────────────────
  var STORAGE_PREFIX = 'wl_';
  var RETRY_QUEUE_KEY = 'wl_retry_queue';
  var SYNCABLE_KEYS = [
    'users',           // read-only on server
    'projects',
    'tasks',
    'comments',
    'tp_products',
    'tp_versions',
    'tp_milestones',
    'mt_items',
  ];
  // Bridge poll interval. We bumped this from 5s to 5min to stay well
  // inside Neon's free-tier data-transfer cap. Practical effect: edits from
  // other tabs / users show up after up to ~5 minutes instead of seconds.
  // The post-write re-hydrate (see `hydrateAsync()` calls scattered through
  // workspace.html on writes) still fires immediately, so a user's *own*
  // edits reflect across their own tabs without waiting for the next poll.
  var POLL_INTERVAL_MS = 5 * 60 * 1000;
  // K9: cut debounce from 400ms -> 150ms. The 250ms saved is a 2.7x reduction
  // in the "user typed + immediately closed tab" loss window. Combined with
  // the keepalive flush in beforeunload (see below), the practical loss window
  // is effectively zero for any write the user has committed via Enter/Save.
  // 150ms is still enough to batch the cluster of localStorage.setItem calls
  // that a single user action (e.g. drag-drop) fires in rapid succession.
  var WRITE_DEBOUNCE_MS = 150;
  var BOOTSTRAP_URL = '/api/wl-data/bootstrap';
  // Bumped from 15s -> 30s on 2026-06-05. Neon free-tier compute auto-pauses
  // after ~5 min idle; the first write after a pause has to wait for the DB
  // to wake (commonly 5-10s, occasionally pushes 12-13s). With a 15s budget
  // we were squeaking past most cold-starts but failing on the slow ones,
  // which surfaced the "save failed" banner. Doubling the budget catches
  // the slow-wake outliers before the bridge declares failure - which means:
  //   - Fewer retries (each retry is itself a full request -> less compute,
  //     less data transfer on Neon's side).
  //   - Fewer banner flashes, even though the user's actual save behaviour
  //     and Neon usage are unchanged.
  // Net effect on the free plan: marginally LESS usage (one round-trip per
  // write instead of two when a cold-start straddles the timeout).
  var PUT_TIMEOUT_MS = 30 * 1000;
  var RETRY_DELAYS_MS = [1000, 3000, 9000]; // attempts: 1s, 3s, 9s
  // Retry queue entries older than this are dropped silently on boot.
  // Real-world reason: during the May 13-19 Neon data-transfer-cap outage,
  // every failed write parked a stale snapshot in the queue. When Neon came
  // back, the queue drained and clobbered fresh server state, breaking the
  // import scripts. 30 min is generous for a real network blip but short
  // enough that multi-hour / multi-day outages drop cleanly.
  var RETRY_QUEUE_MAX_AGE_MS = 30 * 60 * 1000;

  // ── State ──────────────────────────────────────────────────────────
  // Pre-wrapped reference so retry+poll write into localStorage without
  // recursing into the wrapper.
  var origSetItem = Storage.prototype.setItem;

  var pendingTimers = {};   // key -> setTimeout handle (debounce window)
  var inFlightKeys = {};    // key -> count of PUTs currently in flight
  var inflight = 0;         // global counter
  var lastSyncFailure = false;
  // K11: delete tombstones — IDs the user removed locally. The 412 merge
  // path previously kept server items that weren't in the client array,
  // which meant any concurrent write (poll-refresh, another tab) would
  // RESURRECT items the user just deleted. Tombstones let the merge
  // distinguish "client never had this" from "client deleted this", and
  // filter server items accordingly. Cleared on successful PUT.
  var deletedIds = {};      // key -> Set of deleted item ids
  // Snapshot of the last-known set of ids per key, so we can detect deletes
  // by diffing the new value against what was there before.
  var lastKnownIds = {};    // key -> Set of ids
  var lastEtag = null;      // for conditional bootstrap polling
  // Per-key ETag for optimistic-concurrency PUTs. Persisted in localStorage
  // so they survive page reloads. Without this, a 304 bootstrap (nothing
  // changed) leaves keyEtags empty and every PUT gets rejected with 428.
  var KEY_ETAGS_STORAGE = STORAGE_PREFIX + '_keyEtags';
  var keyEtags = {};
  try {
    var _savedEtags = localStorage.getItem(KEY_ETAGS_STORAGE);
    if (_savedEtags) keyEtags = JSON.parse(_savedEtags);
  } catch (e) { /* start empty */ }
  function _persistKeyEtags() {
    try { origSetItem.call(localStorage, KEY_ETAGS_STORAGE, JSON.stringify(keyEtags)); }
    catch (e) { /* best-effort */ }
  }
                            // Each entry is the most recent server version we
                            // got back via GET or successful PUT for that key.
                            // Sent as If-Match on the next write.
  var pendingPollAfterIdle = false;
  var lastUserActivityMs = 0;
  // Grace period after a successful PUT: prevents applyBootstrap from
  // overwriting a key the user just saved, even after inFlightKeys clears.
  // Addresses the "subtask done reverts" bug where a slow PUT (Neon cold
  // start > 5s) causes the post-PUT hydrateAsync to fire outside the
  // userIsInteracting window, returning stale server data that stomps done=true.
  var recentlyWritten = {};  // key -> expiry timestamp (ms)

  // ── Util ───────────────────────────────────────────────────────────
  function safeJsonParse(s, fallback) {
    if (!s) return fallback;
    try { return JSON.parse(s); } catch (e) { return fallback; }
  }

  function loadRetryQueue() {
    return safeJsonParse(localStorage.getItem(RETRY_QUEUE_KEY), {});
  }
  function saveRetryQueue(q) {
    if (!q || Object.keys(q).length === 0) {
      localStorage.removeItem(RETRY_QUEUE_KEY);
    } else {
      origSetItem.call(localStorage, RETRY_QUEUE_KEY, JSON.stringify(q));
    }
  }
  function queuePending() {
    return Object.keys(loadRetryQueue()).length + Object.keys(pendingTimers).length + inflight;
  }

  // Parse a JSON string safely (PUT body uses JSON.parse on the value
  // pulled from localStorage). Falls back to empty array.
  function safeParseArray(s) {
    var v = safeJsonParse(s, []);
    return Array.isArray(v) ? v : [];
  }

  // ── LWW helpers ─────────────────────────────────────────────────────
  // Per-item last-write-wins via _updatedAt timestamps.
  //
  // stampChangedItems: called in the setItem interceptor. Diffs old vs new
  // array by item id, stamps only changed/new items with _updatedAt=Date.now().
  // Unchanged items keep whatever _updatedAt they already had (including none),
  // so a re-render that writes back an untouched item doesn't falsely advance
  // its timestamp and "win" over a concurrent edit from another user.
  //
  // mergeArrayLww: replaces applyBootstrap's whole-array overwrite. Walks
  // server items in order, resolves each by _updatedAt, appends local-only
  // items at the end. Tombstones prevent deleted items from being resurrected.

  function _itemStrippedTs(item) {
    // Stable-ish JSON of an item without _updatedAt, for change detection.
    // Key order from JSON.parse is insertion order which is consistent for
    // items that went through the same code path. Good enough for this use.
    try {
      var out = '';
      var keys = Object.keys(item);
      for (var i = 0; i < keys.length; i++) {
        if (keys[i] !== '_updatedAt') out += JSON.stringify(keys[i]) + ':' + JSON.stringify(item[keys[i]]) + ',';
      }
      return out;
    } catch (e) { return ''; }
  }

  function stampChangedItems(oldStr, newStr) {
    // Returns newStr with _updatedAt stamped on any item that is new or whose
    // content changed relative to oldStr. Leaves unchanged items alone.
    // On any parse error, returns newStr unchanged so the write still goes through.
    //
    // CRITICAL: for unchanged items, preserve _updatedAt from the OLD item when
    // the new item doesn't carry one. Without this, a blur handler (stSave) that
    // fires synchronously during renderSubtasks' innerHTML replacement strips the
    // stamp that stToggle just applied - because sd() writes the in-memory tasks
    // array (no _updatedAt in the JS objects) and stampChangedItems sees no
    // content diff and returns the new un-stamped JSON. The next LWW merge then
    // finds lTs=0 < sTs=T_old (a prior server stamp), picks the server version
    // (done=false), and the subtask appears to revert.
    try {
      var newArr = safeParseArray(newStr);
      if (!newArr.length) return newStr;
      var oldArr = safeParseArray(oldStr);

      // Build maps: id -> stripped-string and id -> existing _updatedAt
      var oldMap = {};
      var oldUaMap = {};
      for (var i = 0; i < oldArr.length; i++) {
        var old = oldArr[i];
        if (old && old.id) {
          oldMap[old.id] = _itemStrippedTs(old);
          if (old._updatedAt) oldUaMap[old.id] = old._updatedAt;
        }
      }

      var now = Date.now();
      var anyStamped = false;
      var result = new Array(newArr.length);
      for (var j = 0; j < newArr.length; j++) {
        var item = newArr[j];
        if (!item || typeof item !== 'object' || !item.id) {
          result[j] = item;
          continue;
        }
        if (!(item.id in oldMap) || oldMap[item.id] !== _itemStrippedTs(item)) {
          // New or changed - stamp. Copy to avoid mutating the parsed object.
          var stamped = {};
          var ks = Object.keys(item);
          for (var ki = 0; ki < ks.length; ki++) stamped[ks[ki]] = item[ks[ki]];
          stamped._updatedAt = now;
          result[j] = stamped;
          anyStamped = true;
        } else if (!item._updatedAt && oldUaMap[item.id]) {
          // Item unchanged but new version lacks _updatedAt. Restore the stamp
          // from the old version so a redundant sd() call (e.g. a blur handler
          // firing on a DOM-removed input) doesn't erase a just-applied stamp.
          var kept = {};
          var kks = Object.keys(item);
          for (var kki = 0; kki < kks.length; kki++) kept[kks[kki]] = item[kks[kki]];
          kept._updatedAt = oldUaMap[item.id];
          result[j] = kept;
          anyStamped = true;
        } else {
          result[j] = item; // unchanged - preserve existing _updatedAt (or none)
        }
      }
      return anyStamped ? JSON.stringify(result) : newStr;
    } catch (e) { return newStr; }
  }

  function mergeArrayLww(key, localStr, serverItems) {
    // Per-item LWW merge between local localStorage state and fresh server data.
    // Returns a JSON string for the merged array.
    //
    // Rules (in order of priority):
    //   1. Tombstoned ids are excluded regardless of which side has them.
    //   2. For ids in both: higher _updatedAt wins; ties go to local.
    //   3. Server-only ids: added (another user created them).
    //   4. Local-only ids: kept (optimistic write not yet confirmed by server).
    try {
      var localArr = safeParseArray(localStr);
      var serverArr = Array.isArray(serverItems) ? serverItems : [];
      var tombstones = deletedIds[key] || new Set();

      // Index both sides by id
      var localById = {};
      for (var i = 0; i < localArr.length; i++) {
        var l = localArr[i];
        if (l && l.id) localById[l.id] = l;
      }

      var merged = [];
      var seen = {};

      // Pass 1: walk server items in their order
      for (var si = 0; si < serverArr.length; si++) {
        var sItem = serverArr[si];
        if (!sItem || !sItem.id) continue;
        if (tombstones.has(sItem.id)) continue; // locally deleted - skip
        var lItem = localById[sItem.id];
        if (!lItem) {
          merged.push(sItem); // new item from server (another user)
        } else {
          var sTs = sItem._updatedAt || 0;
          var lTs = lItem._updatedAt || 0;
          merged.push(lTs >= sTs ? lItem : sItem); // higher timestamp wins; tie->local
        }
        seen[sItem.id] = true;
      }

      // Pass 2: append local-only items (optimistic writes not yet on server)
      for (var li = 0; li < localArr.length; li++) {
        var lOnly = localArr[li];
        if (!lOnly || !lOnly.id) continue;
        if (seen[lOnly.id]) continue; // already handled above
        if (tombstones.has(lOnly.id)) continue;
        merged.push(lOnly); // keep local-only (new item in flight)
      }

      return JSON.stringify(merged);
    } catch (e) { return localStr; } // on error, keep existing local state
  }

  // ── 1. applyBootstrap ──────────────────────────────────────────────
  // Apply a {users, projects, tasks, ...} payload from the bootstrap
  // endpoint into localStorage. Returns true if anything changed.
  //
  // CRITICAL: skip any key that has a pending write (debounce timer running)
  // OR an in-flight PUT. Otherwise the poll will overwrite the user's just-
  // committed local change with stale server state - drag-drop revert bug.
  function applyBootstrap(data) {
    var changed = false;
    // Capture per-key ETags so subsequent PUTs include If-Match. The bootstrap
    // response carries an `etags` map; it's keyed by the SAME names as the
    // syncable data, so we can grab them in the same pass.
    if (data && data.etags && typeof data.etags === 'object') {
      Object.keys(data.etags).forEach(function (k) {
        if (data.etags[k]) keyEtags[k] = data.etags[k];
      });
      _persistKeyEtags();
    }
    // CRITICAL: load the retry queue ONCE per bootstrap and protect any key
    // that has a parked write from being overwritten by stale server state.
    //
    // The bug it fixes: a PUT fails (Neon cold-start, billing pause, network
    // blip) → write parks in retry queue → 5-min poll OR visibilitychange
    // hydrate fires → applyBootstrap finds pendingTimers/inFlightKeys empty,
    // recentlyWritten unset (no successful PUT), so it MERGES the stale
    // server data into local, wiping the user's just-saved edit. Then the
    // 20s auto-retry fires and pushes the now-wiped local back to the
    // server, permanently losing the change.
    //
    // Failed writes age out after RETRY_QUEUE_MAX_AGE_MS (30 min) so this
    // can't deadlock - if the server stays unreachable forever, the queue
    // eventually clears and bootstrap resumes.
    var parkedRetries = loadRetryQueue();
    Object.keys(data || {}).forEach(function (k) {
      if (SYNCABLE_KEYS.indexOf(k) === -1) return;
      if (pendingTimers[k] || inFlightKeys[k]) return; // local is authoritative
      if (parkedRetries[k]) return; // failed write parked - keep local until retry lands
      // Grace period: skip keys we just successfully PUT - the server may
      // still be propagating the write and an immediate bootstrap would
      // return the pre-write value, reverting changes like done=true subtasks.
      if (recentlyWritten[k] && Date.now() < recentlyWritten[k]) return;
      var current = localStorage.getItem(STORAGE_PREFIX + k);
      // The `users` key is read-only and server-authoritative (derived from the
      // User table). It must NEVER go through the LWW merge: users carry no
      // _updatedAt, so mergeArrayLww preserves stale local-only entries forever
      // (a user whose id changed server-side would appear TWICE - old + new -
      // in the assignee dropdown, and picking the old one breaks task flow).
      // Always take the server's list verbatim.
      var mergedStr = (k === 'users')
        ? JSON.stringify(Array.isArray(data[k]) ? data[k] : [])
        : mergeArrayLww(k, current, data[k] || []);
      if (mergedStr !== current) {
        origSetItem.call(localStorage, STORAGE_PREFIX + k, mergedStr);
        // Invalidate the prototype's in-memory gd() cache for this key so
        // the next render reads the fresh merged value. Without this,
        // gd() returns stale cached arrays after a poll and the UI never
        // catches up with the server until a manual reload.
        if (typeof window._wlInvalidateCache === 'function') {
          window._wlInvalidateCache(k);
        }
        // Sync lastKnownIds to the merged state so the tombstone tracker
        // diffs correctly on the next write. Do NOT reset deletedIds here -
        // tombstones must persist until the PUT succeeds so the merge doesn't
        // resurrect items the user just deleted.
        try {
          var mergedArr = safeParseArray(mergedStr);
          var idSet = new Set();
          mergedArr.forEach(function (it) {
            if (it && typeof it === 'object' && it.id) idSet.add(it.id);
          });
          lastKnownIds[k] = idSet;
        } catch (e) {}
        changed = true;
      }
    });
    return changed;
  }

  // ── 2. Async boot hydrate ──────────────────────────────────────────
  // Cache-first: the prototype's gd() reads localStorage IMMEDIATELY at
  // boot. If we have a previous cache, the UI renders from it within a
  // few hundred ms regardless of network. We then fetch fresh data and
  // re-render if anything changed.
  //
  // First-time visitors (no cache) see a small loading overlay until
  // the first hydrate returns.
  function fetchWithTimeout(url, opts, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (ctrl) ctrl.abort();
        reject(new Error('Network timeout'));
      }, timeoutMs);
      var fetchOpts = Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {});
      fetch(url, fetchOpts).then(function (res) {
        clearTimeout(timer);
        resolve(res);
      }).catch(function (e) {
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  function conditionalHeaders() {
    // Sending If-None-Match lets the server reply with 304 when nothing
    // changed since our last successful fetch, skipping the 300-500KB
    // bootstrap payload entirely on idle ticks.
    return lastEtag ? { 'If-None-Match': lastEtag } : {};
  }

  function bootHydrate() {
    return fetchWithTimeout(BOOTSTRAP_URL, {
      credentials: 'same-origin',
      headers: conditionalHeaders(),
    }, 10000)
      .then(function (res) {
        if (res.status === 401) { window.location.href = '/login'; return null; }
        if (res.status === 304) { return { unchanged: true }; }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var etag = res.headers.get('ETag');
        if (etag) lastEtag = etag;
        return res.json();
      })
      .then(function (body) {
        if (!body) return false;
        if (body.unchanged) return false;
        if (!body.data) return false;
        return applyBootstrap(body.data);
      });
  }

  // ── 3. Async re-hydrate (poll, triggers re-render on change) ───────
  // The bridge re-renders only when the user isn't actively typing or has a
  // menu open. Polling while someone is editing an inline field causes the
  // input to blow away mid-keystroke; deferring the render until they're
  // idle is much smoother. The fresh data is still applied to localStorage,
  // so the next manual navigation will pick it up.
  function userIsInteracting() {
    var ae = document.activeElement;
    if (ae) {
      var tag = ae.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (ae.isContentEditable) return true;
    }
    // Open popovers / modals / pickers - any innerHTML re-render would
    // nuke them mid-interaction. Cast a wide net so we don't miss e.g.
    // a calendar popup that's open while the user is picking a date for
    // their second subtask.
    if (document.querySelector(
      '.proj-kebab-menu, .ie-popup, ' +
      '[role="dialog"], .modal.show, .modal.open, ' +
      '.calendar, .calendar-popup, .date-picker, .datepicker, ' +
      '.popup, .popover, .dropdown.open, .dropdown-menu.show, ' +
      '.subtask-edit, .subtask-input, ' +
      '.task-panel.editing, .side-panel.editing'
    )) return true;
    // Recent click/keypress activity. 1.2s was too tight - slower interactions
    // like clicking a calendar icon and waiting for it to render were getting
    // their popup destroyed. 5s gives the user time to actually use the UI
    // they just opened.
    if (lastUserActivityMs && (Date.now() - lastUserActivityMs) < 5000) return true;
    return false;
  }

  function safeRender() {
    if (typeof window.render !== 'function') return;
    if (userIsInteracting()) {
      pendingPollAfterIdle = true;
      return;
    }
    pendingPollAfterIdle = false;
    try { window.render(); } catch (e) { console.warn('[wl-bridge] re-render failed', e); }
  }

  function hydrateAsync() {
    if (document.hidden) return;
    fetchWithTimeout(BOOTSTRAP_URL, {
      credentials: 'same-origin',
      headers: conditionalHeaders(),
    }, 10000)
      .then(function (res) {
        if (res.status === 304) return { unchanged: true };
        if (!res.ok) return null;
        var etag = res.headers.get('ETag');
        if (etag) lastEtag = etag;
        return res.json();
      })
      .then(function (body) {
        if (!body || body.unchanged || !body.data) return;
        var changed = applyBootstrap(body.data);
        if (changed) safeRender();
      })
      .catch(function (e) { console.warn('[wl-bridge] poll failed', e); });
  }

  // ── 4. Indicator (K9: explicit per-action state + timestamp) ────────
  //
  // The old indicator showed just "Synced" with no timestamp - users couldn't
  // tell whether "synced" referred to their latest action or one from minutes
  // ago. Maya saw "Synced" on May 25 and assumed her newest task was
  // saved; it wasn't - the indicator was stale from an earlier save.
  //
  // New states with explicit signals:
  //   loading    - first hydrate hasn't completed
  //   saving     - debounce timer running OR PUT in flight ("Saving 2...")
  //   synced     - "All saved 14:23:45" - shows the actual timestamp of the
  //                last successful PUT, not just a vague "Synced"
  //   error      - "1 change unsaved - click to retry" - red, persistent
  //   queued     - "2 offline changes - click to retry" - same UX as error
  var _lastSyncedAt = null;
  function _fmtTime(d) {
    try {
      var h = String(d.getHours()).padStart(2, '0');
      var m = String(d.getMinutes()).padStart(2, '0');
      var s = String(d.getSeconds()).padStart(2, '0');
      return h + ':' + m + ':' + s;
    } catch (e) { return ''; }
  }
  function setIndicator(state, opts) {
    var el = document.getElementById('wl-sync-indicator');
    if (!el) return;
    el.style.cursor = '';
    el.onclick = null;
    el.style.pointerEvents = 'none';
    if (state === 'saving') {
      var count = (opts && opts.count > 1) ? ' (' + opts.count + ')' : '';
      el.textContent = 'Saving' + count + '...';
      el.style.background = 'rgba(202,159,73,0.15)';
      el.style.color = '#A9762A';
      el.style.opacity = '1';
    } else if (state === 'synced') {
      _lastSyncedAt = new Date();
      el.textContent = 'All saved ' + _fmtTime(_lastSyncedAt);
      el.style.background = 'rgba(115,130,60,0.15)';
      el.style.color = '#73823C';
      el.style.opacity = '1';
      // Keep the timestamp visible longer (4s instead of 1.5s) so a fast-
      // closing user actually sees it before the indicator fades.
      setTimeout(function () { if (inflight === 0 && queuePending() === 0) el.style.opacity = '0.55'; }, 4000);
    } else if (state === 'error') {
      var n = (opts && opts.queued) || 0;
      el.textContent = n
        ? n + ' change' + (n === 1 ? '' : 's') + ' UNSAVED - click to retry'
        : 'Save failed - click to retry';
      el.style.background = 'rgba(192,57,43,0.18)';
      el.style.color = '#c0392b';
      el.style.opacity = '1';
      el.style.cursor = 'pointer';
      el.style.pointerEvents = 'auto';
      el.onclick = drainRetryQueue;
      showFailureBanner(n, opts && opts.lastKey);
    } else if (state === 'queued') {
      var nn = (opts && opts.queued) || 0;
      el.textContent = nn + ' offline change' + (nn === 1 ? '' : 's') + ' - click to retry';
      el.style.background = 'rgba(202,159,73,0.20)';
      el.style.color = '#A9762A';
      el.style.opacity = '1';
      el.style.cursor = 'pointer';
      el.style.pointerEvents = 'auto';
      el.onclick = drainRetryQueue;
      showFailureBanner(nn, opts && opts.lastKey);
    } else if (state === 'loading') {
      el.textContent = 'Loading workspace...';
      el.style.background = 'rgba(160,160,155,0.18)';
      el.style.color = '#4C4C4C';
      el.style.opacity = '1';
    }
    // Hide the failure banner when we transition to a healthy state.
    if (state === 'saving' || state === 'synced' || state === 'loading') {
      hideFailureBanner();
    }
  }

  // K9: Top-of-page banner that appears when ANY write is unsaved/queued.
  // Replaces the prior silent console.warn behavior. Click to retry, or
  // click [x] to dismiss (it'll re-appear on next failure).
  function ensureFailureBanner() {
    if (document.getElementById('wl-failure-banner')) return;
    var el = document.createElement('div');
    el.id = 'wl-failure-banner';
    el.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:99999;' +
      'background:#c0392b;color:#fff;font-family:"Open Sans",sans-serif;' +
      'font-size:13px;font-weight:600;letter-spacing:.02em;' +
      'padding:9px 16px;display:none;align-items:center;gap:10px;' +
      'box-shadow:0 2px 6px rgba(0,0,0,0.2)';
    el.innerHTML =
      '<span id="wl-failure-banner-msg" style="flex:1;text-align:center">' +
        'Your last change has not been saved. ' +
      '</span>' +
      '<button id="wl-failure-banner-retry" style="background:#fff;color:#c0392b;border:none;padding:4px 12px;border-radius:3px;font-weight:600;cursor:pointer;font-size:12px">Retry now</button>' +
      '<button id="wl-failure-banner-close" style="background:none;color:#fff;border:1px solid rgba(255,255,255,.5);padding:3px 8px;border-radius:3px;cursor:pointer;font-size:11px" title="Hide (will reappear on next failure)">x</button>';
    document.body.appendChild(el);
    el.querySelector('#wl-failure-banner-retry').addEventListener('click', function () {
      drainRetryQueue();
    });
    el.querySelector('#wl-failure-banner-close').addEventListener('click', function () {
      el.style.display = 'none';
    });
  }
  function showFailureBanner(count, lastKey) {
    ensureFailureBanner();
    var el = document.getElementById('wl-failure-banner');
    var msg = document.getElementById('wl-failure-banner-msg');
    if (!el || !msg) return;
    var n = count || 0;
    var keyHint = lastKey ? ' (' + lastKey + ')' : '';
    msg.textContent = n
      ? n + ' change' + (n === 1 ? '' : 's') + ' could not be saved' + keyHint + '. Click Retry to push them now.'
      : 'A save failed' + keyHint + '. Click Retry to try again.';
    el.style.display = 'flex';
    // The banner is position:fixed at top:0. Without compensation it overlaps
    // the static topbar, hiding the page title and action button. Push .main
    // down by the banner height so the topbar stays fully visible.
    var _main = document.querySelector('.main');
    if (_main) _main.style.paddingTop = (el.offsetHeight || 40) + 'px';
  }
  function hideFailureBanner() {
    var el = document.getElementById('wl-failure-banner');
    if (el) el.style.display = 'none';
    // Restore .main to its natural layout once the banner is gone.
    var _main = document.querySelector('.main');
    if (_main) _main.style.paddingTop = '';
  }

  // ── 5. PUT with retry + persistent queue ───────────────────────────
  // pushKey enqueues a payload, runs through retries, and persists to
  // localStorage if all retries fail. The queue is keyed by `key`, so a
  // newer write supersedes an older queued one (we always send the latest).
  //
  // 409 special case: the server has an anti-regression check that returns
  // 409 with the current data when our PUT would shrink the array by more
  // than 5 items. We treat that as "this tab is stale" and:
  //   - apply the server's data to localStorage immediately (uses currentData
  //     from the 409 body, no extra round-trip)
  //   - DO NOT retry and DO NOT queue (retrying would just 409 again, and
  //     queueing would re-clobber once the queue drains)
  //   - re-render so the user sees the fresh state
  // The user's local edit is discarded in this case; they can redo it on
  // top of the now-fresh state.
  function pushKey(key, value) {
    if (key === 'users') return; // read-only on server
    inflight++;
    inFlightKeys[key] = (inFlightKeys[key] || 0) + 1;
    setIndicator('saving', { count: inflight });

    var rejectedAsStale = false;

    function attempt(remainingDelays) {
      var putHeaders = { 'Content-Type': 'application/json' };
      // Optimistic-concurrency token. If we have an ETag for this key from
      // the last fetch or successful PUT, send it. Server rejects 412 if the
      // row has moved on, which means another tab beat us to a write. Stops
      // subtle multi-tab clobbers the anti-regression guard alone can't see.
      if (keyEtags[key]) putHeaders['If-Match'] = keyEtags[key];
      // Track this attempt's start time so we can include duration in any
      // failure diagnostic. Useful for telling apart "cold-start slow
      // wake" (slow but eventually 2xx) vs "timeout" (we gave up at
      // PUT_TIMEOUT_MS) vs "fast 5xx" (server reachable but unhappy).
      var attemptStart = new Date().getTime();
      var attemptNum = RETRY_DELAYS_MS.length - remainingDelays.length + 1;
      return fetchWithTimeout('/api/wl-data/' + key, {
        method: 'PUT',
        headers: putHeaders,
        body: JSON.stringify({ data: safeParseArray(value) }),
        credentials: 'same-origin',
      }, PUT_TIMEOUT_MS).then(function (res) {
        // Session-expired path: middleware redirects protected routes to
        // /login; the browser follows the redirect with PUT and lands on
        // a GET-only page, returning 405. Also catch direct 401. In either
        // case, clear stale state and send the user to re-auth so they
        // aren't stuck staring at a permanent SYNC FAILED indicator.
        if (res.status === 401 || res.status === 405 ||
            (res.url && res.url.indexOf('/login') !== -1)) {
          try { localStorage.removeItem(RETRY_QUEUE_KEY); } catch (e) {}
          console.warn('[wl-bridge] session expired (got ' + res.status + ' for PUT ' + key + ' - URL: ' + res.url + ') - redirecting to login');
          window.location.href = '/login';
          throw new Error('Session expired');
        }
        // 409 = anti-regression guard (real near-disaster). Refresh local
        // state to server's version. The user's edit is lost but the
        // alternative was a mass wipe.
        if (res.status === 409) {
          rejectedAsStale = true;
          return res.json().then(function (body) {
            if (body && Array.isArray(body.currentData)) {
              origSetItem.call(localStorage, STORAGE_PREFIX + key, JSON.stringify(body.currentData));
              if (typeof window._wlInvalidateCache === 'function') {
                window._wlInvalidateCache(key);
              }
              // K11: server's data is now ground truth - drop tombstones and
              // resync the lastKnownIds snapshot so future writes diff against
              // the right baseline.
              delete deletedIds[key];
              try {
                var freshIds = new Set();
                body.currentData.forEach(function (it) {
                  if (it && typeof it === 'object' && it.id) freshIds.add(it.id);
                });
                lastKnownIds[key] = freshIds;
              } catch (e) {}
              if (typeof window.render === 'function') {
                try { window.render(); } catch (e) { /* swallow */ }
              }
            }
            if (body && body.currentETag) { keyEtags[key] = body.currentETag; _persistKeyEtags(); }
            console.warn('[wl-bridge] PUT ' + key + ' rejected (409 anti-regression). Local state refreshed from server, local edit discarded.');
            return true;
          });
        }
        // 412 = ETag mismatch. The server has been updated since we last
        // read. Merge the user's intent onto the server's current state
        // (user's version of any item-id they touched wins, server's
        // version of everything else is preserved) and re-PUT with the
        // fresh ETag. This way the user NEVER loses an edit just because
        // someone else wrote concurrently.
        if (res.status === 412) {
          return res.json().then(function (body) {
            if (!body || !Array.isArray(body.currentData) || !body.currentETag) {
              // No mergeable server state available - take the new ETag and
              // hope the next save sees the fresh value.
              if (body && body.currentETag) { keyEtags[key] = body.currentETag; _persistKeyEtags(); }
              rejectedAsStale = true;
              return true;
            }
            var serverData = body.currentData;
            var clientData;
            try { clientData = JSON.parse(value); } catch (e) { clientData = []; }
            if (!Array.isArray(clientData)) clientData = [];
            // K11: build the merge with tombstone awareness.
            // Step 1: filter server items by tombstones - if the client explicitly
            // deleted an id (tracked via deletedIds), drop it from the merge so
            // the delete actually propagates.
            var tombstones = deletedIds[key] || new Set();
            var filteredServer = serverData.filter(function (it) {
              return !(it && typeof it === 'object' && it.id && tombstones.has(it.id));
            });
            // Step 2: LWW merge - for id-collisions, higher _updatedAt wins;
            // ties go to the client (we just wrote it, so it's at least as fresh).
            // Client-only items are new additions; server-only non-tombstoned
            // items are preserved (writes from other users we'd otherwise lose).
            var serverById = {};
            for (var si = 0; si < filteredServer.length; si++) {
              var sItem = filteredServer[si];
              if (sItem && typeof sItem === 'object' && sItem.id) {
                serverById[sItem.id] = si;
              }
            }
            var merged = filteredServer.slice();
            for (var ci = 0; ci < clientData.length; ci++) {
              var cItem = clientData[ci];
              if (!cItem || typeof cItem !== 'object' || !cItem.id) continue;
              var sIdx = serverById[cItem.id];
              if (sIdx !== undefined) {
                var sTs = (filteredServer[sIdx] && filteredServer[sIdx]._updatedAt) || 0;
                var cTs = cItem._updatedAt || 0;
                if (cTs >= sTs) merged[sIdx] = cItem; // client is newer or same - client wins
                // else server is newer - keep server version (already in merged)
              } else {
                merged.push(cItem); // client added a new item
              }
            }

            var mergedJSON = JSON.stringify(merged);
            // Update localStorage so subsequent renders see the merged state.
            origSetItem.call(localStorage, STORAGE_PREFIX + key, mergedJSON);
            if (typeof window._wlInvalidateCache === 'function') {
              window._wlInvalidateCache(key);
            }
            // Update the ETag and retry the PUT with the merged value.
            // pushKey will pick this up via the next attempt() iteration.
            keyEtags[key] = body.currentETag; _persistKeyEtags();
            value = mergedJSON;
            console.warn('[wl-bridge] PUT ' + key + ' 412 - merged with server state and retrying. server=' + serverData.length + ' client=' + clientData.length + ' merged=' + merged.length);
            // Diagnostic logging for 412 merges so a "saved this, now it's
            // gone" report can be traced back to which item ID lost the LWW
            // conflict and to whom. Sent to /api/log-error (the existing
            // server-side error sink) so admins can query it without each
            // user needing to open DevTools.
            try { _log412Merge(key, serverData, clientData, merged, tombstones); }
            catch (logErr) { /* logging must NEVER break the merge */ }
            // Retry the PUT with the merged value. If we hit 412 again,
            // we'll merge again. Eventually we converge.
            return attempt(remainingDelays);
          });
        }
        // 428 = missing If-Match header. The server requires an ETag but we
        // don't have one (e.g. page loaded with 304 and keyEtags was empty).
        // The 428 response includes the current ETag - grab it and retry.
        if (res.status === 428) {
          return res.json().then(function (body) {
            if (body && body.currentETag) {
              keyEtags[key] = body.currentETag;
              _persistKeyEtags();
              console.warn('[wl-bridge] PUT ' + key + ' 428 - got ETag from server, retrying.');
              return attempt(remainingDelays);
            }
            throw new Error('HTTP 428 - no ETag in response');
          });
        }
        if (!res.ok) {
          // Capture status as a discrete field on the Error so the catch
          // block below can log it without parsing the message. Without
          // this, the catch only sees a string and we lose status codes
          // in the diagnostic log.
          var httpErr = new Error('HTTP ' + res.status);
          httpErr.status = res.status;
          throw httpErr;
        }
        // Capture the new ETag from the response so the next PUT carries it.
        var newEtagHdr = res.headers.get('ETag');
        if (newEtagHdr) { keyEtags[key] = newEtagHdr; _persistKeyEtags(); }
        // K11: clear tombstones for this key - the server now agrees with our
        // state, so any deletes we tracked are confirmed. Also sync the
        // lastKnownIds snapshot to what we actually wrote.
        delete deletedIds[key];
        try {
          var written = safeParseArray(value);
          var idSet = new Set();
          for (var wi = 0; wi < written.length; wi++) {
            var w = written[wi];
            if (w && typeof w === 'object' && w.id) idSet.add(w.id);
          }
          lastKnownIds[key] = idSet;
        } catch (e) { /* best-effort */ }
        return res.json().then(function (body) {
          if (body && body.etag) { keyEtags[key] = body.etag; _persistKeyEtags(); }
          return true;
        }).catch(function () { return true; }); // body parse failure is fine
      }).catch(function (err) {
        // Per-attempt diagnostic logging. We want to know what's actually
        // failing - HTTP status, timeout, network - because "save failed"
        // banners with no server-side trace gave us zero leverage. Logged
        // even on intermediate failures (will-retry=true) so we can see
        // patterns like "504 on attempt 1, 200 on attempt 2" that would
        // otherwise be invisible.
        try {
          var errMsg = (err && err.message) || String(err);
          var errKind = 'unknown';
          if (err && err.status) errKind = 'http-' + err.status;
          else if (errMsg.indexOf('timeout') !== -1 || errMsg.indexOf('Timeout') !== -1) errKind = 'timeout';
          else if (errMsg.indexOf('Failed to fetch') !== -1 || errMsg.indexOf('NetworkError') !== -1) errKind = 'network';
          else if (errMsg.indexOf('Session expired') !== -1) errKind = 'session-expired';
          _logPutFailure({
            key: key,
            attempt: attemptNum,
            status: err && err.status ? err.status : null,
            errorKind: errKind,
            errorMsg: errMsg.slice(0, 200),
            durationMs: new Date().getTime() - attemptStart,
            willRetry: remainingDelays.length > 0,
            nextDelayMs: remainingDelays[0] || null,
            timeoutMs: PUT_TIMEOUT_MS,
          });
        } catch (logErr) { /* logging must NEVER break the retry path */ }
        if (!remainingDelays.length) throw err;
        var delay = remainingDelays[0];
        return new Promise(function (resolve, reject) {
          setTimeout(function () {
            attempt(remainingDelays.slice(1)).then(resolve, reject);
          }, delay);
        });
      });
    }

    attempt(RETRY_DELAYS_MS.slice()).then(function () {
      // If the write was a 409, we're done - no queue, no re-hydrate needed
      // (we already applied the server's data above).
      if (rejectedAsStale) {
        var q = loadRetryQueue();
        if (q[key]) { delete q[key]; saveRetryQueue(q); }
        // K9: surface the rejection so the user knows their change was
        // dropped. Previously this was console-only. Show a one-shot
        // banner with details + report to server log for audit trail.
        try {
          var rejArr = safeParseArray(value);
          if (typeof window._wlReportError === 'function') {
            window._wlReportError('put-rejected-409', 'PUT ' + key + ' rejected (anti-regression) - local edit discarded', null, {
              key: key,
              itemCount: rejArr.length,
              tailPreview: rejArr.slice(-3).map(function (it) {
                return it && typeof it === 'object' ? { id: it.id, title: it.title } : it;
              }),
            });
          }
          showFailureBanner(0, key + ' (rejected - was out of sync)');
        } catch (re) {}
        return;
      }
      // Success - if a previous failure had queued this key, clear it.
      var q = loadRetryQueue();
      if (q[key]) { delete q[key]; saveRetryQueue(q); }
      lastSyncFailure = false;
      // K12: clear the server-side pending write for this key (best-effort).
      // This covers both "we just replayed a server-parked write successfully"
      // and "a fresh write succeeded, making any parked payload obsolete".
      fetch('/api/wl-data/pending?key=' + encodeURIComponent(key), {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(function () { /* best-effort */ });
      // Mark key as recently written to protect against a post-PUT bootstrap
      // returning stale server data before Neon propagates the write. The next
      // poll / visibilitychange / focus-rehydrate within this window skips the
      // merge for this key, keeping local authoritative.
      //
      // 2026-06-05: bumped 5s -> 30s. The 5-second window was too short in
      // practice - users were seeing edits (subtask title, date, priority)
      // revert "a few seconds later" because:
      //   (a) Neon's read-after-write on the pooled connection occasionally
      //       takes >5s to surface a just-written row to subsequent reads;
      //   (b) the visibilitychange-triggered hydrate added later could fire
      //       6-10s after the user's edit, after the grace had expired, and
      //       merge stale server data over the local edit.
      // 30s is generous enough that any reasonable Neon propagation delay
      // is absorbed, and short enough that legitimate cross-user edits
      // still show up reasonably quickly. The retry-queue guard handles
      // FAILED writes; this grace handles SUCCEEDED-but-not-yet-readable
      // writes. The two protections layer cleanly.
      recentlyWritten[key] = Date.now() + 30000;
      // Schedule a fast re-hydrate so cross-tab / cross-user state catches
      // up within a couple of seconds instead of waiting for the next poll.
      // Skip if we still have writes in flight - the last one will trigger.
      // Post-write re-hydrate so cross-tab state catches up quickly. Skip
      // if the user is still interacting - a re-render right now would
      // wipe their in-progress input (calendar popup, dropdown, subtask
      // field, etc.). The regular 5-min poll will catch up later.
      setTimeout(function () {
        if (inflight === 0 && !userIsInteracting()) hydrateAsync();
      }, 800);
    }).catch(function (e) {
      console.warn('[wl-bridge] PUT failed for', key, 'after retries', e);
      // K9: also report to the server so we have an audit trail of silent
      // failures. Previously this was console-only - admins never knew a
      // user's write had failed unless they happened to be watching DevTools.
      try {
        var arr = safeParseArray(value);
        if (typeof window._wlReportError === 'function') {
          window._wlReportError('put-failed', 'PUT ' + key + ' failed after retries: ' + (e && e.message || e), null, {
            key: key,
            itemCount: arr.length,
            // Capture the LAST 3 items as a hint of what was being saved.
            // This is invaluable when investigating "my task disappeared":
            // we can see what the user actually tried to write.
            tailPreview: arr.slice(-3).map(function (it) {
              return it && typeof it === 'object'
                ? { id: it.id, title: it.title, status: it.status }
                : it;
            }),
          });
        }
      } catch (re) { /* best-effort */ }
      // Park in the persistent queue. Only the latest payload per key is kept;
      // older queued writes for the same key are dropped (they'd lose to it).
      var q = loadRetryQueue();
      q[key] = { value: value, queuedAt: Date.now() };
      saveRetryQueue(q);
      lastSyncFailure = true;
      // K12: also park server-side so the write survives browser/device switches.
      // If the user closes this tab and re-opens on another device, the server
      // copy is replayed on boot via drainServerPendingWrites(). Best-effort -
      // if this POST also fails we still have the localStorage copy.
      try {
        var pendingArr = safeParseArray(value);
        fetch('/api/wl-data/pending', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: key, data: pendingArr, etagAtWrite: keyEtags[key] || '' }),
          credentials: 'same-origin',
        }).catch(function () { /* best-effort */ });
      } catch (pe) { /* never block the failure path on this */ }
    }).then(function () {
      inflight--;
      inFlightKeys[key] = Math.max(0, (inFlightKeys[key] || 1) - 1);
      if (inFlightKeys[key] === 0) delete inFlightKeys[key];
      var queued = Object.keys(loadRetryQueue()).length;
      if (lastSyncFailure || queued > 0) {
        setIndicator('error', { queued: queued });
      } else if (inflight === 0) {
        setIndicator('synced');
      } else {
        setIndicator('saving', { count: inflight });
      }
    });
  }

  // Drop retry-queue entries older than RETRY_QUEUE_MAX_AGE_MS. Returns the
  // count dropped. We call this on boot before draining so that a stale
  // snapshot from a multi-day outage can't overwrite fresh server state.
  function pruneStaleRetryEntries() {
    var q = loadRetryQueue();
    var now = Date.now();
    var dropped = 0;
    Object.keys(q).forEach(function (k) {
      var entry = q[k];
      // Drop if no queuedAt (legacy entry), or older than the threshold.
      if (!entry || !entry.queuedAt || (now - entry.queuedAt) > RETRY_QUEUE_MAX_AGE_MS) {
        delete q[k];
        dropped++;
      }
    });
    if (dropped > 0) {
      saveRetryQueue(q);
      console.warn('[wl-bridge] dropped ' + dropped + ' stale retry-queue entries (>30min old). ' +
        'These were likely from a network outage and would have overwritten current server state.');
    }
    return dropped;
  }

  // Drain the persistent retry queue (called on boot and on user click).
  function drainRetryQueue() {
    pruneStaleRetryEntries();
    var q = loadRetryQueue();
    var keys = Object.keys(q);
    if (!keys.length) return;
    setIndicator('saving', { count: keys.length });
    lastSyncFailure = false;
    keys.forEach(function (key) {
      var entry = q[key];
      if (!entry) return;
      // Re-push using the persisted value. pushKey handles its own retry
      // and re-queue on repeated failure.
      pushKey(key, entry.value);
    });
  }

  // K12: fetch server-parked writes and replay them.
  // Called on boot after the local retry queue is drained. Handles the gap
  // where all client-side retries exhausted on one device (phone, stale tab)
  // and the user is now on a different device / fresh browser - the localStorage
  // queue is empty there, but the server still holds the payload.
  // pushKey handles 412 merges + its own retry loop automatically.
  function drainServerPendingWrites() {
    fetch('/api/wl-data/pending', { credentials: 'same-origin' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (body) {
        if (!body || !Array.isArray(body.pending) || !body.pending.length) return;
        var localQ = loadRetryQueue();
        body.pending.forEach(function (entry) {
          if (!entry || !entry.key || !Array.isArray(entry.data)) return;
          var serverQueuedAt = entry.queuedAt ? new Date(entry.queuedAt).getTime() : 0;
          // Skip if local queue already has a newer write for this key - local
          // is fresher and will be applied by drainRetryQueue instead.
          var local = localQ[entry.key];
          if (local && local.queuedAt && local.queuedAt > serverQueuedAt) return;
          console.log('[wl-bridge] replaying server-pending write for', entry.key,
            '(originally queued', new Date(serverQueuedAt).toISOString(), ')');
          // Feed back through pushKey - this runs the full 412-merge + retry path
          // and will call DELETE /api/wl-data/pending?key=X on success.
          pushKey(entry.key, JSON.stringify(entry.data));
        });
      })
      .catch(function () { /* best-effort - boot must not fail if this errors */ });
  }

  // Workspace gates: keys we should NOT PUT to the server when the current
  // user lacks the corresponding workspace. Belt-and-braces with the server's
  // silent-no-op fallback - this just keeps the PUT from leaving the client
  // in the first place. If wl_session isn't available yet (e.g., during
  // boot), we let the write through and rely on the server check.
  var WORKSPACE_GATED_KEYS = {
    tp_products:   'techproduct',
    tp_versions:   'techproduct',
    tp_milestones: 'techproduct',
    mt_items:      'marketing',
  };

  function userCanWriteKey(key) {
    var gate = WORKSPACE_GATED_KEYS[key];
    if (!gate) return true;  // ungated keys always allowed (server handles)
    var ses;
    try { ses = JSON.parse(localStorage.getItem('wl_session') || 'null'); }
    catch (e) { ses = null; }
    if (!ses) return true;   // no session yet -> let server arbitrate
    if (ses.role === 'admin') return true;
    var ws = Array.isArray(ses.workspaces) ? ses.workspaces : [];
    return ws.indexOf(gate) !== -1;
  }

  // ── 6. Intercept writes ────────────────────────────────────────────
  Storage.prototype.setItem = function (rawKey, value) {
    // Capture old value BEFORE writing - needed for stampChangedItems to diff
    // what actually changed. Must happen before origSetItem overwrites storage.
    var _oldVal = null;
    if (this === window.localStorage &&
        typeof rawKey === 'string' &&
        rawKey.indexOf(STORAGE_PREFIX) === 0) {
      _oldVal = this.getItem(rawKey);
    }

    origSetItem.call(this, rawKey, value);
    if (this !== window.localStorage) return;
    if (typeof rawKey !== 'string') return;
    if (rawKey.indexOf(STORAGE_PREFIX) !== 0) return;
    var key = rawKey.substring(STORAGE_PREFIX.length);
    if (key === 'session') return; // local-only
    if (key === 'retry_queue') return; // internal book-keeping
    if (SYNCABLE_KEYS.indexOf(key) === -1) return;

    // Skip PUT for workspace-gated keys the user can't write. This catches
    // seedIfEmpty / re-render side-effects from writing back tp_* or
    // mt_items when the user doesn't have access. Local cache is still
    // updated above (so the UI stays consistent); we just don't ship the
    // write to the server.
    if (!userCanWriteKey(key)) return;

    // Stamp changed/new items with _updatedAt for per-item LWW merge.
    // Only items whose content actually changed get a new timestamp; untouched
    // items in the same array write keep their existing _updatedAt so they
    // don't falsely "win" over concurrent edits from another user.
    try {
      var stampedValue = stampChangedItems(_oldVal || '[]', value);
      if (stampedValue !== value) {
        origSetItem.call(this, rawKey, stampedValue);
        value = stampedValue;
      }
    } catch (e) { /* never block the write on stamp failure */ }

    // K11: track deletions for tombstones. Diff the previous known ids
    // against the new value; any id that was present before and is missing
    // now goes into deletedIds[key]. The 412 merge path uses this to filter
    // server items that the client deleted (instead of resurrecting them).
    try {
      var newArr = safeParseArray(value);
      var newIdSet = new Set();
      for (var i = 0; i < newArr.length; i++) {
        var it = newArr[i];
        if (it && typeof it === 'object' && it.id) newIdSet.add(it.id);
      }
      var prev = lastKnownIds[key];
      if (prev) {
        if (!deletedIds[key]) deletedIds[key] = new Set();
        prev.forEach(function (id) {
          if (!newIdSet.has(id)) deletedIds[key].add(id);
        });
        // If an id was tombstoned then resurrected (user re-created an item
        // with the same id), drop the tombstone.
        if (deletedIds[key].size) {
          newIdSet.forEach(function (id) { deletedIds[key].delete(id); });
        }
      }
      lastKnownIds[key] = newIdSet;
    } catch (e) { /* never block the write on tombstone tracking */ }

    // Debounce per key - sd() can fire many times in one user action.
    if (pendingTimers[key]) clearTimeout(pendingTimers[key]);
    pendingTimers[key] = setTimeout(function () {
      pendingTimers[key] = null;
      // Read latest local value (may differ from `value` if another sd() fired during the wait)
      var latest = localStorage.getItem(rawKey);
      pushKey(key, latest);
    }, WRITE_DEBOUNCE_MS);
  };

  // ── 7. Flush pending writes on tab close (K9 fix) ──────────────────
  //
  // The bug this exists to prevent: user types a task, the bridge starts a
  // 150ms debounce timer, user closes the tab BEFORE the timer fires - the
  // PUT never goes out, write is lost. Maya hit this with a MISC
  // "website" task on 2026-05-25 and it never made it to the server.
  //
  // Fix: when the tab is unloading, SYNCHRONOUSLY fire any debounced writes
  // via fetch(...{ keepalive: true }). keepalive guarantees the browser
  // holds the request open until it completes, even after the document is
  // gone. Up to 64KB body, which is enough for any task/project array in
  // this app (the largest live snapshot is ~150KB across ALL keys; per-key
  // is well under 64KB).
  //
  // We listen on BOTH beforeunload and pagehide because:
  //   - beforeunload only fires reliably on desktop close/refresh
  //   - pagehide fires on mobile background + iOS tab close
  // Firing the flush on whichever fires first - the second one no-ops
  // because pendingTimers is empty.
  function flushPendingWrites() {
    var keys = Object.keys(pendingTimers);
    if (!keys.length) return 0;
    keys.forEach(function (key) {
      clearTimeout(pendingTimers[key]);
      pendingTimers[key] = null;
      try {
        var rawKey = STORAGE_PREFIX + key;
        var value = localStorage.getItem(rawKey);
        if (value == null) return;
        var headers = { 'Content-Type': 'application/json' };
        if (keyEtags[key]) headers['If-Match'] = keyEtags[key];
        // keepalive: true is the key thing here. Without it, the fetch
        // would be cancelled when the document unloads.
        fetch('/api/wl-data/' + key, {
          method: 'PUT',
          headers: headers,
          body: JSON.stringify({ data: safeParseArray(value), _emergencyFlush: true }),
          credentials: 'same-origin',
          keepalive: true,
        });
      } catch (e) { /* best-effort */ }
    });
    return keys.length;
  }

  // beforeunload also still shows the browser warning if there are queued
  // (already-failed) writes that the user hasn't dismissed. Those can't be
  // flushed via keepalive because they previously failed for a non-network
  // reason (409 / merge conflict / etc.) - so the popup is the honest
  // signal: "your stuff didn't save, are you sure you want to leave?".
  window.addEventListener('beforeunload', function (e) {
    var flushed = flushPendingWrites();
    var queued = Object.keys(loadRetryQueue()).length;
    var stillUnsaved = inflight + queued;
    if (stillUnsaved > 0) {
      e.preventDefault();
      e.returnValue = '';
      return '';
    }
    // Best-effort log so we can audit how often unload-flushes fire in prod.
    if (flushed > 0 && typeof window._wlReportError === 'function') {
      window._wlReportError('flush-on-unload', 'flushed ' + flushed + ' pending write(s) on unload', null, { keys: Object.keys(pendingTimers) });
    }
  });
  window.addEventListener('pagehide', function () {
    flushPendingWrites();
  });

  // ── 8. Boot ─────────────────────────────────────────────────────────
  // Cache-first when we have any prior data in localStorage: the prototype
  // renders from it instantly, and we fetch fresh data in the background.
  // For first-time visitors we keep the synchronous boot XHR so the
  // prototype's init() (which runs seedIfEmpty) sees server data BEFORE
  // it would seed and PUT hardcoded defaults over the live server.
  var hasCache = SYNCABLE_KEYS.some(function (k) { return !!localStorage.getItem(STORAGE_PREFIX + k); });

  function syncBlockingHydrate() {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', BOOTSTRAP_URL, false); // intentional - blocks until server data loads
      xhr.send();
      if (xhr.status === 200) {
        var body = JSON.parse(xhr.responseText);
        applyBootstrap(body && body.data);
      } else if (xhr.status === 401) {
        window.location.href = '/login';
      }
    } catch (e) {
      console.warn('[wl-bridge] sync hydrate failed', e);
    }
  }
  if (!hasCache) {
    // First-time device. Block parsing until server snapshot lands so the
    // prototype's seed-on-empty logic can't overwrite live data.
    syncBlockingHydrate();
  }

  function injectIndicator() {
    if (document.getElementById('wl-sync-indicator')) return;
    var el = document.createElement('div');
    el.id = 'wl-sync-indicator';
    el.style.cssText = 'position:fixed;bottom:14px;right:14px;padding:6px 12px;border-radius:99px;font-family:Open Sans,sans-serif;font-size:11px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;z-index:9999;opacity:0;transition:opacity .25s;pointer-events:none';
    document.body.appendChild(el);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectIndicator);
  } else {
    injectIndicator();
  }

  // Boot orchestration:
  //   - First-time visitor (no cache): syncBlockingHydrate already ran above
  //     and populated localStorage. The prototype's init() will render from
  //     it normally. We skip the async re-fetch (it'd be a duplicate round-
  //     trip) and just settle the indicator.
  //   - Cached visitor: prototype renders from cache instantly. Run an async
  //     fetch in the background; if data differs from cache, call render()
  //     again to refresh the UI.
  if (hasCache) {
    bootHydrate().then(function (changed) {
      if (changed && typeof window.render === 'function') {
        try { window.render(); } catch (e) { console.warn('[wl-bridge] post-boot render failed', e); }
      }
      // Drain anything that failed on a previous session (local queue first).
      if (Object.keys(loadRetryQueue()).length) {
        drainRetryQueue();
      } else {
        setIndicator('synced');
      }
      // K12: also replay any writes parked server-side from other devices.
      // Runs after local drain so local always wins on id-collision.
      drainServerPendingWrites();
    }).catch(function (e) {
      console.warn('[wl-bridge] boot hydrate failed', e);
      var queued = Object.keys(loadRetryQueue()).length;
      setIndicator(queued ? 'queued' : 'error', { queued: queued });
    });
  } else {
    // No-cache path - sync hydrate already ran. Drain queue if any
    // (extremely unlikely on a fresh device, but cheap to check).
    if (Object.keys(loadRetryQueue()).length) {
      drainRetryQueue();
    } else {
      setIndicator('synced');
    }
    // K12: check for server-parked writes even on a fresh device.
    drainServerPendingWrites();
  }

  setInterval(hydrateAsync, POLL_INTERVAL_MS);

  // Cross-device sync: when the tab regains visibility (user came back to the
  // laptop after editing on their phone, or alt-tabbed from another app),
  // pull the latest server state immediately instead of waiting up to 5 min
  // for the next poll. Throttled to 10s so rapid tab switches don't hammer
  // the API. Aarav's exact use case: add an attachment on the phone, switch
  // to the laptop, see it appear right away.
  var _lastVisHydrate = 0;
  var VIS_HYDRATE_MIN_GAP_MS = 10 * 1000;
  document.addEventListener('visibilitychange', function(){
    if(document.visibilityState !== 'visible') return;
    var now = Date.now();
    if(now - _lastVisHydrate < VIS_HYDRATE_MIN_GAP_MS) return;
    _lastVisHydrate = now;
    hydrateAsync();
  });

  // Auto-retry parked writes during the session. Previously a write that
  // failed (Neon cold-start, transient "Failed to fetch", brief offline) was
  // parked in the retry queue and only re-sent on page reload or a manual
  // click of the sync indicator. That's why a ticked subtask / edit could
  // look saved but silently never reach the server, then revert on the next
  // sync. This timer drains the queue on its own every 20s, so a failed write
  // recovers as soon as connectivity returns - no user action needed.
  //
  // Safe: drainRetryQueue no-ops when the queue is empty, pushKey carries the
  // If-Match ETag (412 -> LWW merge, never clobbers another user's edit), and
  // pruneStaleRetryEntries drops entries >30min old so we never replay ancient
  // state over fresh server data. Holds off while the tab is hidden or the
  // user is mid-interaction.
  setInterval(function () {
    if (document.hidden) return;
    if (userIsInteracting()) return;
    if (Object.keys(loadRetryQueue()).length) drainRetryQueue();
  }, 20000);

  // Track recent user activity so safeRender() can hold off mid-interaction.
  // We use capture-phase passive listeners so we don't interfere with the
  // prototype's own event handlers.
  function noteActivity(){ lastUserActivityMs = Date.now(); }
  ['mousedown', 'keydown', 'touchstart', 'wheel'].forEach(function(ev){
    document.addEventListener(ev, noteActivity, { capture: true, passive: true });
  });

  // When focus leaves an input / a menu closes, flush any deferred render.
  // Without this, the user finishes editing but the freshly-arrived poll
  // data sits hidden in localStorage until they navigate again.
  document.addEventListener('focusout', function(){
    setTimeout(function(){
      if (pendingPollAfterIdle && !userIsInteracting()) safeRender();
    }, 250);
  }, { capture: true });
  document.addEventListener('click', function(){
    // Run after the click's handler has had a chance to close any popovers.
    setTimeout(function(){
      if (pendingPollAfterIdle && !userIsInteracting()) safeRender();
    }, 350);
  }, { capture: true });

  // Prune stale entries before checking the queue length, so a multi-day
  // outage's leftover snapshots don't trigger a "queued / click to retry"
  // indicator that, if clicked, would overwrite fresh server state.
  pruneStaleRetryEntries();

  // Surface a queued state if we boot with anything stuck in the retry queue.
  if (Object.keys(loadRetryQueue()).length) {
    setIndicator('queued', { queued: Object.keys(loadRetryQueue()).length });
  }
})();
