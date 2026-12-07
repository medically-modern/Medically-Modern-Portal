# Alerts runbook: medically-modern-portal

Every ntfy alert this repo sends ends with a `Runbook:` link to one heading below (§5.134 step 2 in
command-center-test). Each entry has the same parts, so a person on alert duty can follow it, or paste its
**Claude Code** line into a Claude Code session that has the `ntfy` skill.

Service: **patient-intake-texts-backend** (Railway service `patient-intake-texts-backend`, code `backend/`; the patient portal pages are `frontend/` and `docs/`). Health: `GET /health` (Redis, `friday`, `friday_shadow`, `welcomeTexts` mode).

Until 2026-12-07 this service's only alerts came from the Friday forward (`backend/src/fridayForward.js`, shared
byte for byte with the other services, not edited here), which hands Friday every change Monday accepted from this
service. From 2026-12-07 the texts, UID writes, webhooks and crashes that were only logged alert too
(`backend/src/alertWatch.js`; kinds below the Friday ones). Alerts are built by `backend/src/alerts.js` through `backend/src/alertFormat.js` (a port of the reference
in command-center-test). No alert names a patient.

**Never, without Josh:** rerun a paid job that failed, write to Monday or production data, text a patient, or
change a Railway variable.

---

## friday-forward-full
- **What it means:** the Friday forward's in-memory queue (changes Monday accepted from this service, waiting to be handed to Friday) is full, so a new one was dropped. Usually Friday is down or slow.
- **Impact:** Friday's copy of the board misses the dropped changes. Monday has every one of them; patients and staff see nothing different.
- **Is it us?** Rarely. Check whether the friday service answers first.
- **Do:** `GET /health` → `friday` (queued, dropped, last error). If Friday is down, see the friday repo's alerts runbook. Friday's own sync from Monday picks up what is missing once it is back.
- **Escalate when:** it repeats for more than an hour, or Friday is up and the queue still fills.
- **Claude Code:** "Read the last friday-forward-full alerts from patient-intake-texts-backend (ntfy skill), check its GET /health friday status and whether friday-mm.up.railway.app answers, and tell me why the queue is full."

