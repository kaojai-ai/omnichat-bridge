import { accountPaused, personalSessionStorage } from "./line-personal-storage.js";

const minute = 60_000;

// Never pass the credential record to a page, log, or diagnostic store.
async function savedSession(scope) {
  const storage = await personalSessionStorage(scope);
  return {
    owner: await storage.get("recoveryAccount"),
    paused: Boolean(await storage.get("paused")),
    signedIn: Boolean(await storage.get("authToken")),
  };
}

export function recoveryDecision({ saved, pages, beat, now }) {
  if (saved.paused) return "paused";
  if (!saved.signedIn) return "login_required";
  if (!pages.length) return "missing";
  if (pages.length !== 1) return "multiple_tabs";
  if (!beat || beat.tab !== pages[0].tabId || now - beat.at > 100_000) return "silent";
  if (beat.blocked) return "attention";
  // Give the first retry a full long poll, including backoff. The original
  // failure time survives retries, so repeated failures cannot extend this.
  if (beat.stalledSince) return now - beat.stalledSince < 220_000 ? "working" : "stale";
  // A 180s long poll may have finished since the latest 20s heartbeat.
  // Judge poll age when sampled. Heartbeat silence is checked separately.
  if (beat.poll && beat.at - beat.poll <= 195_000) {
    return beat.capture?.backlog ? "catching_up" : "healthy";
  }
  // 180s sync plus the SDK's 30s identity check and scheduling margin.
  // Idle is independent of the last completed poll and never advances it.
  if (beat.senderVerifiedAt && !beat.capture?.backlog && now - beat.senderVerifiedAt < 220_000) {
    return beat.idleVerified ? "idle" : "working";
  }
  if (now - beat.started < 195_000) return "working";
  // A single slow media page gets bounded grace. Retries cannot renew it.
  if (beat.preparingSince && now - beat.preparingSince < 600_000 &&
      now - beat.progress < 195_000) return "working";
  return "stale";
}

// Called by the existing serialized provider alarm, also on browser startup.
export async function monitorPersonal(accounts, log, enabled, read = savedSession, paused = accountPaused) {
  if (!accounts.length) return;
  const setup = await read("setup");
  for (const account of accounts) {
    const id = account.provider_account_id;
    const scoped = await read(id);
    // Before 1.0.29 setup sessions lacked an owner. Only infer the setup
    // page for a single account. The client still verifies the LINE profile.
    const useSetup = !scoped.signedIn && (setup.owner === id ||
      (!setup.owner && accounts.length === 1 && (setup.signedIn || setup.paused)));
    const scope = useSetup ? "setup" : id;
    const selected = useSetup ? setup : scoped;
    const saved = { ...selected, paused: await paused(id) ||
      (!setup.owner && accounts.length === 1 && setup.paused) };
    const url = chrome.runtime.getURL("line-personal.html");
    const target = useSetup ? url : url + "?account=" + encodeURIComponent(id);
    const find = async () => (await chrome.runtime.getContexts({ contextTypes: ["TAB"] }))
      .filter(page => page.documentUrl?.split("#")[0] === target);
    const pages = await find();
    const key = "personalWatch:" + scope;
    const heartbeat = "personalBeat:" + scope;
    const data = await chrome.storage.session.get([key, heartbeat]);
    const beat = data[heartbeat];
    const prior = data[key] ?? {};
    const now = Date.now();
    const state = recoveryDecision({ saved, pages, beat, now });
    const changed = state !== prior.state;
    const incident = {
      state, since: changed ? now : prior.since,
      trace: beat?.trace || prior.trace || crypto.randomUUID(),
      attempts: prior.attempts || 0, next: prior.next || 0, reported: prior.reported,
    };
    const report = async (event, level) => {
      await log(level, "provider", "personal_" + event, "LINE Personal recovery: " + event, {
        provider: "line_personal", provider_account_id: id, request_id: incident.trace,
        previous: prior.state || "initial", attempts: incident.attempts,
        elapsed_ms: now - incident.since, tab_count: pages.length,
        poll_age_ms: beat?.poll ? now - beat.poll : null,
        stalled_ms: beat?.stalledSince ? now - beat.stalledSince : null,
        batch_size: beat?.capture?.count, capture_ms: beat?.capture?.duration, pending_at_capture: beat?.capture?.pending,
        capture_age_ms: beat?.capture?.newest ? now - beat.capture.newest : null,
      });
      incident.reported = now;
    };
    const settled = ["healthy", "catching_up", "idle", "paused"].includes(state);
    const due = state !== "paused" && now - incident.reported >= (settled ? 5 : 15) * minute;
    if (changed || due) {
      await report(state, settled || state === "working" ? "info" : "warn");
    }
    const repair = state === "missing" || state === "stale" ||
      (state === "silent" && now - incident.since >= 4 * minute);
    if (repair && now >= incident.next && await enabled(id)) {
      const current = await read(scope);
      const latest = await find();
      const isPaused = await paused(id);
      const latestBeat = (await chrome.storage.session.get(heartbeat))[heartbeat];
      if (recoveryDecision({ saved, pages: latest, beat: latestBeat, now: Date.now() }) === state &&
          !isPaused && !(useSetup && !current.owner && current.paused) &&
          current.signedIn && current.owner === saved.owner &&
          (state === "missing" ? !latest.length :
            latest.length === 1 && latest[0].documentId === pages[0].documentId)) {
        incident.attempts++;
        incident.next = now + Math.min(30, 2 ** (incident.attempts - 1)) * minute;
        try {
          if (state === "missing") await chrome.tabs.create({ url: target, active: false });
          else await chrome.tabs.reload(latest[0].tabId);
          await report(state === "missing" ? "opened" : "reload_requested", "warn");
        } catch {
          await report("repair_failed", "error");
        }
      }
    }
    if (!settled || changed || due) {
      await chrome.storage.session.set({ [key]: settled ? { state, reported: incident.reported } : incident });
    }
  }
}
