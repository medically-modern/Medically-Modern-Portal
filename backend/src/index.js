const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { getItem, findPatientByUid, mondayQuery, updateColumn, fridayForward, fridayShadow } = require("./monday");
const { BOARDS, PORTAL_BASE_URL, STAGE_COLUMNS, STAGE_MAP, REFERRAL_RECEIVED, SUBSCRIBER_WELCOME, MESSAGES, COMPLETED_GROUPS, PATIENT_UID_COLUMNS, REFERRAL_SOURCE_COLUMN, SCRIPT_MAX_PHASE, PHONE_COLUMN_SUBSCRIPTION, INTAKE_SMS_STAGE, INTAKE_SMS_REFERRAL_SOURCES, isTextableReferralSource, buildIntakeSms, manualIntakeSendDate } = require("./config");
// What the tracker shows a patient whose Subscription record exists: onboarding
// is done, so "You're All Set!" (3C), the last step on the page. SUBSCRIBER_WELCOME
// (4A) is not a step on the page, which draws an unknown code as its first step.
const SUBSCRIBER_STAGE = STAGE_MAP[`${BOARDS.WELCOME_CALL}:4`];
const { KINDS: SCRIPT_KINDS, readScriptFields, scriptKindsFor, scriptsAreOffered, scriptFilename, scriptsPayload, buildScriptPdf } = require("./script");
const { cachePatientState, cachePatientScripts, getPatientState, findPatientByUidCache, getUidIndex, indexPhone, indexUid, logNotification, getNotificationHistory, claimIntakeSms, confirmIntakeSms, claimWelcomeText, confirmWelcomeText, releaseWelcomeText, redisHealthCheck } = require("./redis");
const { sendSMS, isTestPatient } = require("./sms");
const { welcomeTextsMode, isWelcomeTextColumn, handleWelcomeTextEvent, ensureWelcomeTextWebhooks } = require("./welcomeTexts");
const { alertNow, onceEvery, retriedFailures, safeError, missingSettings, installCrashAlerts } = require("./alertWatch");

// ─── Alerts for failures that used to reach only the log (alertWatch.js, §5.134 step 4) ───
// Item ids only: never a patient's name, phone, UID or the text itself.
const alertOncePerDay = onceEvery(24 * 60 * 60 * 1000);
const alertOncePerHour = onceEvery();
const welcomeFailures = retriedFailures();
const HAND_OFF = new Set(["production_sms_disabled"]); // texts switched off on purpose: not a failure

/* The intake text (the one text a patient ever gets) did not go out. The claim lapses in 15 minutes and the next
   Medical Eval stage change tries again, so a warn per item a day; RingCentral not configured is an error. */
function intakeTextFailed(itemId, reason) {
  if (HAND_OFF.has(reason)) return;
  if (!alertOncePerDay(`intake:${itemId}`)) return;
  const config = reason === "ringcentral_not_configured";
  alertNow({
    kind: "intake-text-not-sent", level: config ? "error" : "warn", what: "intake text not sent",
    impact: config
      ? "No intake text can go out: RingCentral is not configured."
      : "The patient did not get their referral-received text. It is tried again only on the item's next Medical Eval stage change.",
    check: "Railway logs for patient-intake-texts-backend ([webhook] Referral / [sms] FAILED); RingCentral sign-in (RC_*) if a 401/403",
    detail: `Reason: ${safeError(reason)}`, ids: { item: itemId }, tags: ["warning"],
  });
}
function intakeTextSuppressed(itemId, why) {
  if (!alertOncePerDay(`suppressed:${itemId}`)) return;
  alertNow({
    kind: "intake-text-suppressed", level: "warn", what: "intake text suppressed",
    impact: "The patient will not get their referral-received text until the item has what is missing (retried on the next stage change).",
    check: "The item on the Medical Eval board: its phone and Patient UID columns",
    detail: why, ids: { item: itemId },
  });
}
function mondayWriteFailed(itemId, what, err) {
  if (!alertOncePerDay(`write:${itemId}:${what}`)) return;
  alertNow({
    kind: "uid-write-failed", level: "warn", what: `${what} not written to Monday`,
    impact: "The item has no Patient UID, so the tracker link cannot be made or find the patient. A later stage change tries again.",
    check: "Railway logs for patient-intake-texts-backend ([webhook] Failed to write); Monday's status and MONDAY_TOKEN",
    detail: `Error: ${safeError(err)}`, ids: { item: itemId },
  });
}

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

// Load portal HTML template for serving with dynamic OG tags
let PORTAL_HTML = "";
try {
  PORTAL_HTML = fs.readFileSync(path.join(__dirname, "portal.html"), "utf8");
  console.log("[portal] HTML template loaded");
} catch (e) {
  console.log("[portal] portal.html not found — /portal route will not work");
}

const app = express();

// Railway terminates TLS at an edge POP and forwards over an internal hop, so
// the socket peer is always the same 100.64.x address and the patient's IP
// arrives in X-Forwarded-For. Without this, req.ip is that one internal
// address for every request, and both rate limiters below collapse into a
// single bucket shared by every patient, every scanner, and Monday -- 100
// requests a minute for the whole world, and every [security] log line naming
// the same "attacker".
//
// Two hops, measured with /api/debug/ip in September 2026: the header is
// exactly "<client>, <edge POP>", so trusting one hop keys everything on the
// POP and trusting two reaches the client. Railway's edge replaces both
// X-Forwarded-For and X-Real-IP outright -- a forged value never reaches the
// app -- so no entry here is client-controlled and the count cannot be turned
// into a spoof. A shorter chain still resolves to the client; a longer one
// would fall back to keying on a hop, never on a forgery. If /api/debug/ip
// ever reports an `ip` that is not your own address, the count has drifted.
app.set("trust proxy", 2);

// ─── [#6] Security headers ───
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      "script-src": ["'self'", "'unsafe-inline'"],
      "style-src": ["'self'", "https:", "'unsafe-inline'"],
      "font-src": ["'self'", "https:", "data:"],
      "img-src": ["'self'", "data:", "https:"],
    }
  }
}));

// ─── [#6] CORS — restrict to known origins ───
const ALLOWED_ORIGINS = [
  "https://medicallymodern.com",
  "https://www.medicallymodern.com",
  "https://patient-portal-backend-production.up.railway.app"
];
app.use(cors({
  origin: (origin, cb) => {
    // Allow requests with no origin (server-to-server, curl, mobile)
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error("CORS not allowed"));
  }
}));

app.use(express.json());