## friday-forward-dead
- **What it means:** one change Monday accepted from this service could not be handed to Friday after every retry; the forward gave up on it.
- **Impact:** that one change is missing from Friday's copy until Friday's hourly board check and its Monday load repair it. Monday is fine.
- **Is it us?** Usually Friday (a 5xx, or Friday refusing the write). The error is in the alert.
- **Do:** read the error in the alert and `GET /health` → `friday`. Nothing to fix on Monday. If many arrive at once, Friday is down: see the friday repo's runbook.
- **Escalate when:** several in an hour, or the same error keeps coming with Friday healthy (a write Friday can't take is a Friday bug).
- **Claude Code:** "Read the last friday-forward-dead alerts from patient-intake-texts-backend (ntfy skill) and its Railway logs, and say whether Friday is down or refusing one kind of write."

## friday-forward-auth
- **What it means:** Friday refused this service's key (401/403).
- **Impact:** no change from this service reaches Friday until the key is fixed; the forward waits and retries. Monday is fine.
- **Is it us?** Yes: the key on this Railway service is wrong or was revoked.
- **Do:** `FRIDAY_API_KEY` on patient-intake-texts-backend needs a valid Friday key with write scope. That is Josh's to change; never borrow another service's key.
- **Escalate when:** always; tell Josh.
- **Claude Code:** "Check whether patient-intake-texts-backend's FRIDAY_API_KEY is accepted by Friday (variable names only, never print values) and tell me what Josh needs to change."

## friday-forward-problem
- **What it means:** the Friday forward raised an alert this service's format helper does not recognise (a new alert in the shared `fridayForward.js`).
- **Impact:** read the alert's text; Monday is never affected by the forward.
- **Is it us?** Read the title; then add a kind for it in `alerts.js` (`FRIDAY_FORWARD_KINDS`) and a heading here.
- **Do:** `GET /health` → `friday`.
- **Escalate when:** it repeats.
- **Claude Code:** "Read the last friday-forward-problem alert from patient-intake-texts-backend, find the raise() call in fridayForward.js that sent it, and add a kind for it in alerts.js with a docs/alerts.md entry."

---

The kinds below were added on 2026-12-07 (§5.134 step 4, "fill the silences"). Deduped in
`backend/src/alertWatch.js` and `backend/src/index.js`: once per item a day, or once an hour.

## intake-text-not-sent
- **What it means:** the intake text (Referral Received: the one text a patient ever gets) failed: RingCentral threw or refused it. The claim lapses in 15 minutes and the next Medical Eval stage change on the item tries again. Warn once per item a day; error when RingCentral is not configured. Texts switched off on purpose (`PRODUCTION_SMS_ENABLED`) never alert.
- **Impact:** the patient has no tracker link text until the item's stage changes again (and that send succeeds).
- **Is it us?** RingCentral 401/403 = its sign-in (`RC_*`); 5xx = RingCentral; the reason is in the alert.
- **Do:** fix the cause. If the item is not going to change stage soon, a person sends the text by hand (and records it in `MANUAL_INTAKE_SENDS`, config.js) — ask Josh first.
- **Escalate when:** several items a day, or the error level.
- **Claude Code:** "Read the last intake-text-not-sent alerts for patient-intake-texts-backend (ntfy skill) and find RingCentral's answers in its Railway logs."

## intake-text-suppressed
- **What it means:** the intake text was not attempted: the item has no Patient UID (the link would be dead) or no phone. Once per item a day.
- **Impact:** that patient gets no text until the item has what is missing and its stage changes again.
- **Is it us?** No UID = a failed UID write (see `uid-write-failed`) or a missed create webhook; no phone = a data gap on the row.
- **Do:** fix the row (a person); the next stage change sends.
- **Escalate when:** many in a day (a column read may be broken).
- **Claude Code:** "Read today's intake-text-suppressed alerts for patient-intake-texts-backend and check (read-only) those items' phone and Patient UID columns."

## intake-text-unrecorded
- **What it means:** the intake text went out, but recording it (the Redis claim and notification history) failed. Once per item a day.
- **Impact:** a later stage change may text the patient a second time ("we just received your referral").
- **Is it us?** Yes: Redis.
- **Do:** check `GET /health` (redis); watch the item.
- **Escalate when:** several (Redis is down).
- **Claude Code:** "Read the last intake-text-unrecorded alert for patient-intake-texts-backend and check its /health and Redis on Railway."

## uid-write-failed
- **What it means:** writing a new Patient UID (Medical Eval) or Subscriber UID (Subscription) to the item failed. Once per item a day.
- **Impact:** the item has no UID, so the tracker link cannot be made or find the patient; the intake text is suppressed. A later stage change tries again.
- **Is it us?** Monday or `MONDAY_TOKEN`; the error is in the alert.
- **Do:** fix the cause; the next stage change assigns one.
- **Escalate when:** several items in a day.
- **Claude Code:** "Read the last uid-write-failed alerts for patient-intake-texts-backend and find the Monday errors in its Railway logs."

## welcome-text-not-sent
- **What it means:** a Welcome Call text (Auto-Text Type / Welcome Call Text columns) did not go out. A send error answers 500 and Monday redelivers for 30 minutes: warn on the first, error if the same item keeps failing. A final failure (RingCentral not configured = error; the carrier gave up = warn) or no primary phone (warn) is not retried; once per item a day. Texts off, test mode and production SMS off never alert.
- **Impact:** the patient did not get that Welcome Call text.
- **Is it us?** RingCentral (`RC_*`, Corey's line must belong to the signed-in extension) or the item's phone; the outcome is in the alert.
- **Do:** fix the cause; re-set the column on the item to send again (a person).
- **Escalate when:** the error level.
- **Claude Code:** "Read the last welcome-text-not-sent alerts for patient-intake-texts-backend and find the [welcome-text] lines for those items in its Railway logs."

## webhook-failed
- **What it means:** the Monday webhook handler threw and answered 500. Monday retries for 30 minutes, then drops it. Warn once an hour; error if the same item keeps failing.
- **Impact:** that item's stage cache, UID or intake text was not handled.
- **Is it us?** Usually Monday (reading the item) or Redis; the error is in the alert.
- **Do:** read the stack in the Railway logs; if Monday gave up, move the item's stage again (a person).
- **Escalate when:** the error level, or several items.
- **Claude Code:** "Read the last webhook-failed alert for patient-intake-texts-backend, find the stack in its Railway logs and propose a fix."

## startup-task-failed
- **What it means:** at startup, checking or creating the two Welcome Call text webhooks failed (only while Welcome texts are in test or on).
- **Impact:** if a webhook is missing, no Welcome Call text goes out. Checked again at the next restart.
- **Is it us?** Monday or `MONDAY_TOKEN`; the error is in the alert (the secret is scrubbed).
- **Do:** check the Welcome Call board's webhooks (Integrations) for the two columns.
- **Escalate when:** a webhook is missing.
- **Claude Code:** "Read the last startup-task-failed alert for patient-intake-texts-backend and check (read-only) which webhooks the Welcome Call board has."

## process-crashed
- **What it means:** an uncaught exception or unhandled promise rejection; the process exits 1 as Node always did and Railway restarts it.
- **Impact:** a webhook being handled (Monday retries) or a text being sent was dropped.
- **Is it us?** Yes: a bug, or a dependency throwing outside a try.
- **Do:** read the stack in Railway's logs; check `GET /health` after the restart.
- **Escalate when:** it repeats (a crash loop).
- **Claude Code:** "Read the last process-crashed alert for patient-intake-texts-backend, find the stack in Railway's logs and propose a fix."

## started-without-settings
- **What it means:** at startup a required variable was unset (names in the alert): `MONDAY_TOKEN`, `MONDAY_WEBHOOK_SECRET`, `RC_SERVER_URL`, `RC_CLIENT_ID`, `RC_CLIENT_SECRET`, `RC_JWT`, `RC_FROM_NUMBER`.
- **Impact:** Monday webhooks are refused (503) or texts fail until it is set.
- **Is it us?** Yes: a Railway variable is missing.
- **Do:** tell Josh; only he changes Railway variables.
- **Escalate when:** always.
- **Claude Code:** "Check (names only, never values) which required variables patient-intake-texts-backend is missing."
