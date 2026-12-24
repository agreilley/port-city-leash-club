// functions/lib/email.js
//
// Shared send helper for automated, templated email via Resend — the
// launch-critical requester-facing emails (request received, welcome,
// booking confirmed). Deliberately NOT used for sendMemberMessage (the
// admin's free-text composer), logConversationMessage, gmailSyncPoll, or
// anything in the Gmail OAuth flow — those stay on Gmail exactly as they
// are so replies keep landing in the connected mailbox and the admin inbox.
//
// Node 20's built-in fetch talks to the Resend REST API directly rather
// than pulling in the `resend` npm package — this is a handful of plain
// HTTP calls with our own retry policy on top, not enough surface to
// justify a new dependency next to the existing lean stripe/twilio/
// googleapis set.

const { defineSecret } = require('firebase-functions/params');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

// Set via: firebase functions:secrets:set RESEND_API_KEY
const RESEND_API_KEY = defineSecret('RESEND_API_KEY');

const FROM_ADDRESS = 'Port City Leash Club <hello@portcityleashclub.com>';
const DEFAULT_REPLY_TO = 'hello@portcityleashclub.com';
// Recipient for internal, admin-facing notifications (e.g. billing-needs-review) —
// as opposed to every other template above, which sends TO a member/customer.
// Named separately from FROM_ADDRESS/DEFAULT_REPLY_TO even though it's the
// same address today, since it means something different: this is who
// receives, not who a reply goes to.
const ADMIN_EMAIL = 'hello@portcityleashclub.com';

// Each module exports { subject(data), html(data), text(data) }.
const TEMPLATES = {
  'membership-request-received': require('../templates/membership-request-received'),
  'service-request-received': require('../templates/service-request-received'),
  'portal-service-request-received': require('../templates/portal-service-request-received'),
  'portal-service-confirmed': require('../templates/portal-service-confirmed'),
  'portal-reservation-confirmed': require('../templates/portal-reservation-confirmed'),
  'portal-membership-confirmed': require('../templates/portal-membership-confirmed'),
  'walk-confirmed': require('../templates/walk-confirmed'),
  'portal-walk-request-received': require('../templates/portal-walk-request-received'),
  // member-welcome: superseded by portal-access (fires earlier, at
  // meet-greet completion, for membership_request AND net-new
  // service_request). Still registered because sendOnboardingEmail's
  // kind:'member' branch and admin/dashboard.html's saveMember() still call
  // it — remove both this line and functions/templates/member-welcome.js
  // together, in the same change that cuts admin/dashboard.html over to
  // completeMeetGreetAndCreateAccount, not before.
  'member-welcome': require('../templates/member-welcome'),
  'portal-access': require('../templates/portal-access'),
  'referral-code-delivery': require('../templates/referral-code-delivery'),
  'referral-invite': require('../templates/referral-invite'),
  'referral-credit-earned': require('../templates/referral-credit-earned'),
  'waitlist-area-accepted': require('../templates/waitlist-area-accepted'),
  'billing-needs-review': require('../templates/billing-needs-review'),
  'vacation-hold': require('../templates/vacation-hold'),
  'vacation-hold-resumed': require('../templates/vacation-hold-resumed'),
  'visit-completed': require('../templates/visit-completed'),
  'walk-completed': require('../templates/walk-completed'),
  'request-declined': require('../templates/request-declined'),
  'reservation-canceled-refund': require('../templates/reservation-canceled-refund'),
  'event-ticket-confirmed': require('../templates/event-ticket-confirmed'),
  'event-ticket-cancelled': require('../templates/event-ticket-cancelled'),
  'monthly-schedule-reminder': require('../templates/monthly-schedule-reminder'),
  'walk-reschedule-update': require('../templates/walk-reschedule-update'),
  'walk-extension-declined': require('../templates/walk-extension-declined'),
  'stay-wrap-up': require('../templates/stay-wrap-up'),
  'meet-greet-reminder': require('../templates/meet-greet-reminder'),
  'walker-schedule-update': require('../templates/walker-schedule-update'),
  'gift-package-purchased': require('../templates/gift-package-purchased'),
  'gift-package-delivered': require('../templates/gift-package-delivered'),
  'gift-package-admin': require('../templates/gift-package-admin'),
  'password-setup': require('../templates/password-setup'),
};

const MAX_ATTEMPTS = 3;
// Delay before attempt 2 and attempt 3, respectively — exponential, capped
// well under any Cloud Functions timeout concern.
const RETRY_DELAY_MS = [500, 1000];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Calls the Resend API, retrying on 5xx and 429 responses, AND on a
// network-level failure underneath the HTTP layer (DNS, timeout, connection
// reset) — that's exactly the transient case retry exists for, just not an
// HTTP status. A 4xx other than 429 means something about the request
// itself is wrong (bad address, bad payload) and will fail identically on
// retry, so that's still returned immediately instead of wasted.
async function sendToResendWithRetry(payload, apiKey) {
  let lastError = 'Unknown error';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      lastError = `Network error calling Resend: ${e.message}`;
      if (attempt === MAX_ATTEMPTS) {
        return { ok: false, error: lastError, attempts: attempt };
      }
      await sleep(RETRY_DELAY_MS[attempt - 1]);
      continue;
    }

    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      return { ok: true, id: json.id || null, attempts: attempt };
    }

    const bodyText = await res.text().catch(() => '');
    lastError = `Resend API ${res.status}: ${bodyText.slice(0, 500)}`;
    const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
    if (!retryable || attempt === MAX_ATTEMPTS) {
      return { ok: false, error: lastError, attempts: attempt };
    }
    await sleep(RETRY_DELAY_MS[attempt - 1]);
  }
  return { ok: false, error: lastError, attempts: MAX_ATTEMPTS };
}