// ─── [#6] Global rate limiter — 100 req/min/IP ───
// Monday's webhook is exempt. It is authenticated by a 256-bit secret in the
// path and answered with a 401 in microseconds when that is wrong, so the
// limiter protects nothing there -- but it can cost real events: a bulk board
// operation fires one webhook per item inside a minute, and a 429 to Monday is
// a stage change the tracker never sees. (Monday documents a retry of once a
// minute for 30 minutes on its webhooks page, and contradicts it elsewhere.)
// Before this exemption the webhook also shared the bucket with patient
// traffic, so a scanner burst could silence the integration.
app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later" },
  skip: (req) => req.path.startsWith("/webhooks/")
}));

// ─── [#4] Strict rate limiter for status endpoints — 30 req/min/IP ───
const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many status requests, please try again later" }
});

// ─── [#2] Debug endpoint auth middleware ───
const DEBUG_API_KEY = process.env.DEBUG_API_KEY;
function requireDebugKey(req, res, next) {
  if (!DEBUG_API_KEY) {
    return res.status(503).json({ error: "Debug endpoints are disabled (no DEBUG_API_KEY configured)" });
  }
  const auth = req.headers.authorization;
  if (!auth || auth !== `Bearer ${DEBUG_API_KEY}`) {
    console.log(`[security] Unauthorized debug access attempt from ${req.ip}`);
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

const PORT = process.env.PORT || 3000;

// ─── Health check ───
// ─── [#7] Health check — no internal config details ───
app.get("/health", async (req, res) => {
  const redis = await redisHealthCheck();
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    redis: redis.connected ? "connected" : "disconnected",
    // the Friday forward's counters (ids and counts only, never a value): src/fridayForward.js
    friday: fridayForward.status(),
    // the Friday read shadow's counts (never a value): src/fridayShadow.js
    friday_shadow: fridayShadow.health(),
    // off | test | on -- whether the Welcome Call texts go out: src/welcomeTexts.js
    welcomeTexts: welcomeTextsMode(process.env)
  });
});

// Reads the durable record of a delivered intake SMS. Fails open toward
// sending: being unable to prove a patient was texted is not proof they were.
async function alreadyDeliveredIntakeSms(itemId) {
  try {
    const history = await getNotificationHistory(itemId);
    return history.some((entry) => entry.stage === INTAKE_SMS_STAGE);
  } catch (err) {
    console.error(`[webhook] Could not read notification history for ${itemId}: ${err.message}`);
    return false;
  }
}

// ─── Intake SMS dispatch ───
// The one text a patient ever receives -- and only from a referral source on
// INTAKE_SMS_REFERRAL_SOURCES. Both call sites below go through here, so the
// ordering guarantees live in exactly one place.
//
// Two failure modes this has to survive, because there is no second text to
// paper over either:
//
//   Sending twice — Monday redelivers webhooks, and the recovery path re-attempts
//   on every later Medical Eval stage change. Under the old eight-text model a
//   duplicate was noise; now it would be the second text a patient ever gets,
//   telling someone halfway through insurance we just received their referral.
//   The claim is taken with SET NX so overlapping deliveries cannot both pass,
//   and the notification history is checked first so patients who were texted
//   before the claim key existed are not told their referral just arrived.
//
//   Not sending at all — worse, and unrecoverable from the patient's side. So
//   every failure path here leans toward eventually sending: the claim starts
//   provisional and short-lived, and only a confirmed send promotes it to the
//   full retention window. An attempt that fails, throws, or leaves Redis
//   unreachable lapses on its own rather than needing a cleanup write that
//   could itself fail and strand the patient behind a 90-day key.
//
// Nothing is written to the notification history unless the message actually
// went out. That log gates nothing now, but it is the audit trail, and recording
// an attempt as a delivery is how a patient ends up looking texted when they
// were not.
async function sendIntakeSms(itemId, { phone, patientUid, patientName, referralSource }) {
  // A text someone already sent by hand. First, before even the referral gate:
  // nothing below has anything to add, and this must not burn the claim.
  const sentByHand = manualIntakeSendDate(itemId);
  if (sentByHand) {
    console.log(`[webhook] ${INTAKE_SMS_STAGE} skipped for item ${itemId}: sent by hand on ${sentByHand}`);
    return;
  }

  // Checked before anything else, and before any Redis write: a referral source
  // that is not on the list is never texted, so it must not burn the claim either.
  // An empty column is not a match, which matters more than it looks -- a value
  // written a moment after create_item would otherwise suppress the text for
  // good. It doesn't: nothing is claimed here, so the recovery path on the next
  // Medical Eval stage change re-reads the column and sends then.
  if (!isTextableReferralSource(referralSource)) {
    console.log(`[webhook] ${INTAKE_SMS_STAGE} skipped for item ${itemId}: referral source is ${referralSource ? `"${referralSource}"` : "unset"}, not one of ${INTAKE_SMS_REFERRAL_SOURCES.join(" | ")}`);
    return;
  }

  const message = buildIntakeSms(patientUid, { patientName, referralSource });
  if (!message) {
    console.error(`[webhook] ${INTAKE_SMS_STAGE} SUPPRESSED for item ${itemId}: no patient UID, link would be dead`);
    intakeTextSuppressed(itemId, "No Patient UID on the item: the link would be dead.");
    return;
  }
  if (!phone) {
    console.error(`[webhook] ${INTAKE_SMS_STAGE} SUPPRESSED for item ${itemId}: no phone number on record`);
    intakeTextSuppressed(itemId, "No phone number on the item.");
    return;
  }

  // A delivered intake SMS is recorded in the notification history, and under
  // this model nothing else is. That log is also the only trace for patients
  // texted under the old multi-text model, before the claim key existed --
  // without it the recovery path would tell someone sitting in insurance that
  // their referral has just come in.
  if (await alreadyDeliveredIntakeSms(itemId)) {
    console.log(`[webhook] ${INTAKE_SMS_STAGE} skipped for item ${itemId}: already delivered`);
    return;
  }

  // Claim before sending, never after: the check and the send have to be atomic.
  let claimed;
  try {
    claimed = await claimIntakeSms(itemId);
  } catch (err) {
    // Redis unreachable. Fail open and send -- the duplicate risk is bounded,
    // the never-sent risk is not.
    console.error(`[webhook] ${INTAKE_SMS_STAGE} claim check failed for item ${itemId}: ${err.message} — sending anyway`);
    claimed = true;
  }
  if (!claimed) {
    console.log(`[webhook] ${INTAKE_SMS_STAGE} skipped for item ${itemId}: already claimed`);
    return;
  }

  let result;
  try {
    result = await sendSMS(phone, message, { patientName });
  } catch (err) {
    console.error(`[webhook] ${INTAKE_SMS_STAGE} THREW for item ${itemId}: ${err.message} (claim lapses in 15m, will retry)`);
    intakeTextFailed(itemId, err && err.message);
    return;
  }

  if (!result.sent) {
    console.error(`[webhook] ${INTAKE_SMS_STAGE} NOT SENT for item ${itemId}: ${result.reason} (claim lapses in 15m, will retry)`);
    intakeTextFailed(itemId, result.reason);
    return;
  }

  // The text is out. Bookkeeping failures past this point are logged, never
  // thrown: a 500 here makes Monday redeliver a webhook we have already acted
  // on, and the provisional claim may lapse before that redelivery arrives.
  try {
    await confirmIntakeSms(itemId);
    await logNotification(itemId, INTAKE_SMS_STAGE, message);
    console.log(`[webhook] SMS: SENT → ${INTAKE_SMS_STAGE} (item ${itemId})`);
  } catch (err) {
    console.error(`[webhook] ${INTAKE_SMS_STAGE} sent for item ${itemId} but bookkeeping failed: ${err.message}`);
    if (alertOncePerDay(`bookkeeping:${itemId}`)) {
      alertNow({
        kind: "intake-text-unrecorded", level: "warn", what: "intake text sent but not recorded",
        impact: "The text went out but Redis does not know: a later stage change may text this patient a second time.",
        check: "GET /health (redis) and Railway logs for patient-intake-texts-backend",
        detail: `Error: ${safeError(err)}`, ids: { item: itemId },
      });
    }
  }
}

