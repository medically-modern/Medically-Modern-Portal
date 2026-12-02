// A patient whose Subscription record exists has finished onboarding, and the
// tracking page must say so. Until 2026-12-02 it said "Referral Received": the
// Subscription create webhook pointed the patient's link at the Subscription
// item without caching a stage for it, so every later visit missed the cache,
// and the Monday fallback found no Stage Advancer on that board and returned
// no stage, which the page draws as its first step. (A real case: a patient
// whose order shipped saw the very beginning from the moment her Subscription
// record was made.) Same harness as tracker-stage.test.js.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const P = require("./portal-app");

const { BOARDS, PATIENT_UID_COLUMNS, PHONE_COLUMN_SUBSCRIPTION } = P.config;
const SUB = BOARDS.SUBSCRIPTION;
const UID = "0a1b2c3d-0000-4000-8000-0000000005b1";

function addSubscriber(id, { uid = UID } = {}) {
  P.items.set(String(id), {
    id: String(id), name: "Pat Example", board: { id: SUB }, group: { id: "topics", title: "Subscriptions" },
    column_values: [
      { id: PHONE_COLUMN_SUBSCRIPTION, text: "(212) 555-0144", value: null },
      { id: PATIENT_UID_COLUMNS[SUB], text: uid, value: null }
    ]
  });
}
const tracker = (uid = UID) => P.request("GET", `/api/status/uid/${uid}`);

before(P.start);
after(P.stop);
beforeEach(P.reset);

test("once the Subscription record is created, the tracking page reads You're All Set!, not Referral Received", async () => {
  addSubscriber(9200000001);
  const hook = await P.webhook({ type: "create_pulse", boardId: Number(SUB), pulseId: 9200000001 });
  assert.equal(hook.status, 200);
  const res = await tracker();
  assert.equal(res.status, 200);
  assert.equal(res.body.stage.code, "3C");
  assert.equal(res.body.stage.label, "You're All Set!");
  assert.equal(res.body.stage.visible, true);
});

test("a link that resolves to a Subscription record with nothing cached (every subscriber before the fix) also reads You're All Set!", async () => {
  addSubscriber(9200000002);
  const res = await tracker();
  assert.equal(res.status, 200);
  assert.ok(res.body.stage, "a stage, never null: null is drawn as Referral Received");
  assert.equal(res.body.stage.code, "3C");
  // ...and it is cached, so the next visit is a cache hit with the same answer.
  const again = await tracker();
  assert.equal(again.body.stage.code, "3C");
});
