// Claude for Safari — background page.
//
// Long-polls the local bridge hub (see ../bridge/claude-safari-bridge.js) for
// tool calls issued by Claude Code MCP sessions, executes them against Safari
// (tabs API here, DOM work via the content script), and posts results back.
// The hub binds 127.0.0.1 by default (a configured remote hub is token-gated;
// see the hub block below); this loop is the ONLY writer to /pull and
// /result, and the hub rejects those endpoints for callers that carry a web
// Origin (page JavaScript always does; this background page's requests carry
// a safari-web-extension:// origin).
//
// MV2 persistent background page on purpose: Safari suspends MV3 service
// workers aggressively, which kills a long-poll loop mid-flight.

// The hub address is CONFIGURABLE (panel gear > hub settings) so the panel
// can work where 127.0.0.1 is not the Mac — iOS/iPadOS, another machine.
// {hubUrl, hubToken} live in extension storage; the token rides as a Bearer
// header, which the bridge REQUIRES whenever its side sets BRIDGE_TOKEN
// (mandatory off-loopback — see HOSTING.md).
const HUB_DEFAULT = "http://127.0.0.1:29170";
const hub = { url: HUB_DEFAULT, token: "" };
(async () => {
  try {
    const st = await browser.storage.local.get(["hubUrl", "hubToken"]);
    hub.url = st.hubUrl || HUB_DEFAULT;
    hub.token = st.hubToken || "";
  } catch (e) {}
})();
browser.storage.onChanged.addListener((ch, area) => {
  if (area !== "local") return;
  if (ch.hubUrl) hub.url = ch.hubUrl.newValue || HUB_DEFAULT;
  if (ch.hubToken) hub.token = ch.hubToken.newValue || "";
});
// This background page's name to the hub. Safari runs one copy of the
// extension per profile, every copy polls the same hub, the copies number the
// same tabs differently, and only one of them can reach any given page's
// content script by MESSAGE (the copy whose content.js ran there first; the
// world route below is how the others reach it anyway). The hub routes each
// call to the copy that can serve it -- see "Several extension instances, one
// hub" in the bridge -- and this id is how it tells the copies apart.
// (crypto.randomUUID is everywhere Safari runs this; the fallback is for the
// test sandbox, which has no crypto global.)
//
// IT IS PERSISTED (0.40), not fresh per start. Safari restarts this background
// page on its own -- measured 2026-09-16, several times an hour on an idle
// Mac, with the hub seeing a new instance each time -- and a fresh id made the
// hub treat the restarted copy as a different profile, so every tabId a Claude
// Code session was holding turned into "the extension instance this call was
// routed to stopped polling; run claude_safari_tabs again" (hit mid-run in the
// page matrix). Safari's own tab ids outlive the background page, so keeping
// the id keeps them valid. The hub still refuses ids from an earlier HUB run:
// its slots start at a random base each time it starts, which is what that
// guarantee actually rests on.
//
// AND IT IS KEYED BY THIS CONTEXT'S BASE URL (0.41), because storage.local is
// per PROFILE and a profile can run more than one context at a time. A scalar
// key gave both the same id, and the hub keeps ONE parked /pull per id: the
// second park releases the first with 204, the released copy re-polls at once,
// and the two spin against loopback for as long as both live -- while calls
// routed to that id land on whichever copy is parked, whose tab numbering is
// not the numbering the caller was given.
//
// The base URL is the right key because Safari mints one per REGISTRATION and
// persists it. Measured on Safari 27, 2026-09-16, on this Mac: each profile's
// State.plist (Safari's own, beside the extension's LocalStorage.db) carries a
// LastSeenBaseURL together with a LastSeenBundleHash -- 7A6C0444... for the
// default profile, 73A70A96... for the other -- while the content worlds of
// pages injected earlier that day still answered from 571B849E... and
// 6DFCFE6F..., base URLs of bundles that had since been replaced. So the base
// URL survives a background-page restart (Safari reads it back from that file)
// and changes when the bundle does, which is exactly when a second context
// appears. If it ever did NOT survive a restart, this degrades to the pre-0.40
// behaviour for that context -- a new id, stale tab ids -- and still never
// hands two live contexts one id.
const CTX_BASE = (() => { try { return browser.runtime.getURL(""); } catch (e) { return ""; } })();
const EXT_VERSION = (() => { try { return browser.runtime.getManifest().version; } catch (e) { return ""; } })();
const INSTANCE_KEY = "instanceIds";
// Every replaced bundle leaves one entry behind for good; keep the newest few.
const INSTANCE_KEEP = 8;
const mintInstance = () => ((typeof crypto !== "undefined" && crypto.randomUUID)
  ? crypto.randomUUID()
  : Math.random().toString(36).slice(2) + Date.now().toString(36));