// ─── [#1] Webhook receiver from Monday.com — URL-based secret verification ───
// The webhook URL is: /webhooks/monday/{MONDAY_WEBHOOK_SECRET}
// Monday.com stores the full URL when the webhook is created. An attacker would
// need to know the 64-char hex secret embedded in the URL to send crafted payloads.
// The secret is stored as MONDAY_WEBHOOK_SECRET on Railway and never exposed client-side.
app.post("/webhooks/monday/:secret", async (req, res) => {
  // Verify the URL secret before doing anything (including challenge response)
  const expectedSecret = process.env.MONDAY_WEBHOOK_SECRET;
  if (!expectedSecret) {
    console.error("[security] MONDAY_WEBHOOK_SECRET not configured — rejecting all webhooks");
    return res.status(503).json({ error: "Webhook endpoint not configured" });
  }
  const provided = Buffer.from(req.params.secret);
  const expected = Buffer.from(expectedSecret);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    console.log(`[security] Webhook request with invalid secret from ${req.ip}`);
    return res.status(401).json({ error: "Unauthorized" });
  }

  // Monday sends a challenge on first subscription
  if (req.body.challenge) {
    console.log("[webhook] Challenge received, responding");
    return res.json({ challenge: req.body.challenge });
  }

  const event = req.body.event;
  if (!event) {
    return res.status(400).json({ error: "No event data" });
  }

  console.log("[webhook] Event received:", JSON.stringify(event, null, 2));

  try {
    const { boardId, pulseId, type } = event;
    const itemId = pulseId || event.itemId; // Monday uses pulseId in webhooks

    // Determine the patient-facing stage
    let patientStage = null;

    if ((type === "create_item" || type === "create_pulse") && String(boardId) === BOARDS.MEDICAL_EVAL) {
      patientStage = REFERRAL_RECEIVED;

      // Assign a persistent patient UID, only when the item has none (2026-12-02). Until then every
      // create_pulse wrote a new random one over whatever was there: an item made already holding the
      // patient's UID (a duplicate, or the item Friday makes again when a patient comes back to the
      // board) lost it, and the link the patient was texted stopped finding them. An item we can't read
      // is left alone: the stage webhooks below assign a UID to an item that still has none.
      const uidColumnId = PATIENT_UID_COLUMNS[BOARDS.MEDICAL_EVAL];
      let existingUid = null;
      try {
        const meItem = await getItem(itemId);
        existingUid = meItem ? (meItem.column_values?.find((c) => c.id === uidColumnId)?.text || "").trim() : null;
      } catch (readErr) {
        console.error(`[webhook] Couldn't read item ${itemId} before assigning its UID: ${readErr.message}`);
      }
      if (existingUid) {
        console.log(`[webhook] New patient item ${itemId} → Referral Received | keeps its UID`);
      } else if (existingUid === "") {
        const patientUid = crypto.randomUUID();
        try {
          await updateColumn(BOARDS.MEDICAL_EVAL, itemId, uidColumnId, patientUid);
          console.log(`[webhook] New patient item ${itemId} → Referral Received | UID: ${patientUid}`);
        } catch (uidErr) {
          console.error(`[webhook] Failed to write patient UID to Monday: ${uidErr.message}`);
          mondayWriteFailed(itemId, "Patient UID", uidErr);
          // Continue processing — UID write failure shouldn't block the webhook
        }
      }
    } else if ((type === "create_item" || type === "create_pulse") && String(boardId) === BOARDS.SUBSCRIPTION) {
      patientStage = SUBSCRIBER_WELCOME;

      // Subscription board uses a different phone column
      const subItem = await getItem(itemId);
      const subPhoneCol = subItem?.column_values?.find(c => c.id === PHONE_COLUMN_SUBSCRIPTION);
      const subPhone = subPhoneCol?.text || "";
      const subName = subItem?.name || "";
      const subUidCol = subItem?.column_values?.find(c => c.id === PATIENT_UID_COLUMNS[BOARDS.SUBSCRIPTION]);
      let subUid = subUidCol?.text || "";

      // Assign UID if not already set
      if (!subUid) {
        subUid = crypto.randomUUID();
        const uidColumnId = PATIENT_UID_COLUMNS[BOARDS.SUBSCRIPTION];
        try {
          await updateColumn(BOARDS.SUBSCRIPTION, itemId, uidColumnId, subUid);
          console.log(`[webhook] New subscriber item ${itemId} → Welcome | UID: ${subUid}`);
        } catch (uidErr) {
          console.error(`[webhook] Failed to write subscriber UID to Monday: ${uidErr.message}`);
          mondayWriteFailed(itemId, "Subscriber UID", uidErr);
          subUid = "";
        }
      }

      // Welcome SMS suppressed — single-text model. The UID write and the
      // indexing below still run, so the subscriber item stays resolvable and
      // this can be switched back on without backfilling anyone.
      // NOTE: this was the only thing that told patients the subscriber portal
      // exists. Nothing else links them to it now.
      //
      // To restore, uncomment:
      //
      // const welcomeMsg = MESSAGES[SUBSCRIBER_WELCOME.id];
      // if (welcomeMsg && subPhone) {
      //   const smsResult = await sendSMS(subPhone, welcomeMsg, { patientName: subName });
      //   await logNotification(itemId, "4A", welcomeMsg);
      //   console.log(`[webhook] Subscriber welcome SMS: ${smsResult.sent ? "SENT" : smsResult.reason} → ${subName} (${subPhone})`);
      // } else {
      //   console.log(`[webhook] Subscriber welcome SMS skipped — phone: "${subPhone}", msg: ${!!welcomeMsg}`);
      // }
      console.log(`[webhook] Subscriber welcome SMS suppressed (single-text model) → ${subName}`);

      // Cache and index. The stage is cached too, before the link is pointed
      // at this item: indexing the uid alone (as until 2026-12-02) left the
      // link on an item with no cached stage, and the page showed the patient
      // the start of the tracker from then on.
      await cachePatientState(itemId, {
        phone: subPhone,
        name: subName,
        currentStage: SUBSCRIBER_STAGE.id,
        stageCode: SUBSCRIBER_STAGE.code,
        stageLabel: SUBSCRIBER_STAGE.label,
        boardId: String(boardId),
        phase: SUBSCRIBER_STAGE.phase,
        visible: SUBSCRIBER_STAGE.visible,
        message: MESSAGES[SUBSCRIBER_STAGE.id] || "",
        patientUid: subUid
      });
      if (subPhone) await indexPhone(subPhone, itemId);
      if (subUid) await indexUid(subUid, itemId);

      return res.json({ status: "received", stage: SUBSCRIBER_STAGE.code });

    } else if (type === "update_column_value" && isWelcomeTextColumn(boardId, event.columnId)) {
      // The Welcome Call board's patient texts (Autotext Type, Welcome Call
      // Text), which Monday's RingCentral automations used to send. Handled
      // before the stage advancer filter below, which would drop them as
      // "non-stage-column". Answers 500 only for a send that failed and that
      // RingCentral's store doesn't show, so Monday's redelivery is a retry.
      const outcome = await handleWelcomeTextEvent(event, {
        mode: welcomeTextsMode(process.env),
        getItem, sendSMS, isTestPatient,
        claim: claimWelcomeText, confirm: confirmWelcomeText, release: releaseWelcomeText
      });
      welcomeTextOutcome(itemId, outcome);
      return res.status(outcome.httpStatus).json({ status: outcome.status, reason: outcome.reason });

    } else if (type === "update_column_value") {
      // Only process stage advancer column changes
      const columnId = event.columnId;
      const expectedColumn = STAGE_COLUMNS[String(boardId)];
      if (expectedColumn && columnId !== expectedColumn) {
        console.log(`[webhook] Ignoring column ${columnId} (not stage advancer ${expectedColumn})`);
        return res.json({ status: "ignored", reason: "non-stage-column" });
      }

      // Monday may send value as string or object
      let eventValue = event.value;
      if (typeof eventValue === "string") {
        try { eventValue = JSON.parse(eventValue); } catch(e) {}
      }
      const newValue = eventValue?.label?.index ?? eventValue?.index;
      const stageKey = `${boardId}:${newValue}`;
      patientStage = STAGE_MAP[stageKey];

      if (patientStage) {
        console.log(`[webhook] Item ${itemId} → ${patientStage.code} ${patientStage.label}`);
      } else {
        console.log(`[webhook] Item ${itemId} stage change not mapped: ${stageKey}`);
      }
    } else if (type === "move_item_to_group") {
      const groupId = event.destGroupId;
      if (String(boardId) === BOARDS.WELCOME_CALL && groupId === COMPLETED_GROUPS[BOARDS.WELCOME_CALL]) {
        patientStage = STAGE_MAP[`${BOARDS.WELCOME_CALL}:4`];
        console.log(`[webhook] Item ${itemId} moved to Completed → You're All Set!`);
      }
    }

    if (patientStage) {
      // Fetch item details from Monday for caching
      const item = await getItem(itemId);
      const phoneCol = item?.column_values?.find(c => c.id === "phone_mm1x44yk");
      const intakeCol = item?.column_values?.find(c => c.id === "date_mm1wf43j");
      const uidCol = item?.column_values?.find(c => Object.values(PATIENT_UID_COLUMNS).includes(c.id));
      const referralCol = item?.column_values?.find(c => c.id === REFERRAL_SOURCE_COLUMN);
      const referralSource = referralCol?.text || "";
      const phone = phoneCol?.text || "";
      const patientName = item?.name || "";
      let patientUid = uidCol?.text || "";

      // If item has no UID yet (e.g. created by Monday automation, not direct creation),
      // assign one now. This is the fallback for when create_item webhook doesn't fire.
      if (!patientUid) {
        patientUid = crypto.randomUUID();
        const uidColumnId = PATIENT_UID_COLUMNS[String(boardId)];
        if (uidColumnId) {
          try {
            await updateColumn(String(boardId), itemId, uidColumnId, patientUid);
            console.log(`[webhook] Auto-assigned UID ${patientUid} to item ${itemId} (no create_item event received)`);
          } catch (uidErr) {
            console.error(`[webhook] Failed to auto-assign UID: ${uidErr.message}`);
            mondayWriteFailed(itemId, "Patient UID", uidErr);
            patientUid = ""; // Don't use a UID we couldn't persist
          }
        }

      }

      // Update Redis cache
      await cachePatientState(itemId, {
        phone,
        name: patientName,
        currentStage: patientStage.id,
        stageCode: patientStage.code,
        stageLabel: patientStage.label,
        boardId: String(boardId),
        phase: patientStage.phase,
        visible: patientStage.visible,
        message: MESSAGES[patientStage.id] || "",
        intakeDate: intakeCol?.text || "",
        patientUid,
        referralSource,
        // Recomputed on every stage change, so a device corrected on the board
        // shows up on the tracker without anyone clearing a cache. Left undefined
        // when the item didn't load, so a failed fetch is not cached as an answer.
        scriptKinds: item ? scriptKindsFor(readScriptFields(item)) : undefined
      });

      // Index phone and UID for fast lookups
      if (phone) await indexPhone(phone, itemId);
      if (patientUid) await indexUid(patientUid, itemId);

      console.log(`[webhook] Cached: ${patientStage.code} | Visible: ${patientStage.visible} | Tier: ${patientStage.tier}`);

      // ─── Notification dispatch — single-text model ───
      // At most one SMS per patient, at 0B, carrying the tracking link -- and
      // only for referral sources on the text list. Every later stage updates
      // the portal silently: cachePatientState above runs unconditionally, so a
      // patient we never text still has a live tracker the moment someone sends
      // them the link. Widening this means adding stage codes to the check,
      // nothing more.
      if (patientStage.code === INTAKE_SMS_STAGE) {
        await sendIntakeSms(itemId, { phone, patientUid, patientName, referralSource });
      } else {
        console.log(`[webhook] Portal updated silently → ${patientStage.code} (single-text model)`);

        // Recovery. 0B fires only on create_item, so before this a patient whose
        // one send failed -- a RingCentral blip, an expired JWT, a Monday write
        // that lost the phone -- had no route left to their link: the portal kept
        // updating and they were never told it existed. Re-attempt on every later
        // Medical Eval stage change instead, which costs one Redis read for the
        // overwhelming majority who already have theirs.
        //
        // Medical Eval only. Each board gets its own item id, so the history and
        // claim that prove delivery do not follow a patient to Insurance -- and a
        // recovery attempt there would read as a fresh referral to someone whose
        // authorization is already in flight.
        //
        // Never on a move to Stuck. Stuck is us stopping work on the referral,
        // and the intake text tells the patient we are processing their order.
        // Without this, everyone who arrived before their referral source was on
        // the text list was told exactly that at the moment we gave up on them:
        // District Endocrine patients from before 2026-09-17 marked Stuck on
        // 2026-09-29 (five) and 2026-10-02 (two). Nothing is claimed here, so a
        // patient taken back off Stuck is still recovered on their next move.
        if (String(boardId) === BOARDS.MEDICAL_EVAL) {
          if (patientStage.id === "stuck_medical") {
            console.log(`[webhook] ${INTAKE_SMS_STAGE} recovery skipped for item ${itemId}: moved to Stuck`);
          } else {
            await sendIntakeSms(itemId, { phone, patientUid, patientName, referralSource });
          }
        }
      }

      // ─── Previous multi-text model — retained for reference ───
      // Texted on every visible tier-1/tier-2 advancement: 0B, 1B, 1D, 1E, 2C,
      // 2D, 2E, 3C — roughly eight per patient. The `condition` fields in
      // STAGE_MAP (gt24hrs, gt3days, always_plus_call) were never wired up; the
      // hardcoded shouldSend below is why every advancement fired immediately.
      // Restoring this means re-implementing that gating, not just uncommenting.
      //
      // if (patientStage.visible && patientStage.tier <= 2) {
      //   const message = MESSAGES[patientStage.id];
      //
      //   // Send on every tier 1 and tier 2 advancement
      //   // TODO: re-enable time gating (gt24hrs, gt3days) when going to production
      //   const shouldSend = true;
      //
      //   if (shouldSend && message) {
      //     // Append portal link with patient UID
      //     let fullMessage = message;
      //     if (patientUid) {
      //       fullMessage += `\n\nTrack your progress: ${PORTAL_BASE_URL}?p=${patientUid}`;
      //     }
      //     const smsResult = await sendSMS(phone, fullMessage, { patientName });
      //     await logNotification(itemId, patientStage.code, message);
      //     console.log(`[webhook] SMS: ${smsResult.sent ? "SENT" : smsResult.reason} → ${patientStage.code}`);
      //   } else {
      //     console.log(`[webhook] SMS skipped (conditional tier, too recent)`);
      //   }
      // }
    }

    res.json({ status: "received", stage: patientStage?.code || "unmapped" });
  } catch (err) {
    console.error("[webhook] Error:", err);
    // Monday retries a 500 for 30 minutes, then drops it: warn first, error if the same item keeps failing.
    const level = welcomeFailures.failed(`webhook:${req.body?.event?.pulseId}`);
    if (level && (level === "error" || alertOncePerHour("webhook-failed"))) {
      alertNow({
        kind: "webhook-failed", level, what: level === "error" ? "a Monday webhook keeps failing" : "a Monday webhook failed (Monday will retry)",
        impact: "That item's stage, UID or intake text was not handled; Monday retries for 30 minutes, then drops it.",
        check: "Railway logs for patient-intake-texts-backend ([webhook] Error, the stack); GET /health (redis)",
        detail: `Error: ${safeError(err)}`, ids: { item: req.body?.event?.pulseId },
      });
    }
    res.status(500).json({ error: "Internal server error" });
  }
});

