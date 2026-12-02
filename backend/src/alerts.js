/**
 * Every ntfy push this service sends goes out in the one alert format (§5.134 step 2 in command-center-test):
 * title "<svc>: <what failed>", tags lvl- / svc- / kind-, priority from the level, Impact / Check / detail / Ids
 * lines and a Runbook link to docs/alerts.md#<kind>. Built by alertFormat.js (a port of the reference).
 *
 * NTFY_URL (or NTFY_BASE) and NTFY_TOPIC are Railway variables; with either unset nothing is sent. The topic is a
 * secret and is never logged. Nothing here throws into a caller. No patient data: name rows by Monday item id.
 */
const { formatAlert, asciiHeader } = require("./alertFormat");

/** The Railway service name (Railway sets RAILWAY_SERVICE_NAME) and the repo whose docs/alerts.md is the runbook. */
const DEFAULT_SVC = "patient-intake-texts-backend";
const REPO = "medically-modern-portal";

function svcName(env = process.env) {
  return String(env.RAILWAY_SERVICE_NAME || DEFAULT_SVC);
}

function ntfyTarget(env = process.env) {
  const base = String(env.NTFY_URL || env.NTFY_BASE || "").replace(/\/+$/, "");
  const topic = String(env.NTFY_TOPIC || "");
  return base && topic ? `${base}/${encodeURIComponent(topic)}` : "";
}

/** The headers and body for one alert: `{ kind, level, what, impact, check, detail, ids, click, tags }`. */
function alertRequest(alert = {}, env = process.env) {
  const a = formatAlert({ ...alert, svc: svcName(env), repo: REPO });
  const headers = { Title: asciiHeader(a.title), Priority: String(a.priority), Tags: asciiHeader(a.tags.join(",")) };
  if (a.click) headers.Click = a.click;
  return { headers, body: a.message };
}

/** Send one alert; throws on a failed push (for callers that log it themselves). Returns false when ntfy isn't set. */
async function sendAlert(alert, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const url = ntfyTarget(env);
  if (!url) return false;
  const { headers, body } = alertRequest(alert, env);
  const res = await fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
  return true;
}

/** Send one alert. Never throws; a failure is logged. Returns whether it went out. */
async function postAlert(alert, { env = process.env, fetchImpl = globalThis.fetch, log = console.error } = {}) {
  try {
    return await sendAlert(alert, { env, fetchImpl });
  } catch (e) {
    try { log(`[alerts] ntfy push failed: ${e && e.message}`); } catch { /* never throw */ }
    return false;
  }
}

/**
 * The Friday forward (fridayForward.js, shared byte for byte, not edited here) calls its alert as
 * `alert(title, body, level)` (or `alert(title, body, "full" | "dead" | "auth")`); its three alerts are told apart by their titles.
 */
const FRIDAY_FORWARD_KINDS = {
  "friday-forward-full": {
    match: /queue is full/i,
    impact: "Changes Monday accepted from this service were dropped from the queue to Friday; Monday has them, Friday's copy misses them until its Monday load picks them up.",
    check: "GET /health (friday: queued, dropped) and whether the friday service answers",
  },
  "friday-forward-dead": {
    match: /gave up/i,
    impact: "One change Monday accepted is missing on Friday's copy of the board until Friday's board check and Monday load repair it. Monday is fine.",
    check: "GET /health (friday) for the error, then the friday service's logs",
  },
  "friday-forward-auth": {
    match: /refused this service's key/i,
    impact: "No change from this service reaches Friday until the key is fixed; the forward waits and retries. Monday is fine.",
    check: "FRIDAY_API_KEY on this Railway service (Josh's to change)",
  },
};

function fridayForwardKind(title) {
  for (const [kind, k] of Object.entries(FRIDAY_FORWARD_KINDS)) if (k.match.test(String(title || ""))) return kind;
  return "friday-forward-problem";
}

/** The `alert` to pass to createFridayForward: null when ntfy isn't set (exactly as its built-in alert). */
function fridayForwardAlert({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (!ntfyTarget(env)) return null;
  // Some copies of the module pass the level ("error" | "warn" | "info") third, others its own kind ("full" | "dead" | "auth").
  return async (title, body, third = "warn") => {
    const kind = fridayForwardKind(title);
    const level = ["error", "warn", "info"].includes(third) ? third : kind === "friday-forward-full" ? "warn" : "error";
    const k = FRIDAY_FORWARD_KINDS[kind] || {
      impact: "Friday's copy of the board may miss changes from this service; Monday is fine.",
      check: "GET /health (friday)",
    };
    const item = /\bitem (\d+)/.exec(String(body || ""));
    // Throws on a failed push, so the forward logs "[friday-forward] alert failed" as it always has.
    await sendAlert({
      // The forward prefixes its own `service` name, which may differ from the Railway name; the format adds the latter.
      kind, level, what: String(title || "").replace(/^[A-Za-z0-9_-]+:\s+/, ""), impact: k.impact, check: k.check, detail: String(body || "").slice(0, 2000),
      ids: item ? { item: item[1] } : undefined, tags: ["warning"],
    }, { env, fetchImpl });
  };
}

module.exports = { DEFAULT_SVC, REPO, svcName, ntfyTarget, alertRequest, sendAlert, postAlert, FRIDAY_FORWARD_KINDS, fridayForwardKind, fridayForwardAlert };