let INSTANCE = mintInstance();
const instanceReady = (async () => {
  try {
    const st = await browser.storage.local.get(INSTANCE_KEY);
    const saved = st && st[INSTANCE_KEY];
    const map = (saved && typeof saved === "object" && !Array.isArray(saved)) ? { ...saved } : {};
    const mine = map[CTX_BASE];
    if (mine && typeof mine.id === "string" && mine.id) INSTANCE = mine.id;
    map[CTX_BASE] = { id: INSTANCE, at: Date.now() };
    // Two contexts of one profile write this map at the same time and the
    // loser's entry is lost. That costs the loser a fresh id at its next start
    // -- never a shared one, since each writes only its own key with its own
    // uuid.
    const kept = {};
    for (const k of Object.keys(map).sort((a, b) => (map[b].at || 0) - (map[a].at || 0)).slice(0, INSTANCE_KEEP)) {
      kept[k] = map[k];
    }
    await browser.storage.local.set({ [INSTANCE_KEY]: kept });
  } catch (e) {}
})();
// The Safari profile this copy runs in, as a person named it (0.43). No
// WebExtension API tells a copy which profile it belongs to, and its windows
// carry no title, so the name is GIVEN -- on the Settings page, or through the
// hub's setProfile op -- and kept in storage.local, which is per profile. The
// hub uses it to route a call that says `profile: "..."` and to label each tab
// in claude_safari_tabs. Unnamed is the default and changes nothing.
const PROFILE_KEY = "profileName";
const PROFILE_MAX = 40;
const cleanProfileName = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, PROFILE_MAX);
let PROFILE = "";
// The first poll waits for this too: a poll sent before the name is read would
// park for 25s unnamed, and a call routed by profile in that window would be
// refused.
const profileReady = (async () => {
  try { PROFILE = cleanProfileName((await browser.storage.local.get(PROFILE_KEY))[PROFILE_KEY]); } catch (e) {}
})();
browser.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && ch[PROFILE_KEY]) PROFILE = cleanProfileName(ch[PROFILE_KEY].newValue);
});
const hubFetch = (path, opts = {}) => {
  // The version and the base URL ride along so the hub can tell a context an
  // update has superseded from the current one, and name it in a refusal the
  // way diag names it.
  const headers = { ...(opts.headers || {}), "x-claude-instance": INSTANCE };
  if (EXT_VERSION) headers["x-claude-version"] = EXT_VERSION;
  if (CTX_BASE) headers["x-claude-base"] = CTX_BASE;
  // URI-encoded: a header value is ASCII and a profile name need not be.
  if (PROFILE) headers["x-claude-profile"] = encodeURIComponent(PROFILE);
  const o = { ...opts, headers };
  if (hub.token) o.headers.authorization = "Bearer " + hub.token;
  return fetch(hub.url + path, o);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A long poll the hub parks for 25s, and then ABANDONED.
// Without a bound this loop has no way back from a fetch that never settles,
// and that is not hypothetical: measured 2026-09-16, two background pages sat
// silent for over 100 seconds while four sockets to the hub stayed ESTABLISHED,
// the hub reported no polling instance at all, and every queued tool call timed
// out. A poll that overruns the park time is a dead poll; drop it and start the
// next one.
// Under the hub's LIVE_MS (its PULL_HOLD_MS + 5s = 30s), deliberately: the
// extension has to abandon a wedged poll and re-park BEFORE the hub writes the
// instance off, or calls routed in that window are answered "stopped polling".
// The two constants are coupled across the two files; change them together.
const PULL_TIMEOUT_MS = 28000;
// A world-route probe's bound. Long enough for a busy page (2.2s blocks
// measured), short enough that a wedged one fails like the message route.
const WORLD_CALL_MS = 4000;
// The bound on the injection itself, and on the one re-probe that has to fail
// before a page is taken over (see ensureContent). Both are longer than the
// probes above: an injection does more work than a ping, and a takeover is
// destructive enough to be worth waiting for.
const INJECT_MS = 6000;
const CONFIRM_MS = 8000;
const INJECT_TIMED_OUT = Symbol("inject-timed-out");
const WORLD_TIMED_OUT = Symbol("world-call-timed-out");
// The content-script protocol version THIS build ships: content.js's ping
// answers with it on both routes. Keep the two in step -- it is how a page
// holding an older copy's script is recognised (see ensureContent). 7 (0.43)
// added the `job` and `upload` ops and contenteditable fill; a page still
// holding a 6 is re-injected, so those ops exist wherever a call lands.
const CONTENT_V = 7;
// An awaited eval (0.43). A promise cannot come back through
// tabs.executeScript, which returns the last expression's value without
// awaiting it, so content.js parks the promise under a job id and this page
// polls for it. The default wait is well under the hub's 90s call timeout,
// and the cap keeps it under, so an eval that overruns is reported by name
// rather than as the hub's generic "did not respond".
const EVAL_WAIT_MS = 30000;
const EVAL_WAIT_MAX_MS = 60000;
const EVAL_POLL_MS = 100;

// The content script's answer to a ping, or null: absent (Safari resolves a
// sendMessage nobody receives with undefined), another instance's, or a page
// too busy to answer within the bound.
async function pingTab(tabId, boundMs = 1500) {
  const ask = browser.tabs.sendMessage(tabId, { op: "ping" }).catch(() => undefined);
  const r = await Promise.race([ask, sleep(boundMs)]);
  return r && r.ok ? r : null;
}

// The toolbar click's hand-off: when this instance cannot reach the clicked
// page, ask the hub to have the instance that owns it toggle the panel there
// (the clicked tab is the active tab of the focused window in every
// instance's view). False when no instance owns the page, or the hub is down,
// and the caller injects as before.
async function relayToggle(url) {
  try {
    const r = await hubFetch("/relay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The url rides along so the copy that answers can check it is toggling
      // the page that was clicked. It may be "" -- Safari hides a tab's
      // address from a copy with no access to it, which is one of the cases
      // the relay exists for -- and then the check is skipped.
      body: JSON.stringify({ tool: "toggleActive", args: { url: url || "" } }),
      // A hub that accepts and never answers must not hang the click.
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return false;
    const b = await r.json();
    return !!(b && b.handled);
  } catch (e) {
    return false;
  }
}

// Default target: the active tab of the last focused window; a call may pin
// an explicit tabId instead (from claude_safari_tabs), or a windowId (that
// window's showing tab), or a profile (see profileTab).
async function targetTab(args) {
  if (args && args.tabId != null) {
    return browser.tabs.get(args.tabId);
  }
  if (args && typeof args.windowId === "number") {
    const [t] = await browser.tabs.query({ active: true, windowId: args.windowId });
    if (!t) throw new Error("window " + args.windowId + " has no showing tab");
    return t;
  }
  if (args && typeof args.profile === "string" && args.profile.trim()) return profileTab();
  const tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs.length) throw new Error("no active Safari tab");
  return tabs[0];
}

// A call the hub routed here BY PROFILE, naming no tab or window. The front
// tab of the last-focused window is not necessarily this profile's: on Safari
// 27 on 2026-09-15 every copy listed every profile's windows (a day later only
// its own -- see the bridge's mergeTabListings), so "active in the last-focused
// window" could be the owner's tab in another profile. The tab has to be one
// this copy can prove is its own, by its ping answering; with none, the caller
// is asked for an id rather than handed a guess.
async function profileTab() {
  const front = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  const showing = await browser.tabs.query({ active: true });
  const seen = new Set();
  for (const t of [...front, ...showing]) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (await pingTab(t.id)) return t;
  }
  throw new Error("no showing tab here is one this profile's copy of the extension can reach" +
    (PROFILE ? " (profile " + JSON.stringify(PROFILE) + ")" : "") +
    "; pass a tabId or windowId from claude_safari_tabs");
}

// THE WORLD ROUTE. tabs.sendMessage only reaches a content script that
// registered with THIS context's messaging channel, and a page's content world
// is shared by every context of this extension (one per Safari profile, plus
// any a bundle replaced under a running Safari left behind) -- so the script
// that ran first is often bound to someone else's channel. tabs.executeScript
// runs in that shared world itself, so it reaches whichever script is actually
// there. Measured 2026-09-16 on Safari 27: on a plain page opened seconds
// earlier by this very instance, sendMessage resolved undefined while
// executeScript read the script's own state out of the world.
//
// Returns the op's value, undefined when no script is published there, and
// throws what the op threw.
//
// FRAMES (0.43). content.js now runs in every frame (manifest all_frames), and
// each frame has its own window and so its own world. With no `frame` this is
// the top frame, as it always was: executeScript's default. A `frame` of
// { frameId } asks Safari for that one frame; { frameTag } -- what
// resolveFrameUrl turns a frameUrl into -- runs the code in every frame and
// lets exactly the one frame carrying that tag act. Safari gives this page no
// frame list without the webNavigation permission, which the extension does
// not ask for, so a frame is picked out from inside the frames themselves.
async function worldCall(tabId, msg, boundMs = WORLD_CALL_MS, frame = null) {
  const byTag = frame && typeof frame.frameTag === "string";
  const code =
    "(() => { var w = window.__claudeSafari;" +
    (byTag ? " if (window.__claudeSafariFrameTag !== " + JSON.stringify(frame.frameTag) + ") return { skip: true };" : "") +
    " if (!w || typeof w.run !== 'function') return { absent: true };" +
    " try { var v = w.run(" + JSON.stringify(msg) + "); return v === undefined ? { absent: true } : { value: v }; }" +
    " catch (e) { return { failed: String((e && e.message) || e) }; } })()";
  const details = { code };
  if (byTag) details.allFrames = true;
  else if (frame && typeof frame.frameId === "number") details.frameId = frame.frameId;
  // BOUNDED, like pingTab. executeScript runs on the page's main thread and
  // does not settle while that thread is blocked -- an undismissed alert(), a
  // long synchronous script -- and an unbounded probe would hang the toolbar
  // click with no panel and no badge, where the message route gave up in 1.5s.
  // A timeout reads as "nothing answered here", which is what the caller does
  // with it anyway.
  const r = await Promise.race([
    browser.tabs.executeScript(tabId, details),
    sleep(boundMs).then(() => WORLD_TIMED_OUT),
  ]);
  if (r === WORLD_TIMED_OUT) return undefined;
  const out = byTag
    ? (Array.isArray(r) ? r : [r]).find((x) => x && !x.skip)
    : (Array.isArray(r) ? r[0] : r);
  if (!out || out.absent) return undefined;
  if (out.failed) throw new Error(out.failed);
  return out.value;
}