/* A Welcome Call text that did not go out. An "error" answers 500 and Monday redelivers (30 minutes): warn first,
   error if it keeps failing. A final failure (RingCentral not configured, the carrier gave up) and a missing phone
   are not retried. Texts switched off (mode, test mode, production SMS off) are not failures. */
function welcomeTextOutcome(itemId, outcome) {
  if (!outcome) return;
  const key = `welcome:${itemId}`;
  let level = null;
  let impact = "";
  if (outcome.status === "sent") { welcomeFailures.succeeded(key); return; }
  if (outcome.status === "error") {
    level = welcomeFailures.failed(key);
    impact = "The patient's Welcome Call text has not gone out; Monday redelivers for 30 minutes, then drops it.";
  } else if (outcome.status === "not_sent" && !HAND_OFF.has(outcome.reason)) {
    level = outcome.reason === "ringcentral_not_configured" ? "error" : "warn";
    impact = "The patient's Welcome Call text did not go out and nothing retries it.";
    if (!alertOncePerDay(key + ":final")) level = null;
  } else if (outcome.status === "suppressed") {
    level = alertOncePerDay(key + ":suppressed") ? "warn" : null;
    impact = "No Welcome Call text: the item has no primary phone.";
  }
  if (!level) return;
  alertNow({
    kind: "welcome-text-not-sent", level, what: "Welcome Call text not sent",
    impact, check: "Railway logs for patient-intake-texts-backend ([welcome-text] item ...); RingCentral (RC_*) or the item's phone",
    detail: `Outcome: ${outcome.status} (${safeError(outcome.reason || "")})`, ids: { item: itemId },
  });
}