// sendEmail({ to, template, data, replyTo, idempotencyKey, from, headers })
//
// `from` overrides FROM_ADDRESS for the few emails that come from Alison
// personally rather than the business (the walker schedule update).
// `headers` passes extra email headers straight to Resend — used for
// List-Unsubscribe on the Refer a Friend invite, the one email we send to
// someone who never signed up with us.
//
// Renders `template` with `data` and sends it. Never throws — every caller
// treats a failed send as a warning, never a rollback of whatever real
// action (a new submission, a new member) triggered it, the same contract
// every existing sendGmailMessage caller already follows. Logs every send
// attempt to emailLog; when idempotencyKey is given and a PRIOR attempt
// under that same key already succeeded, this is a no-op that returns the
// original result instead of sending a second email (a retried Firestore
// trigger delivery is the main case this guards against).
async function sendEmail({ to, template, data, replyTo, idempotencyKey, from, headers }) {
  const db = getFirestore();

  if (!to) {
    const error = 'sendEmail: "to" is required';
    console.error(error);
    return { ok: false, id: null, error };
  }
  const templateModule = TEMPLATES[template];
  if (!templateModule) {
    const error = `sendEmail: unknown template "${template}"`;
    console.error(error);
    return { ok: false, id: null, error };
  }

  // Deterministic doc ID when there's an idempotency key to key on (mirrors
  // every other .create()/deterministic-ID idempotency guard in this
  // codebase) so the "already sent?" check is a single .get(), not a query.
  // Without one, there's nothing to dedupe against, so a plain random ID.
  const logRef = idempotencyKey ? db.collection('emailLog').doc(idempotencyKey) : db.collection('emailLog').doc();

  if (idempotencyKey) {
    const existing = await logRef.get();
    if (existing.exists && existing.data().status === 'sent') {
      const prior = existing.data();
      return { ok: true, id: prior.resendId || null, error: null };
    }
    // Doesn't exist, or exists but failed — a failed send is retryable,
    // only a succeeded one blocks a re-send.
  }

  let subject, html, text;
  try {
    // Awaited uniformly even though only the walk-slot templates' html/text are
    // actually async (formatWalkTimeSlot's dynamic import of time-slots.js —
    // see functions/templates/_layout.js) — await on a plain synchronous
    // return from every other template is a no-op, not a behavior change.
    subject = await templateModule.subject(data || {});
    html = await templateModule.html(data || {});
    text = await templateModule.text(data || {});
  } catch (e) {
    const error = `sendEmail: template "${template}" failed to render: ${e.message}`;
    console.error(error);
    await logRef.set({
      to, template, resendId: null, status: 'failed', attempts: 0, error,
      sentAt: null, idempotencyKey: idempotencyKey || null,
      createdAt: FieldValue.serverTimestamp(),
    }, { merge: true }).catch(() => {});
    return { ok: false, id: null, error };
  }

  const result = await sendToResendWithRetry({
    from: from || FROM_ADDRESS,
    to: [to],
    reply_to: replyTo || DEFAULT_REPLY_TO,
    subject,
    html,
    text,
    ...(headers ? { headers } : {}),
  }, RESEND_API_KEY.value());

  await logRef.set({
    to,
    template,
    resendId: result.id || null,
    status: result.ok ? 'sent' : 'failed',
    attempts: result.attempts,
    error: result.error || null,
    sentAt: result.ok ? FieldValue.serverTimestamp() : null,
    idempotencyKey: idempotencyKey || null,
    createdAt: FieldValue.serverTimestamp(),
    // Stored so admin/dashboard.html's Email Log view can show what was
    // actually sent, not just that something was — the rendered content
    // was previously built here, handed to Resend, and discarded. text
    // isn't shown anywhere yet, but it's a few hundred bytes and matches
    // subject/html for free rather than needing a second migration if a
    // plain-text view is ever added.
    subject, html, text,
  }, { merge: true }).catch((e) => {
    console.error(`sendEmail: failed to write emailLog for ${template} -> ${to}:`, e.message);
  });

  if (!result.ok) {
    console.error(`sendEmail: ${template} -> ${to} failed after ${result.attempts} attempt(s): ${result.error}`);
  }

  return { ok: result.ok, id: result.id || null, error: result.error || null };
}

// TEMPLATES is exported alongside sendEmail so dev/render-emails.js (a local
// preview tool, never deployed) can render every registered template
// directly from the same registry real sends use — there's no separate
// list to fall out of sync with this one.
module.exports = { sendEmail, RESEND_API_KEY, ADMIN_EMAIL, TEMPLATES };