// A frameUrl, resolved to the ONE frame it names, as a tag that frame keeps in
// its world. Two steps, because a match made while running the op would run it
// in every frame that matched: a page can embed any frame it likes, and one
// whose URL merely contains the caller's text (a fragment will do) would
// receive the fill value or the uploaded files meant for another. So every
// frame is first asked only for its URL and a tag it mints once, the match
// must be unique, and only then does worldCall run the op -- in the frame with
// that tag and no other.
async function resolveFrameUrl(tabId, frameUrl) {
  const code =
    "(() => { var t = window.__claudeSafariFrameTag ||" +
    " (window.__claudeSafariFrameTag = Math.random().toString(36).slice(2) + Date.now().toString(36));" +
    " return { href: String(location.href), tag: t }; })()";
  const r = await Promise.race([
    browser.tabs.executeScript(tabId, { code, allFrames: true }),
    sleep(WORLD_CALL_MS).then(() => WORLD_TIMED_OUT),
  ]);
  if (r === WORLD_TIMED_OUT) throw new Error("the page did not answer a frame probe within " + WORLD_CALL_MS + "ms");
  const all = (Array.isArray(r) ? r : [r]).filter((x) => x && typeof x.href === "string");
  const hits = all.filter((x) => x.href.indexOf(frameUrl) >= 0);
  if (hits.length === 1) return { frameTag: hits[0].tag };
  const list = all.map((x) => x.href).join(", ") || "none reachable";
  throw new Error(hits.length
    ? hits.length + " frames' URLs contain " + JSON.stringify(frameUrl) + "; give a longer frameUrl that names one (" + list + ")"
    : "no frame's URL contains " + JSON.stringify(frameUrl) + " (frames here: " + list + ")");
}

// A call's frame target, or null for the top frame.
function frameOf(args) {
  if (args && typeof args.frameUrl === "string" && args.frameUrl) return { frameUrl: args.frameUrl };
  if (args && typeof args.frameId === "number" && args.frameId !== 0) return { frameId: args.frameId };
  return null;
}

// One op in one frame. Subframes are reached ONLY through the world route:
// content.js registers no message listener there (see its TOP guard), because
// tabs.sendMessage without a frameId reaches every frame and the first answer
// wins -- a subframe's would stand in for the page's. A frame whose script is
// absent (it loaded before this build, or nothing has injected it) is injected
// once and asked again; the takeover ladder is for the top frame's panel and
// stays there.
async function askFrame(tabId, target, msg) {
  const frame = target.frameUrl ? await resolveFrameUrl(tabId, target.frameUrl) : target;
  let v = await worldCall(tabId, msg, WORLD_CALL_MS, frame);
  if (v !== undefined) return v;
  // undefined is "no script" OR "no answer within the bound", and only the
  // first may be retried: a busy frame may still run the op it was given, and
  // a retry would run a click or an upload twice.
  if (await worldCall(tabId, { op: "ping" }, WORLD_CALL_MS, frame).catch(() => undefined)) {
    throw new Error("the frame's content script did not answer op " + msg.op + " within " + WORLD_CALL_MS +
      "ms (a busy page?); not retried, since it may still run");
  }
  const inject = { file: "content.js" };
  if (frame.frameTag) inject.allFrames = true;
  else inject.frameId = frame.frameId;
  try {
    await Promise.race([browser.tabs.executeScript(tabId, inject), sleep(INJECT_MS)]);
  } catch (e) {
    throw new Error("cannot run in that frame: " + String((e && e.message) || e));
  }
  v = await worldCall(tabId, msg, WORLD_CALL_MS, frame);
  if (v === undefined) throw new Error("the content script did not answer in that frame (op " + msg.op + ")");
  return v;
}

// Every tool op that runs in the page goes through here: the top frame by the
// established ladder, a subframe by askFrame.
async function pageOp(tabId, args, msg) {
  const frame = frameOf(args);
  return frame ? askFrame(tabId, frame, msg) : askContent(tabId, msg);
}

// Clear the run-once guard so the next injection really runs. Only for a page
// whose script answers NEITHER route: it belongs to an extension context that
// no longer exists, or to a build too old to publish the world route.
async function takeOver(tabId) {
  try {
    await browser.tabs.executeScript(tabId, { code:
      "try { window.__claudeSafariContent = 'stale'; if (window.__claudeSafari) window.__claudeSafari.run = null; } catch (e) {}" });
  } catch (e) {}
}

// content.js may not be in a tab (page opened before the extension, or the
// site has no access grant) — and Safari resolves sendMessage to a missing
// receiver with UNDEFINED rather than throwing, so absence must be probed
// with a ping, then repaired by injecting content.js on demand. A toolbar
// click grants activeTab, so injection works on the clicked tab even before
// any site-wide permission.
//
// Returns { via, ping }: which route reached the page ("message" for this
// context's own channel, "world" for the shared content world) and the ping
// payload that proved it. The ping rides along because the caller needs it --
// `hidden` is what tells a toolbar click it came from Safari's Tab Overview --
// and running the ladder a second time just to ask again doubles every repair.
async function ensureContent(tabId) {
  // THE NEWEST SCRIPT IN THE PAGE WINS, not the first route that answers.
  // Measured 2026-09-16: with an older copy of the extension still running in
  // Safari, its content script answers the message channel (it registered
  // first) while this build's script sits in the same world -- and the old one
  // opened its own panel, without the fixes this version exists for (the host
  // hidden by the page's CSS again, the page left with our transition). Both
  // routes report the content-script protocol version, so prefer a current
  // one, and fall back to an old script rather than to nothing.
  const m = await pingTab(tabId);
  if (m && (m.v || 0) >= CONTENT_V) return { via: "message", ping: m };
  const w = await worldPing(tabId);
  if (w && (w.v || 0) >= CONTENT_V) return { via: "world", ping: w };
  // ONLY AN OLDER SCRIPT ANSWERS. Injecting this build over it is allowed to
  // work: a script old enough to publish no world route leaves world.run unset,
  // and the run-once guard in content.js only holds for a run that published
  // one. So the newest script really does end up serving the page, rather than
  // the page keeping an old build's panel -- the one without the fixes 0.40 and
  // 0.41 exist for. If the injection changes nothing, the old script is still
  // better than nothing.
  if (m || w) {
    try {
      await injectContent(tabId);
      const m2 = await pingTab(tabId, 3000);
      if (m2 && (m2.v || 0) >= CONTENT_V) return { via: "message", ping: m2 };
      const w2 = await worldPing(tabId);
      if (w2 && (w2.v || 0) >= CONTENT_V) return { via: "world", ping: w2 };
    } catch (e) {}
    return m ? { via: "message", ping: m } : { via: "world", ping: w };
  }
  await injectContent(tabId);
  let p = await pingTab(tabId, 3000);
  if (p) return { via: "message", ping: p };
  p = await worldPing(tabId);
  if (p) return { via: "world", ping: p };
  // A TAKEOVER NEEDS A SECOND FAILURE, not one timeout. It clears the run-once
  // guard and the next run's first act is to remove any panel host it finds
  // and put the page back -- so on a page that is merely busy (the probes
  // above are bounded, and a blocked main thread does not answer within a
  // bound) it would tear a working panel out from under the user, losing that
  // conversation's unsaved turns. Probe once more, with a longer bound, and
  // only take the page over if THAT fails too.
  p = await pingTab(tabId, 3000);
  if (p) return { via: "message", ping: p };
  p = await worldPing(tabId, CONFIRM_MS);
  if (p) return { via: "world", ping: p };
  // Something is in the page that answers neither route and blocks injection.
  // Take the page over and inject once more; the fresh run removes whatever
  // panel the unreachable one had left behind.
  await takeOver(tabId);
  await injectContent(tabId);
  p = await pingTab(tabId, 3000);
  if (p) return { via: "message", ping: p };
  p = await worldPing(tabId);
  if (p) return { via: "world", ping: p };
  throw new Error("content script did not answer after injection (Safari-internal or blocked page?)");
}

async function injectContent(tabId) {
  let done;
  try {
    // BOUNDED, for the reason the world probe is (see worldCall): an
    // injection also runs on the page's main thread and does not settle while
    // that thread is blocked, and the click that waits on it has no way back.
    done = await Promise.race([
      browser.tabs.executeScript(tabId, { file: "content.js" }).then(() => true),
      sleep(INJECT_MS).then(() => INJECT_TIMED_OUT),
    ]);
  } catch (e) {
    throw new Error(await explainNoInjection(tabId, e));
  }
  if (done === INJECT_TIMED_OUT) {
    throw new Error("this page has not let the extension run for " + Math.round(INJECT_MS / 1000) +
      "s: its main thread is blocked (an open alert() or confirm(), or a long script). " +
      "Dismiss it or reload the page, then click again.");
  }
}