// ─── Which scripts to advertise on the tracker ───
// Reads the cache when it can. An entry written before scripts existed has no
// script fields at all, so it costs one monday lookup, once, and is back-filled.
// Every failure returns [] -- no card at all beats a card whose download 404s.
async function resolveScripts(itemId, cached) {
  // Cheapest exit, and it needs nothing from monday: past medical review there
  // is no card whatever else is true.
  if (Number(cached.phase || 0) > SCRIPT_MAX_PHASE) return [];

  if (cached.script_kinds !== undefined) {
    if (!scriptsAreOffered({ referralSource: cached.referral_source, phase: cached.phase })) return [];
    return scriptsPayload(cached.script_kinds ? cached.script_kinds.split(",") : []);
  }

  try {
    const fields = readScriptFields(await getItem(itemId));
    const kinds = scriptKindsFor(fields);
    await cachePatientScripts(itemId, { scriptKinds: kinds, referralSource: fields.referralSource });
    if (!scriptsAreOffered({ referralSource: fields.referralSource, phase: cached.phase })) return [];
    return scriptsPayload(kinds);
  } catch (err) {
    console.error(`[status] script lookup failed for item ${itemId}: ${err.message}`);
    return [];
  }
}

// ─── [#3] Phone lookup endpoint REMOVED — was unauthenticated, allowed enumeration ───
// The portal frontend uses UID-based lookup only. Phone lookup is no longer exposed.

