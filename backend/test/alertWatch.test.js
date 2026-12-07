// backend/src/alertWatch.js (§5.134 step 4): crash alerts that keep Node's exit 1, the dedupe, the retried-failure
// ladder and safeError; then the real webhook route with Monday, RingCentral and Redis stubbed (test/portal-app.js),
// checking that a failed intake text now alerts, once per item, with the item id and no patient data.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

// Record every alert instead of posting it: patched before alertWatch.js (loaded by index.js) reads it.
const alerts = require("../src/alerts.js");
const sent = [];
alerts.postAlert = async (a) => { sent.push(a); return true; };

const { safeError, onceEvery, retriedFailures, missingSettings, REQUIRED_SETTINGS, installCrashAlerts } = require("../src/alertWatch.js");
const P = require("./portal-app");

test("a crash alerts once, then exits 1 as Node would", async () => {
  const got = []; const exits = []; const proc = new EventEmitter();
  installCrashAlerts({ send: async (a) => { got.push(a); }, exit: (c) => exits.push(c), proc, timeoutMs: 50 });
  proc.emit("uncaughtException", new Error("boom"));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(exits, [1]);
  assert.equal(got[0].kind, "process-crashed");
  proc.emit("unhandledRejection", new Error("again"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got.length, 1);
});

test("helpers: onceEvery, retriedFailures, missingSettings, safeError", () => {
  let t = 0;
  const once = onceEvery(1000, () => t);
  assert.equal(once("a"), true); assert.equal(once("a"), false); t = 1000; assert.equal(once("a"), true);
  const r = retriedFailures({ errorAfter: 3, now: () => 0 });
  assert.deepEqual([r.failed("k"), r.failed("k"), r.failed("k"), r.failed("k")], ["warn", null, "error", null]);
  assert.equal(r.succeeded("k"), true);
  const all = Object.fromEntries(REQUIRED_SETTINGS.map((k) => [k, "x"]));
  assert.deepEqual(missingSettings({ ...all, RC_JWT: "" }), ["RC_JWT"]);
  const s = safeError("x a@b.co (212) 555-0142 item 9000000001");
  assert.ok(!/b\.co|555/.test(s)); assert.match(s, /9000000001/);
});

const { BOARDS, PATIENT_UID_COLUMNS, REFERRAL_SOURCE_COLUMN, PHONE_COLUMN } = P.config;
const ME = BOARDS.MEDICAL_EVAL;
function addPatient(id, phone = "(212) 555-0142") {
  P.items.set(String(id), {
    id: String(id), name: "Pat Example", board: { id: ME }, group: { id: "topics", title: "Evaluate" },
    column_values: [
      { id: PHONE_COLUMN, text: phone, value: null },
      { id: REFERRAL_SOURCE_COLUMN, text: "Patient", value: null },
      { id: PATIENT_UID_COLUMNS[ME], text: "", value: null },
    ],
  });
}
const arrive = (id) => P.webhook({ type: "create_pulse", boardId: Number(ME), pulseId: Number(id) });
const settle = () => new Promise((r) => setTimeout(r, 20));

before(P.start);
after(P.stop);
beforeEach(() => { P.reset(); sent.length = 0; });

test("an intake text RingCentral refuses alerts once per item, with the item id and no patient data", async () => {
  addPatient(9000000101);
  P.setSmsResult({ sent: false, reason: "RingCentral 503 for +12125550142" });
  const res = await arrive(9000000101);
  assert.equal(res.status, 200, "Monday is answered exactly as before");
  await settle();
  const a = sent.filter((x) => x.kind === "intake-text-not-sent");
  assert.equal(a.length, 1);
  assert.equal(a[0].level, "warn");
  assert.deepEqual(a[0].ids, { item: 9000000101 });
  const text = JSON.stringify(a[0]);
  assert.ok(!/Pat Example|555/.test(text), text);
  await arrive(9000000101);
  await settle();
  assert.equal(sent.filter((x) => x.kind === "intake-text-not-sent").length, 1, "once per item a day");
});

test("texts switched off on purpose never alert", async () => {
  addPatient(9000000102);
  P.setSmsResult({ sent: false, reason: "production_sms_disabled" });
  await arrive(9000000102);
  await settle();
  assert.equal(sent.filter((x) => x.kind === "intake-text-not-sent").length, 0);
});

test("a patient with no phone is a suppressed-text warning", async () => {
  addPatient(9000000103, "");
  await arrive(9000000103);
  await settle();
  const a = sent.filter((x) => x.kind === "intake-text-suppressed");
  assert.equal(a.length, 1);
  assert.deepEqual(a[0].ids, { item: 9000000103 });
});