// WHICH condition holds, rather than a list of the ones that might.
//
// Until 0.41 a failed injection named two ("Safari has not loaded this tab, or
// the site has no website-access grant") and left the user to guess. On
// 2026-09-16 it named both when NEITHER held: the page was open and loaded in
// front of the user, and Safari's own record for both profiles on this Mac
// granted the extension every site (GrantedPermissionOrigins "*://*/*", no
// revocations) -- while the copy of the extension that took the click had had
// its bundle replaced under the running Safari by two installs that morning.
// Safari's own wording distinguishes more than the message did, too: "This
// extension does not have access to this tab" is the access case, while "Could
// not execute script in tab" -- what the user was shown -- is not. So each
// condition is now CHECKED, in the order that can be answered with certainty,
// and Safari's own reason is still quoted at the end.
async function explainNoInjection(tabId, err) {
  const raw = String((err && err.message) || err);
  let tab = null;
  try { tab = await browser.tabs.get(tabId); } catch (e) {}
  const url = (tab && tab.url) || "";
  const scheme = (/^([a-z][a-z0-9+.-]*):/i.exec(url) || [])[1] || "";
  if (scheme && !/^https?$/i.test(scheme)) {
    return "cannot run in this tab: Safari does not let an extension run in " + scheme +
      ": pages, so the panel cannot open here (" + raw + ")";
  }
  if (!url) {
    // Safari hides a tab's address from an extension that has no access to it,
    // so an empty url IS an answer: this copy cannot reach the tab at all.
    return "cannot run in this tab: this copy of the extension cannot even see the tab's address, " +
      "which is what Safari shows for a tab it has no access to -- a Safari or file:// page, " +
      "a window belonging to another Safari profile, or a site whose access was revoked " +
      "(Settings > Safari > Extensions > Claude for Safari) (" + raw + ")";
  }
  let granted = null;
  try {
    granted = await browser.permissions.contains({ origins: [new URL(url).origin + "/*"] });
  } catch (e) {}
  if (granted === false) {
    return "cannot run in this tab: the extension has no website-access grant for " + url.split("/")[2] +
      " (Settings > Safari > Extensions > Claude for Safari > Allow on All Websites, " +
      "or the toolbar button's per-site menu) (" + raw + ")";
  }
  // Safari keeps running an extension context whose bundle has been replaced
  // on disk -- which is what installing a new build under a running Safari
  // does -- and then nothing that context asks Safari to inject exists any
  // more. Reading one of its own files back is the only probe for that from
  // here.
  let bundleOk = true;
  try {
    const r = await fetch(browser.runtime.getURL("content.js"));
    bundleOk = !!(r && r.ok);
  } catch (e) { bundleOk = false; }
  if (!bundleOk) {
    return "cannot run in this tab: this copy of the extension can no longer read its own files, " +
      "which is what a new build installed while Safari was running leaves behind -- " +
      "quit and reopen Safari (" + raw + ")";
  }
  if (tab && tab.status && tab.status !== "complete") {
    return "cannot run in this tab: Safari has not finished loading it (" + tab.status +
      "); open the tab and let it load, then click again (" + raw + ")";
  }
  // Everything checkable holds and Safari still refuses. Measured 2026-09-16 on
  // the page this whole round started from: a github pull request open since
  // 11:06, still live (AppleScript ran JavaScript in it, readyState complete,
  // 6h14m of page time), site granted, this copy's files intact -- and
  // tabs.executeScript answered "Could not execute script in tab", while every
  // other page in the same window and profile answered the world probe from
  // the same copy. The one thing that set it apart was its age: it was the only
  // page loaded BEFORE the two installs that replaced the extension under the
  // running Safari that day. A fresh tab of the very same URL was reachable at
  // once. So a page can outlive the copy of the extension that could reach it,
  // and the cheap repair is to reload that page.
  return "cannot run in this tab: the page is loaded and its site is granted, but Safari will not let " +
    "this copy of the extension into it -- a page that was already open when a new build was installed " +
    "keeps the copy it was loaded with. Reload the tab, or quit and reopen Safari (" + raw + ")";
}

// The world route's liveness probe, and the ping payload with it (hidden is
// what tells a toolbar click it came from Safari's Tab Overview).
async function worldPing(tabId, boundMs = WORLD_CALL_MS) {
  try {
    const r = await worldCall(tabId, { op: "ping" }, boundMs);
    return r && r.ok ? r : null;
  } catch (e) {
    return null;
  }
}

async function askContent(tabId, msg) {
  const { via } = await ensureContent(tabId);
  return sendVia(tabId, via, msg);
}

// One op down a route ensureContent has already established.
async function sendVia(tabId, via, msg) {
  if (via === "world") {
    const w = await worldCall(tabId, msg);
    if (w === undefined) throw new Error("content script gave no response for op " + msg.op);
    return w;
  }
  const r = await browser.tabs.sendMessage(tabId, msg);
  if (r !== undefined) return r;
  // The channel answered the ping and then stopped: its context was recycled
  // between the two calls. The world still holds the script.
  const w = await worldCall(tabId, msg);
  if (w === undefined) throw new Error("content script gave no response for op " + msg.op);
  return w;
}

// claude_safari_cookies_export reads signed-in cookies, HttpOnly ones included,
// so it is held to the hosts a local session export needs (google-photos-mcp's
// COOKIE_DOMAINS) and to a hub on this Mac: a remote hub (Heroku, iOS) would
// otherwise relay a Google login off the machine. Exact hosts only:
// getAll({domain}) also answers every subdomain (mail, accounts, ...).
const COOKIE_EXPORT_DOMAINS = ["google.com", "photos.google.com", "photos.fife.usercontent.google.com"];
const COOKIE_EXPORT_MAX = 200;
function hubIsLoopback() {
  try {
    const h = new URL(hub.url).hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
  } catch (e) {
    return false;
  }
}

