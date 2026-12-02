// §5.134 step 2: every push this service sends goes out in the one alert format, and every kind has a runbook entry.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");
const alerts = require("../src/alerts.js");

const ENV = { NTFY_URL: "https://ntfy.test/", NTFY_TOPIC: "topic-under-test" };
function stubFetch() {
  const sent = [];
  const fetchImpl = async (url, opts) => { sent.push({ url, ...opts }); return { ok: true, status: 200 }; };
  return { sent, fetchImpl };
}
function assertFormatted(push, { kind, level }) {
  const tags = push.headers.Tags.split(",");
  assert.deepEqual(tags.slice(0, 3), [`lvl-${level}`, `svc-${alerts.DEFAULT_SVC}`, `kind-${kind}`]);
  assert.equal(push.headers.Priority, String({ error: 5, warn: 4, info: 2 }[level]));
  assert.ok(push.headers.Title.startsWith(`${alerts.DEFAULT_SVC}: `), push.headers.Title);
  assert.match(push.headers.Title, /^[\x00-\xff]*$/);
  assert.ok(push.body.endsWith(`Runbook: https://github.com/medically-modern/${alerts.REPO}/blob/main/docs/alerts.md#${kind}`), push.body);
  assert.ok(push.body.includes("Impact: ") && push.body.includes("Check: "));
  assert.ok(push.headers.Click.startsWith("https://"));
}

test("postAlert sends the format (three tags, priority from the level, runbook line)", async () => {
  const { sent, fetchImpl } = stubFetch();
  const ok = await alerts.postAlert({ kind: "friday-forward-dead", level: "error", what: "x — y", impact: "i", check: "c", detail: "d", ids: { item: 1 } }, { env: ENV, fetchImpl });
  assert.equal(ok, true);
  assert.equal(sent[0].url, "https://ntfy.test/topic-under-test");
  assertFormatted(sent[0], { kind: "friday-forward-dead", level: "error" });
  assert.equal(sent[0].headers.Title, `${alerts.DEFAULT_SVC}: x - y`);
});

test("postAlert never throws and sends nothing without ntfy settings", async () => {
  const { sent, fetchImpl } = stubFetch();
  assert.equal(await alerts.postAlert({ kind: "friday-forward-dead" }, { env: {}, fetchImpl }), false);
  assert.equal(sent.length, 0);
  const boom = async () => { throw new Error("down"); };
  assert.equal(await alerts.postAlert({ kind: "friday-forward-dead" }, { env: ENV, fetchImpl: boom, log: () => {} }), false);
  const bad = async () => ({ ok: false, status: 500 });
  assert.equal(await alerts.postAlert({ kind: "friday-forward-dead" }, { env: ENV, fetchImpl: bad, log: () => {} }), false);
});

test("the svc is RAILWAY_SERVICE_NAME when Railway sets it", () => {
  const r = alerts.alertRequest({ kind: "friday-forward-dead", level: "warn", what: "w" }, { RAILWAY_SERVICE_NAME: "other-svc" });
  assert.ok(r.headers.Tags.includes("svc-other-svc"));
  assert.equal(r.headers.Title, "other-svc: w");
});

test("the Friday forward's three alerts go out in the format, each with its kind", async () => {
  const { createFridayForward } = require("../src/fridayForward.js");
  const { sent, fetchImpl } = stubFetch();
  const push = alerts.fridayForwardAlert({ env: ENV, fetchImpl });
  assert.equal(alerts.fridayForwardAlert({ env: {}, fetchImpl }), null);
  assert.equal(typeof createFridayForward, "function");
  await push(`${alerts.DEFAULT_SVC}: the Friday forward's queue is full`, "5 rows waiting", "warn");
  await push(`${alerts.DEFAULT_SVC}: a Friday forward gave up`, "write #3 for item 123 after 6 tries: HTTP 500", "error");
  await push(`${alerts.DEFAULT_SVC}: Friday refused this service's key`, "HTTP 401", "error");
  assertFormatted(sent[0], { kind: "friday-forward-full", level: "warn" });
  assertFormatted(sent[1], { kind: "friday-forward-dead", level: "error" });
  assertFormatted(sent[2], { kind: "friday-forward-auth", level: "error" });
  assert.ok(sent[1].body.includes("Ids: item 123"));
  assert.equal(sent[1].headers.Title, `${alerts.DEFAULT_SVC}: a Friday forward gave up`);
  await assert.rejects(alerts.fridayForwardAlert({ env: ENV, fetchImpl: async () => ({ ok: false, status: 503 }) })("t", "b", "warn"));
});

function sourceFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", "test", "tests", "docs"].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(c|m)?js$/.test(e.name) && !/^(fridayForward|fridayShadow|alertFormat)\.js$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

test("every alert kind used in the code has a ## heading in docs/alerts.md", () => {
  const runbook = fs.readFileSync(path.join(ROOT, "docs", "alerts.md"), "utf8");
  const headings = new Set([...runbook.matchAll(/^## ([a-z0-9-]+)\s*$/gm)].map((m) => m[1]));
  const kinds = new Set([...Object.keys(alerts.FRIDAY_FORWARD_KINDS), "friday-forward-problem"]);
  for (const f of sourceFiles(path.join(ROOT, "backend/src"))) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/\bkind:\s*["']([a-z0-9][a-z0-9-]{1,39})["']/g)) kinds.add(m[1]);
  }
  const missing = [...kinds].filter((k) => !headings.has(k));
  assert.deepEqual(missing, []);
});