// Every monday lookup for a portal UID goes through here so the uid index is
// always offered as the hint -- findPatientByUid explains why that is the
// difference between one fetch and four.
async function lookupPatientByUid(uid) {
  const itemIdHint = await getUidIndex(uid);
  return findPatientByUid(uid, { itemIdHint });
}

// ─── [#4, #7] Patient status by UID (portal link: ?p={patient_uid}) ───
// Rate limited + response minimized to only what the frontend needs
app.get("/api/status/uid/:uid", statusLimiter, async (req, res) => {
  try {
    const uid = req.params.uid;

    // [#4] Validate UUID format before touching Redis or Monday
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(uid)) {
      return res.status(400).json({ error: "Invalid patient identifier" });
    }

    // Try Redis cache first
    const cached = await findPatientByUidCache(uid);
    if (cached) {
      console.log(`[status] UID cache HIT for ${uid}`);
      return res.json({
        patient: {
          name: cached.name.replace(/^\[TEST\]\s*/, "").split(" ")[0]
        },
        stage: {
          code: cached.stage_code,
          label: cached.stage_label,
          phase: parseInt(cached.phase),
          visible: cached.visible === "true",
          message: cached.message
        },
        scripts: await resolveScripts(cached.item_id, cached),
        intakeDate: cached.intake_date || null,
        lastUpdated: cached.stage_updated_at
      });
    }

    // Cache miss — search Monday.com boards for this UID
    console.log(`[status] UID cache MISS for ${uid}, querying Monday.com`);
    const patient = await lookupPatientByUid(uid);

    if (!patient) {
      return res.status(404).json({ error: "Patient not found" });
    }

    const stageCol = patient.column_values.find(c =>
      c.id === "color_mm1wyr92" || c.id === "color_mm1ws96t"
    );

    let currentStage = null;
    if (stageCol?.value) {
      try {
        const parsed = JSON.parse(stageCol.value);
        const stageKey = `${patient.boardId}:${parsed.index}`;
        currentStage = STAGE_MAP[stageKey];
      } catch (e) {
        console.log("Could not parse stage column:", stageCol.value);
      }
    }

    if (!currentStage && String(patient.boardId) === BOARDS.MEDICAL_EVAL) {
      currentStage = REFERRAL_RECEIVED;
    }
    // A Subscription record means onboarding is finished. That board has no
    // Stage Advancer, so without this the answer was no stage at all, which the
    // page draws as its first step, "Referral Received" (2026-12-02: a patient
    // whose order had shipped saw the very beginning).
    if (!currentStage && String(patient.boardId) === BOARDS.SUBSCRIPTION) {
      currentStage = SUBSCRIBER_STAGE;
    }

    const intakeCol = patient.column_values.find(c => c.id === "date_mm1wf43j");
    const phoneCol = patient.column_values.find(c => c.id === "phone_mm1x44yk");

    // The lookup returns every column, so the script fields are already here.
    // Left null on any other board: the script columns only exist on Medical
    // Eval, and a patient who has moved past it is past being offered one anyway.
    let scriptFields = null;
    let monEvalKinds = null;
    if (currentStage && String(patient.boardId) === BOARDS.MEDICAL_EVAL) {
      try {
        scriptFields = readScriptFields(patient);
        monEvalKinds = scriptKindsFor(scriptFields);
      } catch (err) {
        console.error(`[status/uid] script lookup failed for item ${patient.id}: ${err.message}`);
      }
    }

    // Hydrate cache
    if (currentStage) {
      await cachePatientState(patient.id, {
        phone: phoneCol?.text || "",
        name: patient.name,
        currentStage: currentStage.id,
        stageCode: currentStage.code,
        stageLabel: currentStage.label,
        boardId: patient.boardId,
        phase: currentStage.phase,
        visible: currentStage.visible,
        message: MESSAGES[currentStage.id] || "",
        intakeDate: intakeCol?.text || "",
        patientUid: uid,
        referralSource: scriptFields?.referralSource,
        scriptKinds: monEvalKinds
      });
      if (phoneCol?.text) await indexPhone(phoneCol.text, patient.id);
      await indexUid(uid, patient.id);
    }

    // [#7] Only return what the frontend needs — no itemId, boardId, group, source
    res.json({
      patient: {
        name: patient.name.replace(/^\[TEST\]\s*/, "").split(" ")[0]
      },
      stage: currentStage ? {
        code: currentStage.code,
        label: currentStage.label,
        phase: currentStage.phase,
        visible: currentStage.visible,
        message: MESSAGES[currentStage.id]
      } : null,
      scripts: (currentStage && monEvalKinds && scriptsAreOffered({ referralSource: scriptFields.referralSource, phase: currentStage.phase }))
        ? scriptsPayload(monEvalKinds)
        : [],
      intakeDate: intakeCol?.text || null,
      lastUpdated: new Date().toISOString()
    });
  } catch (err) {
    console.error("[status/uid] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── The doctor's script (PDF) ───
// Built per request rather than stored. Filling a cached template is cheap, and
// a doctor or device corrected on the board should produce a corrected document
// rather than whichever one we happened to save first.
//
// Guarded exactly like /api/status/uid: the UID is the only credential the
// tracker has, and this response carries more than the status does -- name, date
// of birth, prescriber. Hence no-store, and the same rate limiter.
app.get("/api/script/:uid/:kind", statusLimiter, async (req, res) => {
  try {
    const { uid, kind } = req.params;

    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(uid)) {
      return res.status(400).json({ error: "Invalid patient identifier" });
    }
    if (!SCRIPT_KINDS[kind]) {
      return res.status(404).json({ error: "Unknown script" });
    }

    // Cache first for the item id, then monday. Either way the columns come
    // fresh -- the cache holds a stage, not a prescription -- and a miss hands
    // back the whole item, so it is not fetched twice.
    const cached = await findPatientByUidCache(uid);
    let itemId = cached?.item_id;
    let phase = cached?.phase;
    let found = null;

    if (!itemId) {
      found = await lookupPatientByUid(uid);
      if (!found) return res.status(404).json({ error: "Patient not found" });
      itemId = found.id;

      const stageCol = found.column_values.find(c => c.id === "color_mm1wyr92" || c.id === "color_mm1ws96t");
      let stage = null;
      if (stageCol?.value) {
        try {
          stage = STAGE_MAP[`${found.boardId}:${JSON.parse(stageCol.value).index}`];
        } catch (e) { /* unparseable stage — treated as the start of the pipeline */ }
      }
      if (!stage && String(found.boardId) === BOARDS.MEDICAL_EVAL) stage = REFERRAL_RECEIVED;
      phase = stage?.phase;
    }

    const item = found || await getItem(itemId);
    if (!item) return res.status(404).json({ error: "Patient not found" });

    const fields = readScriptFields(item);

    // The same two rules the card is drawn by, re-checked here. The card being
    // hidden is a rendering decision; this is the one that actually holds, since
    // a link that worked yesterday is still in somebody's downloads today.
    if (!scriptsAreOffered({ referralSource: fields.referralSource, phase })) {
      return res.status(404).json({ error: "No script available" });
    }
    if (!scriptKindsFor(fields).includes(kind)) {
      return res.status(404).json({ error: "No script available" });
    }

    const bytes = await buildScriptPdf(kind, fields);
    const filename = scriptFilename(kind, fields.patientName);

    // attachment, not inline: the tracker is served from a different origin than
    // this API, and a cross-origin <a download> is ignored by browsers. The
    // header is what actually makes the link save a file.
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `attachment; filename="${filename}"`);
    res.set("Cache-Control", "no-store");
    res.send(Buffer.from(bytes));
    console.log(`[script] served ${kind} for item ${itemId} (${bytes.length} bytes)`);
  } catch (err) {
    console.error("[script] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── [#2] Debug endpoints — protected by API key ───

// What the limiters key on. Returns the address Express resolved for this
// request next to the raw proxy headers, so the trust-proxy hop count at the
// top of this file can be checked from a phone rather than assumed: `ip`
// should equal your own public address and the first entry of xForwardedFor.
app.get("/api/debug/ip", requireDebugKey, (req, res) => {
  res.json({
    ip: req.ip,
    ips: req.ips,
    xForwardedFor: req.headers["x-forwarded-for"] || null,
    xRealIp: req.headers["x-real-ip"] || null,
    railwayEdge: req.headers["x-railway-edge"] || null
  });
});

app.get("/api/debug/board/:boardId", requireDebugKey, async (req, res) => {
  try {
    // [#5] Validate board ID is numeric only
    const boardId = req.params.boardId;
    if (!/^\d+$/.test(boardId)) {
      return res.status(400).json({ error: "Invalid board ID" });
    }
    const data = await mondayQuery(`{
      boards(ids: [${boardId}]) {
        name
        items_page(limit: 25) {
          items {
            id name group { id title }
            column_values(ids: ["phone_mm1x44yk", "color_mm1wyr92", "color_mm1ws96t", "date_mm1wf43j"]) {
              id text
            }
          }
        }
      }
    }`);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/debug/cache/:itemId", requireDebugKey, async (req, res) => {
  try {
    // [#5] Validate item ID is numeric only
    const itemId = req.params.itemId;
    if (!/^\d+$/.test(itemId)) {
      return res.status(400).json({ error: "Invalid item ID" });
    }
    const state = await getPatientState(itemId);
    const history = await getNotificationHistory(itemId);
    res.json({ cached: state, notifications: history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



// ─── OG Preview Images (pre-generated on startup — one PNG per stage) ───
const OG_STAGE_ORDER = ["0B","1B","1D","1E","2A","2C","2D","2E","3A","3C"];
const NON_VISIBLE_MAP = { "1A": 0, "1C": 2, "2B": 5, "3B": 9 };
const STAGE_COUNT = OG_STAGE_ORDER.length;
// Index of the last stage in each phase — where the separators are drawn.
const PHASE_END_IDX = [3, 7];
const ogImageCache = {}; // stage index → PNG buffer

function buildOgSvg(activeIdx) {
  const W = 1200, H = 630;
  const dotR = 16, dotSpacing = 105, dotY = 340;
  const dotStartX = Math.round((W - (STAGE_COUNT - 1) * dotSpacing) / 2);

  let svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`;
  // Gradient background
  svg += `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`;
  svg += `<stop offset="0%" stop-color="#0B6E4F"/><stop offset="100%" stop-color="#2196A4"/>`;
  svg += `</linearGradient></defs>`;
  svg += `<rect width="${W}" height="${H}" fill="url(#g)"/>`;
  // Decorative circles
  svg += `<circle cx="1080" cy="80" r="200" fill="rgba(255,255,255,0.04)"/>`;
  svg += `<circle cx="120" cy="560" r="150" fill="rgba(255,255,255,0.03)"/>`;

  // Progress dots
  for (let i = 0; i < STAGE_COUNT; i++) {
    const cx = dotStartX + i * dotSpacing;
    const done = i < activeIdx;
    const active = i === activeIdx;

    // Connector line
    if (i > 0) {
      const prevCx = dotStartX + (i - 1) * dotSpacing;
      const color = i <= activeIdx ? "#4ADE80" : "rgba(255,255,255,0.2)";
      svg += `<rect x="${prevCx + dotR + 6}" y="${dotY - 2}" width="${dotSpacing - 2 * dotR - 12}" height="4" rx="2" fill="${color}"/>`;
    }

    if (active) {
      svg += `<circle cx="${cx}" cy="${dotY}" r="${dotR + 4}" fill="none" stroke="#4ADE80" stroke-width="3"/>`;
      svg += `<circle cx="${cx}" cy="${dotY}" r="${dotR}" fill="white"/>`;
      svg += `<circle cx="${cx}" cy="${dotY}" r="6" fill="#0B6E4F"/>`;
    } else if (done) {
      svg += `<circle cx="${cx}" cy="${dotY}" r="${dotR}" fill="#4ADE80"/>`;
      svg += `<path d="M${cx-6} ${dotY} L${cx-1} ${dotY+5} L${cx+7} ${dotY-5}" fill="none" stroke="#064A35" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;
    } else {
      svg += `<circle cx="${cx}" cy="${dotY}" r="${dotR}" fill="rgba(255,255,255,0.2)"/>`;
    }
  }

  // Phase separators
  for (const endIdx of PHASE_END_IDX) {
    svg += `<rect x="${dotStartX + endIdx*dotSpacing + dotR + 20}" y="${dotY-30}" width="2" height="60" rx="1" fill="rgba(255,255,255,0.15)"/>`;
  }

  // Progress bar
  const barW = W - 160;
  svg += `<rect x="80" y="${H-60}" width="${barW}" height="8" rx="4" fill="rgba(255,255,255,0.15)"/>`;
  svg += `<rect x="80" y="${H-60}" width="${Math.round(barW * ((activeIdx+1)/STAGE_COUNT))}" height="8" rx="4" fill="#4ADE80"/>`;

  svg += `</svg>`;
  return Buffer.from(svg);
}

// Pre-generate one image per stage + 1 default on startup
async function preGenerateOgImages() {
  try {
    for (let i = 0; i < STAGE_COUNT; i++) {
      const svgBuf = buildOgSvg(i);
      ogImageCache[i] = await sharp(svgBuf).png().toBuffer();
      console.log(`[og-image] Pre-generated stage ${i} (${OG_STAGE_ORDER[i]}): ${ogImageCache[i].length} bytes`);
    }
    // Default image (no active stage — all dim)
    const defaultSvg = buildOgSvg(-1);
    ogImageCache[-1] = await sharp(defaultSvg).png().toBuffer();
    console.log(`[og-image] Pre-generated default: ${ogImageCache[-1].length} bytes`);
    console.log(`[og-image] All ${STAGE_COUNT + 1} images ready`);
  } catch (err) {
    console.error("[og-image] Pre-generation failed:", err.message);
  }
}

app.get("/og-image.png", async (req, res) => {
  const uid = req.query.p;
  let activeIdx = -1;

  if (uid) {
    try {
      const cached = await findPatientByUidCache(uid);
      if (cached) {
        const code = cached.stage_code || "0B";
        activeIdx = OG_STAGE_ORDER.indexOf(code);
        if (activeIdx === -1) activeIdx = NON_VISIBLE_MAP[code] ?? 0;
      }
    } catch (e) {
      console.error("[og-image] Lookup error:", e.message);
    }
  }

  const png = ogImageCache[activeIdx] || ogImageCache[-1];
  if (png) {
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "public, max-age=300");
    res.send(png);
  } else {
    // Images not ready yet (server just started)
    res.set("Content-Type", "image/svg+xml");
    res.send(buildOgSvg(activeIdx));
  }
});

// ─── Portal page with dynamic Open Graph meta for iPhone previews ───
app.get("/portal", async (req, res) => {
  const uid = req.query.p;
  
  let ogTitle = "Medically Modern — Patient Portal";
  let ogDescription = "Check your onboarding progress and stay updated on your equipment order.";
  let ogImage = uid
    ? `https://patient-portal-backend-production.up.railway.app/og-image.png?p=${uid}`
    : "https://patient-portal-backend-production.up.railway.app/og-image.png";
  
  if (uid) {
    try {
      // Try cache first, then Monday
      let patient = await findPatientByUidCache(uid);
      if (!patient) {
        const mondayPatient = await lookupPatientByUid(uid);
        if (mondayPatient) {
          const stageCol = mondayPatient.column_values.find(c =>
            c.id === "color_mm1wyr92" || c.id === "color_mm1ws96t"
          );
          let currentStage = null;
          if (stageCol?.value) {
            try {
              const parsed = JSON.parse(stageCol.value);
              const stageKey = `${mondayPatient.boardId}:${parsed.index}`;
              currentStage = STAGE_MAP[stageKey];
            } catch (e) {}
          }
          if (!currentStage) currentStage = REFERRAL_RECEIVED;
          patient = {
            name: mondayPatient.name,
            stage_label: currentStage.label,
            stage_code: currentStage.code,
            phase: String(currentStage.phase),
            message: MESSAGES[currentStage.id] || ""
          };
        }
      }
      
      if (patient) {
        const name = (patient.name || "").replace(/^\[TEST\]\s*/, "").split(" ")[0];
        const stageLabel = patient.stage_label || "In Progress";
        const phase = parseInt(patient.phase || "0");
        
        // Count progress
        const allStages = STAGE_COUNT; // total visible stages
        const code = patient.stage_code || "0B";
        let stageIdx = OG_STAGE_ORDER.indexOf(code);
        if (stageIdx === -1) {
          // Non-visible stage, approximate
          stageIdx = NON_VISIBLE_MAP[code] ?? 0;
        }
        const stepNum = stageIdx + 1;
        
        ogTitle = name ? `${name} — ${stageLabel}` : stageLabel;
        ogDescription = `Step ${stepNum} of ${allStages}: ${patient.message || stageLabel}`;
      }
    } catch (err) {
      console.error("[portal] OG lookup error:", err.message);
    }
  }
  
  // Serve the frontend HTML with injected OG meta tags
  const ogTags = `
    <meta property="og:type" content="website">
    <meta property="og:title" content="${ogTitle.replace(/"/g, '&quot;')}">
    <meta property="og:description" content="${ogDescription.replace(/"/g, '&quot;')}">
    <meta property="og:site_name" content="Medically Modern">
    <meta property="og:image" content="${ogImage}">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${ogTitle.replace(/"/g, '&quot;')}">
    <meta name="twitter:description" content="${ogDescription.replace(/"/g, '&quot;')}">
    <meta name="apple-mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-title" content="Medically Modern">
  `;
  
  // Read the HTML template and inject OG tags after <head>
  const html = PORTAL_HTML.replace('<head>', '<head>' + ogTags);
  
  res.set('Content-Type', 'text/html');
  res.send(html);
});

// Listens only when run as the server (`npm start` / `node src/index.js`), so
// the tests in test/ can load the app and drive its routes without a port.
if (require.main === module) {
  // A crash pushes one alert with its error, then exits 1 as before (alertWatch.js).
  installCrashAlerts();
  app.listen(PORT, async () => {
    console.log(`Portal backend running on port ${PORT}`);
    console.log(`Monday: ${process.env.MONDAY_TOKEN ? "configured" : "MISSING"}`);
    console.log(`Redis: ${process.env.REDIS_URL ? "configured" : "MISSING (will fall back to Monday API)"}`);
    // While the Welcome Call texts are in test or on, make sure Monday is sending
    // their two columns here (src/welcomeTexts.js). Not awaited: it logs its own
    // outcome and never throws.
    // Without these no webhook is accepted or no text goes out: say so (names only).
    const missing = missingSettings();
    if (missing.length) {
      console.error(`[startup] Missing required settings: ${missing.join(", ")}`);
      alertNow({
        kind: "started-without-settings", level: "error", what: "started without required settings",
        impact: "Monday webhooks are refused or intake / Welcome Call texts fail until the variables are set.",
        check: "The Railway variables of patient-intake-texts-backend (names in the alert; Josh changes them)",
        detail: `Missing: ${missing.join(", ")}`,
      });
    }
    if (welcomeTextsMode(process.env) !== "off") {
      ensureWelcomeTextWebhooks({ mondayQuery, secret: process.env.MONDAY_WEBHOOK_SECRET });
    }
    // Pre-generate OG preview images (10 PNGs cached in memory)
    await preGenerateOgImages();
  });
}

module.exports = { app };