const handlers = {
  async cookies_export(args) {
    const from = hub.url;
    if (!hubIsLoopback()) throw new Error("cookies_export: refused, this copy's hub is not on loopback");
    const asked = Array.isArray(args && args.domains) && args.domains.length ? args.domains.map(String) : COOKIE_EXPORT_DOMAINS;
    const want = [...new Set(asked)];
    const bad = want.filter((d) => !COOKIE_EXPORT_DOMAINS.includes(d));
    if (bad.length) throw new Error("cookies_export: " + bad.join(", ") + " is not exportable (allowed: " + COOKIE_EXPORT_DOMAINS.join(", ") + ")");
    const out = [];
    for (const domain of want) {
      for (const c of await browser.cookies.getAll({ domain })) {
        const raw = String(c.domain || "");
        if (raw.replace(/^\./, "").toLowerCase() !== domain) continue;
        // Host-only as Safari reports it; when it does not, the leading dot
        // is the cookie's own record of a Domain attribute.
        const hostOnly = typeof c.hostOnly === "boolean" ? c.hostOnly : !raw.startsWith(".");
        out.push({ domain: raw, hostOnly, path: c.path || "/", secure: !!c.secure,
          httpOnly: !!c.httpOnly, expirationDate: c.expirationDate, name: c.name, value: c.value });
      }
    }
    // The result is posted to hub.url as it is THEN; a hub setting changed
    // while the cookies were read must not redirect them.
    if (hub.url !== from) throw new Error("cookies_export: the hub setting changed during the export; nothing was sent");
    if (out.length > COOKIE_EXPORT_MAX) throw new Error("cookies_export: " + out.length + " cookies, more than " + COOKIE_EXPORT_MAX);
    return { userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "", profile: PROFILE || null, cookies: out };
  },

  async tabs(args) {
    const tabs = await browser.tabs.query({});
    // `owned` (this instance's ping is answered) is for the hub, which asks
    // for it (probe) to merge every profile's listing and strips it before a
    // caller sees the list. The panel's @-picker lists without it: no pings.
    const probe = !!(args && args.probe);
    const owned = probe ? await Promise.all(tabs.map((t) => pingTab(t.id).then((p) => !!p))) : null;
    return tabs.map((t, i) => ({
      tabId: t.id, windowId: t.windowId, active: t.active,
      url: t.url, title: t.title,
      // The tab's OWN icon, which Safari has already fetched. The panel used to
      // build a google.com/s2/favicons URL from each hostname instead, which
      // told a third party every host the user had open, every time the picker
      // was drawn. May be absent (a tab Safari has not loaded, a site with no
      // icon); the panel then draws no icon.
      favIconUrl: t.favIconUrl || "",
      ...(probe ? { owned: owned[i] } : {}),
    }));
  },

  // The hub's two routing probes (see INSTANCE). probeActive: which tab this
  // instance calls active, and whether it can reach it. toggleActive: toggle
  // the panel in the active tab if this instance owns it -- the receiving end
  // of another instance's relayed toolbar click.
  async probeActive() {
    const tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tabs.length) return { tabId: null, owned: false };
    return { tabId: tabs[0].id, owned: !!(await pingTab(tabs[0].id)) };
  },

  async toggleActive(args) {
    // A caller that names a tab gets that tab: an op that silently ignores an
    // argument it was given toggled a panel in a tab the caller never named
    // (measured 2026-09-18, a verification run through the hub). The relay
    // never names one, and keeps the active-tab contract below.
    const tabs = args && args.tabId != null
      ? [await browser.tabs.get(args.tabId)]
      : await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tabs.length || !tabs[0]) return { handled: false };
    // The relay is "toggle the page that was just clicked", and the only
    // handle every copy shares for it is the active tab of the focused window.
    // When the asking copy could see the url, it sends it, and a copy whose
    // active tab is a DIFFERENT page says no rather than opening a panel
    // somewhere the user did not click -- measured 2026-09-16, a relay from a
    // call that named a non-active tab opened the panel in another window's
    // active tab.
    const want = args && args.url;
    if (want && tabs[0].url && tabs[0].url !== want) return { handled: false };
    // Both routes, but NO injection and NO takeover, and the route that
    // answered is the one used: a relayed click is an offer ("can you reach
    // this page?"), and the instance that was clicked does its own repair when
    // every other one says no. Going through askContent here would run the
    // whole ladder and take a page over on another instance's behalf.
    const ping = await pingTab(tabs[0].id);
    const world = ping ? null : await worldPing(tabs[0].id);
    if (!ping && !world) return { handled: false };
    await sendVia(tabs[0].id, ping ? "message" : "world",
      { op: "togglePanel", withAllTabs: !!(ping || world).hidden });
    return { handled: true };
  },

  // The toolbar click itself, for a curl at the hub
  // (POST /call {"tool":"toolbar"}); not an MCP tool. Safari's toolbar button
  // cannot be clicked by any automation on this platform -- no AppleScript
  // class, no WebDriver, no WebExtension API -- so this is the only way to
  // exercise the path a user's click takes, and the path that has to work.
  async toolbar(args) {
    const tab = await targetTab(args);
    return toolbarClick(tab);
  },

  // One tab as this instance sees it, for a curl at the hub
  // (POST /call {"tool":"diag","args":{"tabId":N}}); not an MCP tool. Which
  // instance answered (its base URL names the profile's storage directory),
  // whether its ping is answered and how fast, and what tabs.executeScript can
  // see of the page's content world: the run-once state and whether the
  // extension API is present there. This is what "content script did not
  // answer after injection" could never say.
  async diag(args) {
    const tab = await targetTab(args);
    const t0 = Date.now();
    const ping = await pingTab(tab.id, 3000);
    const pingMs = Date.now() - t0;
    // The world route answers for a script bound to another context's channel,
    // which is exactly the case a failing ping cannot tell apart from "no
    // script here at all".
    const worldPingResult = await worldPing(tab.id);
    let world = null, worldError = null;
    try {
      const r = await browser.tabs.executeScript(tab.id, { code:
        "({ state: String(window.__claudeSafariContent), api: typeof browser, href: location.href, ready: document.readyState," +
        " run: !!(window.__claudeSafari && typeof window.__claudeSafari.run === 'function')," +
        " ctx: (window.__claudeSafari && window.__claudeSafari.ctx) || ''," +
        " gen: (window.__claudeSafari && window.__claudeSafari.gen) || 0," +
        " v: (window.__claudeSafari && window.__claudeSafari.v) || 0 })" });
      world = Array.isArray(r) ? r[0] : r;
    } catch (e) {
      worldError = String((e && e.message) || e);
    }
    // What the answering copy knows about ITSELF, which is what tells a
    // superseded context from the current one: the base URL Safari minted for
    // its registration, the build it runs, whether it can still read its own
    // files (a bundle replaced under a running Safari cannot), and whether the
    // tab's site is granted to it.
    let granted = null;
    try { granted = await browser.permissions.contains({ origins: [new URL(tab.url).origin + "/*"] }); } catch (e) {}
    let bundleOk = null;
    try { const r = await fetch(browser.runtime.getURL("content.js")); bundleOk = !!(r && r.ok); }
    catch (e) { bundleOk = false; }
    return { tabId: tab.id, url: tab.url, status: tab.status, instance: CTX_BASE, version: EXT_VERSION,
      granted, bundleOk, ping, pingMs, worldPing: worldPingResult, world, worldError };
  },

  async read(args) {
    const tab = await targetTab(args);
    const maxChars = (args && args.maxChars) || 120000;
    const frame = frameOf(args);
    // A frame has no fetch fallback: its URL is not the tab's, and a frame
    // that cannot be reached is an answer the caller should see.
    if (frame) return { tabId: tab.id, url: tab.url, title: tab.title, ...(await askFrame(tab.id, frame, { op: "read", maxChars })) };
    try {
      const page = await askContent(tab.id, { op: "read", maxChars });
      return { tabId: tab.id, url: tab.url, title: tab.title, ...page };
    } catch (e) {
      // FALLBACK for a tab content.js cannot run in (see ensureContent): fetch
      // the tab's URL from this page instead. Host permissions let the
      // background page fetch any http(s) URL, and the request carries the
      // profile's cookies, so a signed-in page comes back as the user sees it
      // in the markup. Not the rendered DOM — no script ran — but for an
      // article, a search page or a document it is the same words, and it
      // beats "couldn't read tab" on every @-mentioned tab that was merely
      // asleep (what the phone showed on 2026-09-02).
      let fetched;
      try {
        fetched = await fetchAsText(tab.url, maxChars);
      } catch (e2) {
        throw new Error(String((e && e.message) || e) + " — and fetching a copy failed too: " + String((e2 && e2.message) || e2));
      }
      return { tabId: tab.id, url: tab.url, title: tab.title || fetched.title, text: fetched.text,
        truncated: fetched.truncated, selection: "", links: [], via: "fetch" };
    }
  },

  async click(args) {
    const tab = await targetTab(args);
    return pageOp(tab.id, args, { op: "click", selector: args.selector, text: args.text });
  },

  async fill(args) {
    const tab = await targetTab(args);
    return pageOp(tab.id, args, { op: "fill", selector: args.selector, value: args.value });
  },

  // A returned promise is awaited: content.js hands back { pending: id } for
  // one (see EVAL_WAIT_MS), and the job is polled down the route the first
  // answer came by, so the ladder runs once rather than once per poll.
  async eval(args) {
    const tab = await targetTab(args);
    const frame = frameOf(args);
    const wait = Math.min(Math.max(Number(args.timeoutMs) || EVAL_WAIT_MS, 0), EVAL_WAIT_MAX_MS);
    let ask;
    if (frame) {
      ask = (msg) => askFrame(tab.id, frame, msg);
    } else {
      const { via } = await ensureContent(tab.id);
      ask = (msg) => sendVia(tab.id, via, msg);
    }
    let r = await ask({ op: "eval", code: args.code });
    const deadline = Date.now() + wait;
    while (r && r.pending) {
      if (Date.now() >= deadline) {
        throw new Error("eval: the returned promise did not settle within " + wait + "ms (raise timeoutMs, at most " + EVAL_WAIT_MAX_MS + ")");
      }
      await sleep(EVAL_POLL_MS);
      r = await ask({ op: "job", id: r.pending });
    }
    return r;
  },

  // Files for an <input type=file>, carried in the call as base64. The hub has
  // already checked and capped them (checkUpload); content.js builds the File
  // objects in the page, where DataTransfer is.
  async upload(args) {
    const tab = await targetTab(args);
    return pageOp(tab.id, args, { op: "upload", selector: args.selector, files: args.files });
  },

  // A NEW TAB OPENS IN THE BACKGROUND (0.43) unless the caller asks for
  // `active: true`, so an agent working in the owner's Safari never changes
  // which tab a window is showing. With no windowId it opens in the window of
  // this copy's active tab -- the owner's current window, since the hub
  // routes an unpinned call to the copy that owns the active tab -- named
  // explicitly rather than left to tabs.create, whose "current window" for a
  // background page is whatever Safari last called current.
  async navigate(args) {
    if (args.newTab) {
      const opts = { url: args.url, active: args.active === true };
      if (typeof args.windowId === "number") {
        opts.windowId = args.windowId;
      } else {
        // By profile: a window holding a tab this copy can prove is its own.
        const front = (typeof args.profile === "string" && args.profile.trim())
          ? await profileTab()
          : (await browser.tabs.query({ active: true, lastFocusedWindow: true }))[0];
        if (front && typeof front.windowId === "number") opts.windowId = front.windowId;
      }
      const t = await browser.tabs.create(opts);
      return { tabId: t.id, windowId: t.windowId, url: args.url, opened: "new tab", active: !!t.active };
    }
    const tab = await targetTab(args);
    await browser.tabs.update(tab.id, { url: args.url });
    return { tabId: tab.id, windowId: tab.windowId, url: args.url, opened: "current tab" };
  },

  // captureVisibleTab captures what a WINDOW shows, so a tab that is not the
  // one its window shows cannot be captured without switching to it -- which
  // is what this did unconditionally until 0.43, moving the owner's view
  // under them. Now a background tab is refused unless the caller forces it,
  // and a forced switch is put back after the capture.
  async screenshot(args) {
    const tab = await targetTab(args);
    let restore = null;
    if (!tab.active) {
      if (!args.force) {
        throw new Error("tab " + tab.id + " is not the tab its window is showing, and a screenshot can only capture " +
          "what a window shows: taking it would switch the window to it. Use claude_safari_read (text) or " +
          "claude_safari_eval (DOM, geometry) for a background tab; pass force: true only for a window nobody is looking at.");
      }
      const [prev] = await browser.tabs.query({ active: true, windowId: tab.windowId });
      restore = prev ? prev.id : null;
      await browser.tabs.update(tab.id, { active: true });
    }
    try {
      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      return { tabId: tab.id, dataUrl, switched: restore != null };
    } finally {
      if (restore != null && restore !== tab.id) {
        try { await browser.tabs.update(restore, { active: true }); } catch (e) {}
      }
    }
  },

  // Name this copy's profile (see PROFILE_KEY), for a curl at the hub
  // (POST /call {"tool":"setProfile","args":{"name":"Agent","windowId":N}});
  // not an MCP tool. An empty name clears it.
  async setProfile(args) {
    const name = cleanProfileName(args && args.name);
    if (name) await browser.storage.local.set({ [PROFILE_KEY]: name });
    else await browser.storage.local.remove(PROFILE_KEY);
    PROFILE = name;
    return { profile: name || null, instance: CTX_BASE };
  },
};

// A tab's page as text without running anything in it: fetch + parse +
// strip the non-content elements. `credentials: include` is what makes a
// signed-in page come back signed in.
async function fetchAsText(url, max) {
  if (!/^https?:/i.test(url || "")) throw new Error("not an http(s) page");
  const r = await fetch(url, { credentials: "include", headers: { accept: "text/html,*/*;q=0.5" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const doc = new DOMParser().parseFromString(await r.text(), "text/html");
  for (const el of doc.querySelectorAll("script,style,noscript,template,svg,iframe")) el.remove();
  const text = String((doc.body && (doc.body.innerText || doc.body.textContent)) || "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title: doc.title || "", text: text.slice(0, max), truncated: text.length > max };
}

async function handleCall(call) {
  // hasOwnProperty, not a bare lookup: handlers[call.tool] also resolves
  // Object.prototype members, so {"tool":"constructor"} used to run Object().
  const fn = Object.prototype.hasOwnProperty.call(handlers, call.tool) ? handlers[call.tool] : null;
  if (!fn) throw new Error("unknown tool: " + call.tool);
  return fn(call.args || {});
}

async function postResult(id, payload) {
  await hubFetch("/result", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, ...payload }),
  });
}

let hubUp = false;
// The toolbar badge, written only when it CHANGES: the poll loop runs
// continuously, and setBadgeText on every iteration would be a needless call
// per long-poll. The click handler writes the same badge for its own errors.
//
// The dedupe key is text AND title. On text alone a second "!" carrying a
// different reason was dropped, so the hover text kept naming the first problem
// after the hub had started failing for another one — the badge would say
// "unauthorized" while the hub was actually refusing the extension's version.
let pollBadgeKey = null;
function pollBadge(text, title) {
  const key = text + "\u0000" + (title || "");
  if (pollBadgeKey === key) return;
  pollBadgeKey = key;
  try {
    browser.browserAction.setBadgeText({ text });
    browser.browserAction.setTitle({ title: text ? (title || "Claude") : "Claude — open chat panel" });
  } catch (e) {}
}

async function loop() {
  // The first poll waits for the persisted instance id: polling under the
  // temporary one would take a slot the restored id then has to abandon.
  await instanceReady;
  await profileReady;
  for (;;) {
    try {
      // POST, not GET, since 0.35. The hub answers /pull to POST only because a
      // web page can reach any GET with <img>, <script> or a no-cors fetch and
      // send no Origin at all -- byte-identical to this extension's own fetch,
      // measured on Safari 27 -- while a cross-origin POST always carries the
      // page's Origin, which the hub rejects. Nothing is sent in the body.
      const r = await hubFetch("/pull", { method: "POST", signal: AbortSignal.timeout(PULL_TIMEOUT_MS) });
      hubUp = true;
      if (r.status === 200) {
        pollBadge("");
        const call = await r.json();
        try {
          const result = await handleCall(call);
          await postResult(call.id, { result });
        } catch (e) {
          await postResult(call.id, { error: String((e && e.message) || e) });
        }
      } else if (r.status === 204) {
        // Long-poll timeout with nothing queued: the healthy idle case. Loop
        // straight back in, and clear any badge a previous failure raised.
        pollBadge("");
      } else {
        // ANY other status is an answering hub that is refusing us, and this
        // loop has no natural pacing for that: /pull returns at once, so the
        // next iteration starts immediately. Measured in the persistent
        // background page: a 403 from a 0.35 hub polled by a 0.34 extension ran
        // at 619 requests per second until Safari was quit. A 401 (a token
        // configured on the hub but not in the gear) does the same. Back off
        // like an unreachable hub, and put the hub's own explanation on the
        // toolbar badge, which is the only in-chrome signal available here.
        hubUp = false;
        let why = "HTTP " + r.status;
        try {
          const body = await r.json();
          if (body && body.error) why = String(body.error);
        } catch (e) {}
        pollBadge("!", "Claude: the bridge refused this extension — " + why);
        await sleep(3000);
      }
    } catch (e) {
      hubUp = false;   // hub not running (it self-starts with the next Claude session)
      await sleep(3000);
    }
  }
}
loop();

// ── The chat panel (Claude-for-Chrome-style) ─────────────────────────────────
// Safari has no sidePanel API, so the toolbar button toggles a shadow-DOM
// panel injected by content.js. The panel's chat turns are relayed here
// (content scripts can't reach localhost) and POSTed to the hub's /chat,
// which runs the real `claude -p` with --resume for multi-turn memory.
// The toolbar click, as a named function so the hub can exercise this exact
// path for a test (POST /call {"tool":"toolbar"}): Safari's toolbar cannot be
// clicked programmatically, and the click path is the one that has to work.
async function toolbarClick(tab) {
  try {
    // ONE ladder for the whole click: it establishes the route and hands back
    // the ping that proved it. The hub is NOT in this path -- the panel must
    // open with the bridge down -- and the relay below is for a page NO copy
    // can reach from here, which is also the case it is least likely to help
    // with; it costs one hub round trip and is tried only once the local
    // routes have all failed.
    let via, ping;
    try {
      ({ via, ping } = await ensureContent(tab.id));
    } catch (e) {
      // ONLY for the tab that is actually active. A real toolbar click always
      // is, and the relay's receiving end has no other handle on the page (it
      // numbers tabs differently, so the clicked id means nothing to it). The
      // hub's `toolbar` op can name any tab, and relaying that one toggled the
      // panel in whatever the answering copy called active instead -- measured
      // 2026-09-16 against a non-active tab, which opened a panel in another
      // window.
      if (tab.active && await relayToggle(tab.url)) { pollBadge(""); return { relayed: true }; }
      throw e;                       // the local routes' reason is the honest one
    }
    // In Safari's Tab Overview the active page reports itself hidden — the
    // only overview signal an extension gets. A click from there means "chat
    // about all my tabs", so the panel opens with every tab attached.
    const r = await sendVia(tab.id, via, { op: "togglePanel", withAllTabs: !!(ping && ping.hidden) });
    pollBadge("");
    return r;
  } catch (e) {
    // Badge as the only in-chrome signal we have; the title carries the why.
    // Through pollBadge so the poll loop and the click handler share one idea
    // of what the badge currently says.
    pollBadge("!", "Claude: " + String((e && e.message) || e));
    throw e;
  }
}
// The promise is returned rather than dropped: Safari ignores it, and a test
// (and the hub's toolbar op) can await the click it just made.
browser.browserAction.onClicked.addListener((tab) => toolbarClick(tab).catch(() => {}));

browser.runtime.onMessage.addListener((msg) => {
  if (!msg) return undefined;
  if (msg.op === "status") return Promise.resolve({ hubUp });
  // The panel's @-mention picker and per-turn tab capture. Content scripts
  // can't use the tabs API, so both hop through here.
  if (msg.op === "tabsList") {
    return handlers.tabs().catch((e) => ({ error: String((e && e.message) || e) }));
  }
  if (msg.op === "readTab") {
    return handlers.read({ tabId: msg.tabId, maxChars: 30000 })
      .catch((e) => ({ error: String((e && e.message) || e) }));
  }
  // Dragging an image OFF a webpage carries a URL, not a file. The content
  // script can't reliably fetch it (page CSP/CORS applies there); this
  // background page has <all_urls> host permission, so it fetches and hands
  // back a data URL for the attachment chip.
  if (msg.op === "fetchImage") {
    return (async () => {
      const resp = await fetch(msg.url);
      const blob = await resp.blob();
      if (!/^image\//.test(blob.type)) return { error: "dropped link is not an image (" + (blob.type || "unknown type") + ")" };
      if (blob.size > 10e6) return { error: "dropped image is larger than 10 MB" };
      const dataUrl = await new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result);
        fr.onerror = () => rej(new Error("could not encode image"));
        fr.readAsDataURL(blob);
      });
      let name = "image";
      try { name = decodeURIComponent(new URL(msg.url).pathname.split("/").pop()) || "image"; } catch {}
      return { dataUrl, type: blob.type, name: name.slice(0, 80) };
    })().catch((e) => ({ error: String((e && e.message) || e) }));
  }
  if (msg.op === "chat") {
    return hubFetch("/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: msg.provider, prompt: msg.prompt, sessionId: msg.sessionId, page: msg.page,
        tabs: msg.tabs, attachments: msg.attachments, model: msg.model,
      }),
    })
      .then((r) => r.json())
      // The hub is a resident launchd agent (install.sh registers it from
      // launchd/com.ayushsharma.claude-safari-bridge.plist.template). The
      // bridge's stdio MCP mode also starts a hub on demand, but a panel turn
      // can happen with no Claude Code session running at all, so the agent is
      // what the panel depends on.
      .catch((e) => ({ error: "bridge unreachable — run: launchctl kickstart -k gui/$UID/com.ayushsharma.claude-safari-bridge  (" + (e && e.message) + ")" }));
  }
  // ── The gear's "Sites served as Chrome" pane ──
  // The panel lives in a content script, which cannot reach declarativeNet-
  // Request or scripting, so it hands the raw textarea text here and gets back
  // what was actually stored. Parsing and validation therefore have ONE home
  // (ua-chrome-sites.js), and the pane renders the normalised result rather
  // than its own idea of it.
  if (msg.op === "uaSitesGet") {
    return (async () => {
      let saved = null;
      try {
        const st = await browser.storage.local.get(UA_SITES_KEY);
        if (Array.isArray(st[UA_SITES_KEY])) saved = st[UA_SITES_KEY];
      } catch (e) {}
      return {
        sites: saved || UA_CHROME_SITES.slice(),
        defaults: UA_CHROME_SITES.slice(),
        usingDefaults: saved === null,
        status: uaStatus,
      };
    })();
  }
  if (msg.op === "uaSitesSet") {
    return (async () => {
      const { sites, rejected } = parseSiteList(msg.text);
      await browser.storage.local.set({ [UA_SITES_KEY]: sites });
      uaLastApplied = null;          // a save always re-applies, even if equal
      await applyUaSites();
      return { sites, rejected, defaults: UA_CHROME_SITES.slice(), usingDefaults: false, status: uaStatus };
    })().catch((e) => ({ error: String((e && e.message) || e) }));
  }
  if (msg.op === "uaSitesReset") {
    return (async () => {
      await browser.storage.local.remove(UA_SITES_KEY);
      uaLastApplied = null;
      const sites = await applyUaSites();
      return { sites, rejected: [], defaults: UA_CHROME_SITES.slice(), usingDefaults: true, status: uaStatus };
    })().catch((e) => ({ error: String((e && e.message) || e) }));
  }
  if (msg.op === "hubping") {
    return hubFetch("/health")
      .then((r) => r.json())
      .then((j) => ({ ok: !!j.ok, hub: hub.url === HUB_DEFAULT ? "local Mac" : hub.url,
        codexEnabled: !!(j.codexEnabled || (j.providers && j.providers.codex)) }))
      .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  }
  return undefined;
});

// ── Per-site Chrome user agent ─────────────────────────────────────────────
// Safari's default UA stays honest — leave Safari's own CustomUserAgent
// preference unset — and the Chrome spoof lives HERE, scoped to an effective
// site list: the user's own (browser.storage.local "uaChromeSites", edited in
// the panel's gear) or, when nothing is saved, the UA_CHROME_SITES default in
// ua-chrome-sites.js, whose header carries the inversion story and the
// measurements.
//
// TWO LAYERS, ONE LIST, BOTH APPLIED LIVE (0.36):
//
//   header    a declarativeNetRequest rule setting the Chrome User-Agent on
//             every request to the listed domains. These rules were ALWAYS
//             dynamic — this extension ships no static rule_resources — so the
//             2026-09-01 server-side echo that measured Safari 27 rewriting the
//             main_frame User-Agent was measuring a DYNAMIC rule. Rebuilding
//             them from a new list therefore changes nothing about that result.
//
//   navigator ua-consistency.js, webrtc-legacy-compat.js and media-autoplay-compat.js,
//             registered through
//             scripting.registerContentScripts with world "MAIN", document_start
//             and `matches` built from the same list.
//
// WHY registerContentScripts RATHER THAN A STATIC content_scripts ENTRY. The
// MAIN world has no extension APIs at all, and browser.storage has no
// synchronous read, so a statically injected document_start script cannot learn
// a runtime list in time — the page can read navigator.userAgent before any
// async answer arrives. Scoping the registration solves that by construction:
// the scripts run only where they are registered and carry no list of their
// own. The API is the constraint, and it is met here — per MDN's compat data
// the scripting namespace is Safari 15.4+ and "available for use in Manifest V2
// or later" (unlike Chrome, where it is MV3-only), with
// registerContentScripts and RegisteredContentScript.world both Safari 16.4+.
// This project already requires macOS 14, i.e. Safari 17+. If the API is
// missing anyway, the header layer still applies and uaScopeStatus records
// "scripting-unavailable" rather than failing silently.
//
// THE LAUNCH RACE remains, unchanged: neither layer can be relied on for pages
// loaded immediately after a cold Safari launch, so a listed site's first load
// can go out as honest Safari. That fails soft and visible (the site's own
// "unsupported browser" banner; a reload fixes it) instead of the old
// direction's invisible Cloudflare token poisoning — the accepted trade. The
// same is true right after a list change: a page already open keeps whatever it
// loaded with until it is reloaded.
//
// THE CHROME STRING IS NOT HARDCODED here: build-app.sh regenerates
// ua-chrome.js into the build copy of the extension from $SAFARI_USER_AGENT
// or the $SAFARI_UA_CACHE file, and the tracked ua-chrome.js is the committed
// default it falls back to.
const UA_SITES_KEY = "uaChromeSites";
const UA_SCRIPT_ID = "ua-chrome-main";
// ua-chrome-sites.js is deliberately NOT in this list: the registration's
// `matches` is the scope, so the site list no longer travels into web pages.
const UA_MAIN_WORLD_JS = ["ua-chrome.js", "ua-consistency.js", "webrtc-legacy-compat.js", "media-autoplay-compat.js"];

const uaApi = (typeof browser !== "undefined" ? browser : chrome);

// "Did it apply" must stay answerable after the fact; from the background
// page's console: browser.storage.local.get(["uaSpoofStatus","uaScopeStatus"]).
// (uaSpoofStatus replaces the exception-era uaExceptionStatus, removed here so
// a stale success can never be read as current.)
let uaStatus = { dnr: "pending", scope: "pending" };
function noteUaStatus(part, value) {
  uaStatus = { ...uaStatus, ...(part === "dnr" ? { dnr: value } : { scope: value }) };
  try {
    uaApi.storage.local.set({ uaSpoofStatus: uaStatus.dnr, uaScopeStatus: uaStatus.scope });
    uaApi.storage.local.remove("uaExceptionStatus");
  } catch (e) {}
}

// The effective list: the saved one when there is one, else the built-in
// default. A saved EMPTY array is a real answer — "spoof nothing" — and must
// not fall through to the default.
async function effectiveUaSites() {
  try {
    const st = await uaApi.storage.local.get(UA_SITES_KEY);
    const v = st && st[UA_SITES_KEY];
    if (Array.isArray(v)) return v.map(normaliseHost).filter(Boolean);
  } catch (e) {}
  return UA_CHROME_SITES.slice();
}

async function applyUaHeaderRule(sites) {
  const dnr = uaApi && uaApi.declarativeNetRequest;
  if (!dnr || !dnr.updateDynamicRules) return noteUaStatus("dnr", "dnr-unavailable");
  const ua = (typeof chromeUA === "function" && chromeUA()) || "";
  const rule = buildUaHeaderRule(sites, ua);
  try {
    // The sweep runs even when there is nothing to add: dynamic rules persist
    // across updates AND across a list change, so without it a domain the user
    // has just removed would keep the previous rule forever.
    await dnr.updateDynamicRules(rule
      ? { removeRuleIds: UA_RULE_SWEEP_IDS, addRules: [rule] }
      : { removeRuleIds: UA_RULE_SWEEP_IDS });
    noteUaStatus("dnr", rule ? "ok:" + sites.join(",") : (sites.length ? "no-chrome-ua" : "no-chrome-sites"));
  } catch (e) {
    noteUaStatus("dnr", "failed: " + String((e && e.message) || e));
  }
}

async function applyUaMainWorldScripts(sites) {
  const sc = uaApi && uaApi.scripting;
  if (!sc || !sc.registerContentScripts) return noteUaStatus("scope", "scripting-unavailable");
  // Unregister first, unconditionally: register() rejects an id that already
  // exists and update() rejects one that does not, and after a crash or an
  // update either state is possible. Unregistering an absent id throws, which
  // is why this is swallowed rather than checked.
  try { await sc.unregisterContentScripts({ ids: [UA_SCRIPT_ID] }); } catch (e) {}
  const matches = siteMatchPatterns(sites);
  if (!matches.length) return noteUaStatus("scope", "no-chrome-sites");
  try {
    await sc.registerContentScripts([{
      id: UA_SCRIPT_ID,
      js: UA_MAIN_WORLD_JS,
      matches,
      runAt: "document_start",
      allFrames: true,           // the shims must reach cross-origin iframes
      world: "MAIN",             // an isolated world's navigator is not the page's
      // The background page re-registers from storage at every start, so a
      // registration persisted from an older list would only ever be stale.
      persistAcrossSessions: false,
    }]);
    noteUaStatus("scope", "ok:" + sites.join(","));
  } catch (e) {
    noteUaStatus("scope", "failed: " + String((e && e.message) || e));
  }
}

// Applying is idempotent, and both a direct save and the storage listener call
// it; the key guard keeps the second call from churning a registration.
//
// TWO THINGS THE OBVIOUS VERSION GETS WRONG, both fixed here. (1) Recording the
// key BEFORE doing the work makes a transient failure permanent: if
// updateDynamicRules rejects once, the guard says "already applied" from then
// on and nothing retries until the user opens the gear and saves again. The key
// is therefore recorded only when BOTH layers came back without a "failed:"
// status, and cleared otherwise so the next trigger really re-applies.
// (2) These are async and can be triggered twice in a row (a save writes
// storage AND calls this, so the listener fires too): two applies for different
// lists could interleave and leave the rule from one list beside the
// registration from the other. Every call therefore goes through one in-flight
// chain, so they run strictly in order.
let uaLastApplied = null;
let uaApplyChain = Promise.resolve();

async function applyUaSitesNow() {
  let sites = [];
  try {
    sites = await effectiveUaSites();
    const key = JSON.stringify(sites);
    if (key === uaLastApplied) return sites;
    await applyUaHeaderRule(sites);
    await applyUaMainWorldScripts(sites);
    const failed = String(uaStatus.dnr).startsWith("failed:") ||
      String(uaStatus.scope).startsWith("failed:");
    uaLastApplied = failed ? null : key;
  } catch (e) {
    uaLastApplied = null;
    noteUaStatus("dnr", "failed: " + String((e && e.message) || e));
  }
  return sites;
}

function applyUaSites() {
  // Both slots run the same work: the next apply must happen whether or not the
  // previous one settled cleanly, and a rejected chain would otherwise stall
  // every later call.
  const run = () => applyUaSitesNow();
  uaApplyChain = uaApplyChain.then(run, run);
  return uaApplyChain;
}

uaApi.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && ch[UA_SITES_KEY]) applyUaSites();
});
applyUaSites();

// NOTE — Sec-CH-UA headers are NOT set here, and cannot be.
// Real Chrome sends sec-ch-ua / -mobile / -platform on every request; Safari
// sends none, so a Chrome user agent is permanently header-inconsistent. The
// obvious fix (declarativeNetRequest modifyHeaders) was implemented and Safari
// rejected it outright at rule-install time:
//   "Rule with id 9001 is invalid. The header `sec-ch-ua` is not recognized."
// Safari allowlists which headers an extension may modify and the client
// hints are not on it. Blocking webRequest is likewise unavailable. That
// permanent inconsistency (together with the TLS/JA3 and HTTP/2 fingerprints,
// which always say Safari) is one of the reasons the spoof is confined to the
// few sites that demand it instead of being global. Leaving this comment so
// the attempt is not repeated.

