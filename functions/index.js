// functions/index.js
//
// Port City Leash Club — Stripe payment backend.
//
// Payment model (revised August 2026 — see individual function comments for
// the pieces that changed):
//   - No card is ever collected on the public request forms. A meet & greet
//     happens first; only once admin marks it complete does an account get
//     created (completeMeetGreetAndCreateAccount) — no billing yet, just an
//     account and a portal-access email.
//   - The member adds a card themselves, in the portal, after that email
//     (createAuthenticatedSetupIntent + confirmCardOnFile). That's the ONLY
//     place a card is ever captured now — no request form does it anymore.
//   - Billing then starts automatically the moment BOTH a card is on file
//     AND (for a one-time service/overnight booking) dates are confirmed —
//     whichever finishes second (finalizeSubmissionIfReady). A returning
//     member already has a card, so in practice this fires the instant
//     admin confirms their dates, same as before in effect, just routed
//     through this shared path instead of charging inline.
//   - Walk memberships: recurring monthly charge on the 1st of the month,
//     starting the month after the membership is confirmed — unchanged.
//
// None of the charge functions below run automatically from an admin
// click anymore in every case — finalizeSubmissionIfReady can also fire
// from confirmCardOnFile, a MEMBER's own portal action. Every path still
// requires a human confirmation somewhere upstream of it, though: the
// meet & greet gate (server-enforced) before an account ever exists, and
// dates admin-confirmed before a one-time booking is billable.

const crypto = require('crypto');
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, FieldPath, Timestamp } = require('firebase-admin/firestore');
const { sendEmail, RESEND_API_KEY, ADMIN_EMAIL } = require('./lib/email');
const { buildMeetGreetIcs } = require('./lib/meet-greet-ics');
const {
  cleanSubscription, activeMeetGreet, dueReminder, reminderMessage, changeMessage,
  requestMessage, submissionPaymentMessage, billingMessage, overdueWork, overdueMessage, unassignedMessage,
} = require('./lib/admin-push');

initializeApp();
const db = getFirestore();

// Billing (M-1): the five sensitive billing fields live in
// members/{id}/private/billing, OFF the member doc, so walkers (who can read
// member docs) never see them. Written ONLY here via the Admin SDK. This
// helper is the single source of that path.
function billingRef(memberId) {
  return db.collection('members').doc(memberId).collection('private').doc('billing');
}

// Set this once via:
//   firebase functions:secrets:set STRIPE_SECRET_KEY
// Never hardcode the real key here or commit it to the repo.
const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');

// Set this once via:
//   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
// Value comes from the Stripe Dashboard endpoint's "Signing secret" — never
// hardcode it here or commit it to the repo.
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');

function stripeClient(key) {
  // Lazy-require so the Stripe SDK is only loaded inside a function
  // invocation, once the secret is available.
  return require('stripe')(key);
}

// Per-walk Stripe Price ID (LIVE mode) for the flat member rate. Every
// recurring member (tier: 'Member') is billed the same per-walk price now —
// the old three-tier map (Essential/Standard/Daily) is retired. 'tier' still
// carries a second, unrelated concept: 'Travel' means a one-time/pet-sitting
// client with no recurring subscription at all, and is intentionally never
// resolved against this constant.
//
// This is a per-unit recurring monthly price: the subscription is created
// with an explicit quantity (walk days in the billed month) and
// syncMonthlyWalkQuantities updates that quantity on the 1st. A metered
// price would reject quantity and break both paths.
//
// This is the ONLY place the Price ID lives. admin/dashboard.html used to keep a
// duplicate copy and pass priceId in with the call, which meant a tier missing
// or stale on the client silently skipped billing for that member. The client
// now sends nothing but the member, and the tier is resolved from the member
// document here. (A literal shared module isn't possible: Firebase uploads only
// the functions/ directory, and the browser can't import from it.)
const MEMBER_PRICE_ID = 'price_1U3NghBYaaTA3vAvHzpaaHmg'; // $27/walk flat rate

// Resolves a member's tier to their per-walk Stripe Price ID. Returns null
// for the expected, non-error case ('Travel' — one-time/pet-sitting clients
// never get a subscription), and THROWS for anything else that isn't
// 'Member' — a stale/garbage tier value is a data problem, not a normal
// skip, and every caller below needs to know the difference rather than
// silently treating both cases as "nothing to bill."
function resolveMemberPriceId(tier) {
  if (tier === 'Member') return MEMBER_PRICE_ID;
  if (tier === 'Travel') return null;
  throw new HttpsError('failed-precondition', `Unrecognized member tier "${tier || ''}" — expected "Member" or "Travel".`);
}

const WEEKDAY_NUMBERS = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

// Which day-numbers in a given calendar month land on one of a member's
// scheduled walk days (["monday", "wednesday"]), from fromDay through the
// end of the month. fromDay defaults to 1 (the whole month); callers pass
// a later fromDay to prorate a partial period — the first billed month, or
// the remainder of a month a paused member resumes into.
//
// Single source of truth for "which dates count this period" — both the
// Stripe billing quantity (countWalkDaysInMonth, below) and walk-document
// generation (generateWalksForMember) derive from this exact list, so they
// can't drift out of sync with each other.
function datesMatchingWeekdaysInMonth(walkDays, year, monthIndex, fromDay = 1) {
  const targetDayNumbers = new Set((walkDays || []).map(d => WEEKDAY_NUMBERS[(d || '').toLowerCase()]).filter(n => n !== undefined));
  if (!targetDayNumbers.size) return [];
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const days = [];
  for (let day = Math.max(fromDay, 1); day <= daysInMonth; day++) {
    if (targetDayNumbers.has(new Date(Date.UTC(year, monthIndex, day)).getUTCDay())) days.push(day);
  }
  return days;
}

// How many times a member's scheduled walk days fall within a given
// calendar month — this is the subscription quantity, since each Price is
// unit-priced per walk, not a flat monthly fee. Thin wrapper so the two
// existing billing callers see zero behavior change from the extraction.
function countWalkDaysInMonth(walkDays, year, monthIndex, fromDay = 1) {
  return datesMatchingWeekdaysInMonth(walkDays, year, monthIndex, fromDay).length;
}

// Normalize a Firestore Timestamp / Date / "YYYY-MM-DD" string to a Date.
// The string branch is a fallback for pre-existing docs written before
// start dates were stored as Timestamps.
function toDateOrNull(value) {
  if (!value) return null;
  const d = value.toDate ? value.toDate() : new Date(value);
  return isNaN(d) ? null : d;
}

// The day of `year`/`monthIndex` a member's billing and walk generation
// should start from. Normally 1 (the whole month), but a member whose
// membership starts partway through THIS month is only billed for — and
// only gets walks on — the days from their start date onward.
//
// Both scheduled jobs on the 1st and createMembershipSubscription derive
// fromDay through this one function. They used to disagree: the
// subscription honored the requested start date, then the two jobs on the
// 1st both recomputed from day 1 and silently reverted it — re-billing the
// full month and generating a walk before the member had agreed to start.
function firstBilledMonthFromDay(startDateValue, year, monthIndex) {
  const start = toDateOrNull(startDateValue);
  if (!start) return 1;
  if (start.getUTCFullYear() !== year || start.getUTCMonth() !== monthIndex) return 1;
  return start.getUTCDate();
}

// Strict "YYYY-MM-DD" parser used for member-supplied dates (vacation hold).
// Rejects anything that isn't that exact format AND rejects calendar dates
// that don't actually exist (e.g. "2026-02-30") by round-tripping through
// Date.UTC and checking the parts survived unchanged — new Date(str) alone
// would silently normalize an invalid date instead of catching it. Returns
// noon UTC (not midnight) for the same day-shift-avoidance reason
// generateWalksForMember uses noon for its own dates.
function parseIsoDateStrict(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  const [year, month, day] = str.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d;
}

// Convert a wall-clock date/time in America/New_York to the equivalent UTC
// Date, accounting for EDT/EST automatically — Stripe's billing_cycle_anchor
// is a literal UTC instant, not a timezone-aware "local" time, so a fixed
// UTC offset would be wrong for half the year. Cloud Functions' Node.js
// runtime ships full ICU data, so Intl.DateTimeFormat has real tz support.
function easternTimeToUtc(year, monthIndex, day, hour, minute) {
  const approx = new Date(Date.UTC(year, monthIndex, day, hour, minute, 0));
  const offsetPart = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    timeZoneName: 'shortOffset',
  }).formatToParts(approx).find(p => p.type === 'timeZoneName').value; // "GMT-4" or "GMT-5"
  const offsetHours = parseInt(offsetPart.replace('GMT', ''), 10);
  return new Date(Date.UTC(year, monthIndex, day, hour - offsetHours, minute, 0));
}

// The reverse of easternTimeToUtc: given any UTC instant, what calendar date
// is it on the business's own clock? Reading a Date's own getUTCDate()/
// getUTCMonth() answers "what calendar date in UTC", which is only the same
// answer for an instant that isn't within a few hours of UTC midnight — true
// today for every pauseEndDate (parseIsoDateStrict stamps noon UTC
// specifically to stay clear of that boundary), but this makes the "what
// date is this in America/New_York" question answered explicitly rather
// than relying on that margin, for any instant this might ever be called on.
function easternDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parseInt(parts.find(p => p.type === type).value, 10);
  return { year: get('year'), monthIndex: get('month') - 1, day: get('day') };
}

// Create the actual walks/{memberId}_{date} documents for a member's
// scheduled walk days in one month, from fromDay through month end.
// Deterministic IDs (not addDoc-style random ones) make this naturally
// idempotent — .create() throws ALREADY_EXISTS instead of overwriting a
// walk that's since been reassigned, rescheduled, extended, or completed,
// so it's always safe to re-run without a separate existence check *and*
// without ever clobbering real operational state. Individual per-date
// writes, not a single batch — a batch's create-if-not-exists would fail
// the whole batch the moment one date already exists, which defeats the
// point of being safe to re-run.
async function generateWalksForMember(memberId, member, year, monthIndex, fromDay) {
  if (!member.defaultTimeSlot) {
    return { created: 0, skipped: 0, failed: 0, blocked: 'no-time-slot' };
  }

  const days = datesMatchingWeekdaysInMonth(member.defaultWalkDays, year, monthIndex, fromDay);
  let created = 0, skipped = 0, failed = 0;

  for (const day of days) {
    const dateStr = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const docId = `${memberId}_${dateStr}`;
    try {
      await db.collection('walks').doc(docId).create({
        memberId,
        // Noon UTC, same convention as submitAddWalk() — avoids the date
        // shifting a day back when re-read in US timezones.
        date: Timestamp.fromDate(new Date(Date.UTC(year, monthIndex, day, 12, 0, 0))),
        timeSlot: member.defaultTimeSlot,
        walkerId: member.assignedWalkerId || null,
        notes: '',
        status: 'scheduled',
        createdAt: FieldValue.serverTimestamp(),
      });
      created++;
    } catch (e) {
      if (e.code === 6 /* ALREADY_EXISTS */) {
        skipped++;
      } else {
        failed++;
        console.error(`generateWalksForMember: ${docId} failed:`, e.message);
      }
    }
  }

  return { created, skipped, failed, blocked: null };
}

async function assertIsAdmin(auth) {
  if (!auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }
  const adminDoc = await db.collection('admins').doc(auth.uid).get();
  if (!adminDoc.exists) {
    throw new HttpsError('permission-denied', 'Admin access required.');
  }
}

// createSetupIntent removed — card capture no longer happens at public-form
// signup. Its only callers were membership-request.html and
// service-request.html (via firebase-payments.js, also removed), both cut
// over to the portal-based flow below in this same change. No submission
// can carry stripeCustomerId anymore; see createAuthenticatedSetupIntent's
// own header for the replacement flow.

// ─────────────────────────────────────────────────────────────────────────
// 1a-ii/1a-iii. Authenticated card capture — the ONLY card-capture path now.
// A card is added from the member portal AFTER account creation, never on
// the public request forms — createSetupIntent and the forms' card-capture
// UI were both removed together, in one deploy (an unbillable request in a
// gap between the two would have been worse than the brief window of
// leaving either one stale).
//
// AUTH BOUNDARY — read this before touching either function below. Neither
// one EVER accepts a memberId/uid from the client. Both derive the member
// entirely from request.auth.uid, the subject of the server-verified
// Firebase Auth ID token — not a value the caller can set by passing
// something different in the request body. There is no parameter on
// either function through which a caller could name someone else's
// account. A valid token only ever authenticates as its own subject; it
// grants nothing toward another uid's billing, memberId or not.
// ─────────────────────────────────────────────────────────────────────────

// createAuthenticatedSetupIntent: starts a card save for the CALLER's own
// account. Reuses their existing Stripe customer (read from their own
// billing subdoc) if they have one already — a repeat call, e.g. "replace
// my card" — or creates a new one from their OWN member doc's name/email,
// never client-supplied, so a caller can't cause a Stripe customer to be
// created under someone else's name or email either.
//
// The only Firestore write here is stripeCustomerId, onto
// members/{request.auth.uid}/private/billing — never cardOnFile:true. A
// SetupIntent existing is not a card on file; that only becomes true once
// Stripe confirms it succeeded, in confirmCardOnFile below. (Two rapid
// double-clicks with no customer yet on file could each create a Stripe
// customer before either write lands — a real but low-stakes race: worst
// case is one harmless orphaned customer object, never a wrong-account
// write, so not worth a transaction here.)
exports.createAuthenticatedSetupIntent = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  const uid = request.auth.uid;

  const memberSnap = await db.collection('members').doc(uid).get();
  const member = memberSnap.data();
  if (!member) throw new HttpsError('not-found', 'No member account found for this login.');
  if (!member.email) throw new HttpsError('failed-precondition', 'This account has no email on file.');

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const billing = billingRef(uid);
  const billingSnap = await billing.get();
  let customerId = billingSnap.data()?.stripeCustomerId || null;

  if (!customerId) {
    const customer = await stripe.customers.create({ name: member.name || undefined, email: member.email });
    customerId = customer.id;
    await billing.set({ stripeCustomerId: customerId }, { merge: true });
  }

  const setupIntent = await stripe.setupIntents.create({
    customer: customerId,
    payment_method_types: ['card'],
  });

  return { clientSecret: setupIntent.client_secret };
});

// confirmCardOnFile: members/{id}/private/billing only ever accepts writes
// from the Admin SDK (firestore.rules: allow write: if false), so this
// exists purely to make that write — gated on independently verifying
// with STRIPE, never trusting the client's say-so, that a real SetupIntent
// actually succeeded AND belongs to the Stripe customer THIS uid's own
// billing doc already points at (the one createAuthenticatedSetupIntent
// wrote, from their own server-derived email).
//
// That customer-match check is the actual security boundary: without it, a
// caller who supplied a different, genuinely-succeeded setupIntentId — a
// stale one of their own from before a customer change, or one obtained
// some other way — could get their OWN account marked cardOnFile:true
// without their own card ever having been attached to their own Stripe
// customer. With it, the only thing this call can ever do is confirm a
// SetupIntent this exact uid's own prior createAuthenticatedSetupIntent
// call itself created.
//
// Also sets the newly-attached payment method as the Stripe customer's
// default, so a "replace my card" call actually results in future charges
// using the new card — chargeCurrentMonthWalks and chargeCustomerCard both
// currently take paymentMethods.list()'s first result, which is otherwise
// an ambiguous way to land on "the card just added" versus an older one.
exports.confirmCardOnFile = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  const uid = request.auth.uid;
  const { setupIntentId } = request.data || {};
  if (!setupIntentId) throw new HttpsError('invalid-argument', 'setupIntentId is required.');

  const billing = billingRef(uid);
  const billingSnap = await billing.get();
  const billingData = billingSnap.data();
  if (!billingData?.stripeCustomerId) {
    throw new HttpsError('failed-precondition', 'No card setup in progress for this account.');
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);

  if (setupIntent.status !== 'succeeded') {
    throw new HttpsError('failed-precondition', `Card setup hasn't succeeded yet (status: ${setupIntent.status}).`);
  }
  if (setupIntent.customer !== billingData.stripeCustomerId) {
    throw new HttpsError('permission-denied', "This card setup doesn't belong to this account.");
  }

  if (setupIntent.payment_method) {
    await stripe.customers.update(setupIntent.customer, {
      invoice_settings: { default_payment_method: setupIntent.payment_method },
    });

    // Detach every OTHER payment method still attached to this customer, so
    // "replace my card" actually leaves at most one card attached rather
    // than accumulating stale ones — see NEEDS_REVIEW_LABELS.
    // multiple_payment_methods_attached in admin/dashboard.html for why
    // more than one attached card is a real charging risk, not just
    // clutter: chargeCustomerCard and friends charge whichever card Stripe's
    // list() happens to return first, not the invoice_settings default set
    // above. A detach failure here does NOT roll back the new default — the
    // new card is already correctly in place and already the right thing to
    // charge — it only means a stale, unused card stays attached until an
    // admin cleans it up manually, so this logs and flags for review rather
    // than throwing.
    try {
      const existing = await stripe.paymentMethods.list({ customer: setupIntent.customer, type: 'card' });
      const stale = existing.data.filter(pm => pm.id !== setupIntent.payment_method);
      for (const pm of stale) {
        await stripe.paymentMethods.detach(pm.id);
      }
    } catch (e) {
      console.error(`confirmCardOnFile: failed to detach stale payment method(s) for ${uid}:`, e.message);
      await billing.set({
        needsReview: true,
        needsReviewReason: 'stale_payment_method_detach_failed',
      }, { merge: true }).catch(() => {});
    }
  }

  await billing.set({
    cardOnFile: true,
    cardOnFileAt: FieldValue.serverTimestamp(),
    // A card being added directly resolves the one needsReview reason
    // whose entire premise is "there's no card yet" — without this, that
    // flag (and admin's "No card on file" badge) sat there forever even
    // after a member added a real card, since nothing else ever cleared
    // it. Scoped to that one reason only — every other needsReview reason
    // (a failed charge, a detach failure, etc.) is left exactly as-is;
    // this isn't a general "clear all flags on any card write" reset.
    ...(billingData?.needsReviewReason === 'no_card_on_file' ? { needsReview: false, needsReviewReason: null } : {}),
  }, { merge: true });

  // Card-on-file trigger for finalizeSubmissionIfReady (the other trigger
  // is markDatesConfirmed, below). Member-scoped, not submission-scoped —
  // this uid can have more than one submission waiting on a card
  // (membership_request is ready the instant cardOnFile is true; a
  // service_request/overnight_request also needs its OWN datesConfirmedAt)
  // — so every one of this member's still-open submissions gets checked,
  // not just a single id this function was never given.
  //
  // Two separate equality-only queries, not one query with
  // status in ['pending', 'account_created'] — this file already leans on
  // "equality-only compound queries need no composite index" elsewhere
  // (see runGenerateWalkerPayout's walkerId+status query), a guarantee that
  // doesn't extend as cleanly to an equality field combined with an `in`
  // clause. Two known-safe queries avoid finding out the hard way against
  // a live index.  finalizeSubmissionIfReady's own type/status re-checks
  // make a doc showing up in both irrelevant — it can't.
  const [pendingSnap, accountCreatedSnap] = await Promise.all([
    db.collection('submissions').where('memberId', '==', uid).where('status', '==', 'pending').get(),
    db.collection('submissions').where('memberId', '==', uid).where('status', '==', 'account_created').get(),
  ]);
  for (const doc of [...pendingSnap.docs, ...accountCreatedSnap.docs]) {
    await finalizeSubmissionIfReady(doc.id);
  }

  return { success: true };
});

// getCardOnFile: live read of the caller's own saved card, straight from
// Stripe — nothing beyond the existing cardOnFile boolean is ever stored in
// Firestore. Returns { card: null } when there's no card on file (no
// customer yet, or a customer with nothing attached) rather than throwing,
// since that's an expected, normal state for the account page's empty
// state — not an error.
//
// Auth boundary: uid is request.auth.uid alone, same as
// createAuthenticatedSetupIntent/confirmCardOnFile above — a caller can
// only ever resolve their OWN billing doc's stripeCustomerId, never
// anyone else's.
//
// Two defensive side effects, both cheap given the paymentMethods.list()
// call this needs anyway, both Admin-SDK writes (firestore.rules already
// makes that the only way to write private/billing):
//   1. If Stripe shows MORE than one attached card, confirmCardOnFile's
//      detach-on-replace above should make that impossible going forward,
//      but this flags it rather than silently trusting data[0] — see
//      NEEDS_REVIEW_LABELS.multiple_payment_methods_attached in
//      admin/dashboard.html, which spells out why that's a real
//      wrong-card-gets-charged risk, not just clutter.
//   2. If Stripe and the stored cardOnFile boolean disagree, correct the
//      boolean. Every charge function in this file reads that flag —
//      letting it drift from what Stripe actually has attached is worse
//      than a stale read.
// Shared by getCardOnFile (self-service, below) and adminGetCardOnFile
// (admin-service, further down) — both need the exact same "ask Stripe,
// then self-heal Firestore" logic for a given uid, just resolved from a
// different source (the caller's own auth vs. an admin-supplied memberId).
// Keeping one copy means the self-healing behavior described below can
// never drift between the two call sites.
async function resolveCardOnFile(uid, stripe) {
  const billing = billingRef(uid);
  const billingSnap = await billing.get();
  const billingData = billingSnap.data();
  const stripeCustomerId = billingData?.stripeCustomerId;
  if (!stripeCustomerId) return { card: null };

  const paymentMethods = await stripe.paymentMethods.list({ customer: stripeCustomerId, type: 'card' });

  if (paymentMethods.data.length > 1) {
    console.error(`resolveCardOnFile: Stripe customer ${stripeCustomerId} (member ${uid}) has ${paymentMethods.data.length} attached cards — expected at most 1.`);
    await billing.set({
      needsReview: true,
      needsReviewReason: 'multiple_payment_methods_attached',
    }, { merge: true }).catch(() => {});
  }

  const pm = paymentMethods.data[0] || null;
  const isOnFile = !!pm;
  // A card genuinely on file should always resolve a stray "no card on
  // file" review flag — independent of whether the cardOnFile boolean
  // itself needed correcting. Nesting this check inside the mismatch
  // branch below (its original form) meant a member whose cardOnFile was
  // ALREADY correctly true, but whose needsReviewReason got set to
  // 'no_card_on_file' by some other confirmation run around the same
  // time (finalizeSubmissionIfReady flags this per-submission, not
  // per-billing-write, so it can race a card being added), would never
  // self-heal here — this function saw no boolean mismatch, skipped the
  // whole block, and nothing else ever re-checked it. Confirmed live: a
  // member's billing doc sat at cardOnFile:true, needsReviewReason:
  // 'no_card_on_file' indefinitely, surviving both a page reload and an
  // admin dashboard fix to the table's own staleness.
  const staleNoCardFlag = isOnFile && billingData?.needsReviewReason === 'no_card_on_file';
  if (!!billingData?.cardOnFile !== isOnFile || staleNoCardFlag) {
    await billing.set({
      cardOnFile: isOnFile,
      ...(staleNoCardFlag ? { needsReview: false, needsReviewReason: null } : {}),
    }, { merge: true }).catch(() => {});
  }

  if (!pm) return { card: null };
  return {
    card: {
      brand: pm.card.brand,
      last4: pm.card.last4,
      expMonth: pm.card.exp_month,
      expYear: pm.card.exp_year,
    },
  };
}

// getCardOnFile: live read of the caller's own saved card, straight from
// Stripe — nothing beyond the existing cardOnFile boolean is ever stored in
// Firestore. Returns { card: null } when there's no card on file (no
// customer yet, or a customer with nothing attached) rather than throwing,
// since that's an expected, normal state for the account page's empty
// state — not an error.
//
// Auth boundary: uid is request.auth.uid alone, same as
// createAuthenticatedSetupIntent/confirmCardOnFile above — a caller can
// only ever resolve their OWN billing doc's stripeCustomerId, never
// anyone else's. adminGetCardOnFile (below) is the admin-service
// counterpart for looking up a different member's card.
exports.getCardOnFile = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  return resolveCardOnFile(request.auth.uid, stripe);
});

// adminGetCardOnFile: admin-only lookup of ANY member's card-on-file
// status, for the Member Detail page's "Card on File" indicator
// (admin/dashboard.html) — getCardOnFile above can only ever resolve the
// caller's own billing doc, so admin needed its own entry point rather
// than a memberId parameter bolted onto that one, which would have turned
// a member-safe self-lookup into an admin-only-in-practice function with
// two very different trust boundaries tangled into one auth check.
exports.adminGetCardOnFile = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId } = request.data || {};
  if (!memberId) throw new HttpsError('invalid-argument', 'memberId is required.');
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const result = await resolveCardOnFile(memberId, stripe);
  // The member's unused account credit, for the member modal's Give credit
  // box. Best-effort: a failure here must not hide the card status.
  let creditBalance = null;
  try {
    creditBalance = await readAccountCreditBalance(stripe, memberId);
  } catch (e) {
    console.error(`adminGetCardOnFile: couldn't read credit balance for ${memberId}:`, e.message);
  }
  return { ...result, creditBalance };
});

// Account credit lives in one of two places, matching how the member is
// charged (same split as issueReferralCredit):
//   - stripe: a Stripe customer-balance credit. Only Stripe invoices use it,
//     so it's for members on the monthly subscription — it comes off their
//     next 1st-of-month bill automatically, and the portal's "next charge"
//     preview already shows it.
//   - pending: pendingReferralCredit (dollars) on the billing doc, which
//     chargeSavedCard takes off the member's next one-off card charge.
// Returns dollars in each place.
async function readAccountCreditBalance(stripe, memberId) {
  const billing = (await billingRef(memberId).get()).data() || {};
  let stripeCredit = 0;
  if (billing.stripeCustomerId) {
    const customer = await stripe.customers.retrieve(billing.stripeCustomerId);
    // A negative Stripe balance is money the customer has in credit.
    if (!customer.deleted && customer.balance < 0) stripeCredit = -customer.balance / 100;
  }
  return { stripe: stripeCredit, pending: billing.pendingReferralCredit || 0 };
}

// Admin "Give credit" on the member modal — e.g. a canceled walk that was
// already billed, credited toward next month instead of refunded. Routed by
// how the member is billed (see readAccountCreditBalance). requestId comes
// from the client per click, so a double-click or retry can't credit twice.
exports.issueAccountCredit = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId, amountDollars, reason, requestId } = request.data || {};
  if (!memberId || typeof memberId !== 'string') throw new HttpsError('invalid-argument', 'memberId is required.');
  if (!requestId || typeof requestId !== 'string') throw new HttpsError('invalid-argument', 'requestId is required.');
  const amountCents = Math.round(Number(amountDollars) * 100);
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > 100000) {
    throw new HttpsError('invalid-argument', 'Enter an amount between $0.01 and $1,000.');
  }
  const note = String(reason || '').trim().slice(0, 200);

  const memberSnap = await db.collection('members').doc(memberId).get();
  if (!memberSnap.exists) throw new HttpsError('not-found', 'Member not found.');
  const member = memberSnap.data();
  const billing = (await billingRef(memberId).get()).data() || {};
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());

  // Server-only log (no client rules match accountCredits/, so it's
  // admin-SDK only); also what makes a repeated requestId a no-op.
  const logRef = db.collection('accountCredits').doc(requestId);
  const existing = await logRef.get();
  if (existing.exists) {
    return { method: existing.data().method, duplicate: true, creditBalance: await readAccountCreditBalance(stripe, memberId) };
  }

  const onSubscription = !!(member.hasActiveSubscription && billing.stripeCustomerId);
  let method;
  if (onSubscription) {
    const description = `Port City Leash Club account credit${note ? ` — ${note}` : ''}`;
    await stripe.customers.createBalanceTransaction(billing.stripeCustomerId, {
      amount: -amountCents,
      currency: 'usd',
      description,
      metadata: { memberId, source: 'admin_account_credit' },
    }, { idempotencyKey: `account-credit-${requestId}` });
    method = 'stripe';
  } else {
    await billingRef(memberId).set({ pendingReferralCredit: FieldValue.increment(amountCents / 100) }, { merge: true });
    method = 'pending';
  }

  await logRef.set({
    memberId, method, amountCents, reason: note,
    createdAt: FieldValue.serverTimestamp(), createdBy: request.auth.uid,
  });
  return { method, creditBalance: await readAccountCreditBalance(stripe, memberId) };
});

// getPaymentHistory: self-scoped list of the caller's own past payments and
// (for a Member-tier subscriber) their next upcoming membership charge —
// read live from Stripe, same auth boundary as getCardOnFile above
// (request.auth.uid only, never a client-supplied id).
//
// Deliberately does NOT include upcoming pet-sitting reservation charges —
// portal-account.html already reads those directly from Firestore
// (firestore.rules lets a member read their own overnights docs; see
// checkPendingReservationCharge's identical query there), so duplicating
// that lookup here would just create a second source of truth for the same
// chargePending/chargeScheduledFor/confirmedTotalCents fields. This
// function covers only what a member CANNOT read directly: the Stripe-side
// record of what was actually charged (both the recurring subscription,
// which has NO Firestore record of individual invoices at all, and every
// one-time PaymentIntent — reservations, tips, walk extensions, current-
// month catch-up billing), plus Stripe's own preview of the next
// subscription invoice.
//
// Every one-time charge in this codebase (chargeCustomerCard, runTipCharge,
// runChargeCurrentMonthWalks) already sets a clean, human-readable
// `description` on the PaymentIntent at charge time — trusted directly here
// rather than re-deriving one from whichever Firestore doc it came from.
//
// Retried charge attempts reuse the SAME PaymentIntent object (chargeKey-
// based idempotency, see chargeCustomerCard's own comment) rather than
// creating a new one per attempt, so a reservation that failed twice before
// succeeding still shows as exactly one row here, not three.
exports.getPaymentHistory = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  // memberId: admin-only, for the read-only portal preview (same pattern as
  // getGiftPackages). A member's own call never passes it.
  let uid = request.auth.uid;
  if (request.data?.memberId) {
    await assertIsAdmin(request.auth);
    uid = String(request.data.memberId);
  }

  const billingSnap = await billingRef(uid).get();
  const stripeCustomerId = billingSnap.data()?.stripeCustomerId;
  if (!stripeCustomerId) return { payments: [], upcomingSubscription: null };

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());

  const [invoicesResp, paymentIntentsResp, upcomingInvoice] = await Promise.all([
    stripe.invoices.list({ customer: stripeCustomerId, limit: 24 }),
    stripe.paymentIntents.list({ customer: stripeCustomerId, limit: 24 }),
    // Throws when there's no active subscription to preview (Travel-tier
    // members, or a canceled one) — that's an expected, normal case here,
    // not an error worth surfacing.
    stripe.invoices.retrieveUpcoming({ customer: stripeCustomerId }).catch(() => null),
  ]);

  // Subscription invoices — only states that represent a real, decided
  // outcome (a still-open draft invoice isn't payment history yet).
  const invoicePayments = invoicesResp.data
    .filter((inv) => ['paid', 'uncollectible', 'void'].includes(inv.status))
    .map((inv) => ({
      id: inv.id,
      date: inv.status_transitions?.paid_at || inv.created,
      amountCents: inv.amount_paid || inv.amount_due || 0,
      status: inv.status === 'paid' ? 'paid' : 'failed',
      description: 'Monthly Membership',
    }));

  // One-time charges (reservations, tips, walk extensions, current-month
  // catch-up). $0 PaymentIntents never exist here (chargeCustomerCard skips
  // creating one when a referral credit fully covers a charge), so no
  // filter needed for that case.
  //
  // Excludes the PaymentIntent behind each subscription invoice — it's the
  // SAME money as the invoice row above (Stripe labels it "Subscription
  // update"/"Subscription creation"), so listing it showed every monthly
  // bill twice. pi.invoice is set on those (API 2024-06-20); the invoice's
  // own payment_intent is a second check.
  const invoicePaymentIntentIds = new Set(invoicesResp.data
    .map((inv) => (typeof inv.payment_intent === 'string' ? inv.payment_intent : inv.payment_intent?.id))
    .filter(Boolean));
  const oneTimePayments = paymentIntentsResp.data
    .filter((pi) => !pi.invoice && !invoicePaymentIntentIds.has(pi.id))
    .map((pi) => ({
    id: pi.id,
    date: pi.created,
    amountCents: pi.amount,
    status: pi.status === 'succeeded' ? 'paid' : (pi.status === 'processing' ? 'pending' : 'failed'),
    description: pi.description || 'Port City Leash Club charge',
  }));

  const payments = [...invoicePayments, ...oneTimePayments].sort((a, b) => b.date - a.date);

  const upcomingSubscription = upcomingInvoice ? {
    description: 'Monthly Membership',
    amountCents: upcomingInvoice.amount_due,
    // Account/referral credit (Stripe customer balance) the preview already
    // took off: amount_due is the invoice total minus whatever balance applies.
    creditAppliedCents: Math.max(0, (upcomingInvoice.total || 0) - (upcomingInvoice.amount_due || 0)),
    date: upcomingInvoice.next_payment_attempt || upcomingInvoice.period_end,
  } : null;

  return { payments, upcomingSubscription };
});

// ─────────────────────────────────────────────────────────────────────────
// Admin Revenue tab: one calendar year of Stripe balance transactions,
// bucketed by month (America/New_York). Balance transactions rather than
// charges/invoices because they're what actually lands in the bank — each
// one carries its own Stripe fee and net, and refunds/disputes show up as
// their own negative rows in the month they happened.
//
// Category comes from how each charge is created in this file: tips and
// event tickets have fixed descriptions/metadata, membership charges are
// either subscription invoices or carry metadata.periodKey, and pet sitting
// descriptions name the service. Anything unrecognized lands in "Other
// services" rather than being guessed at.
//
// Walker payouts aren't here — they're paid outside Stripe and the
// dashboard already holds walkerPayments live, so it adds those client-side.
// ─────────────────────────────────────────────────────────────────────────
const REVENUE_INCLUDED_TYPES = new Set([
  'charge', 'payment', 'refund', 'payment_refund', 'payment_failure_refund',
  'adjustment', 'stripe_fee', 'stripe_fx_fee',
]);

function revenueCategoryForCharge(charge) {
  if (!charge) return 'other';
  const desc = String(charge.description || '').toLowerCase();
  const meta = charge.metadata || {};
  if (meta.eventId || desc.includes('puppies & pilates')) return 'events';
  if (desc.includes('— tip') || desc.endsWith(' tip')) return 'tips';
  if (charge.invoice || meta.periodKey || desc.includes('membership')) return 'memberships';
  if (/overnight|drop-in|check-in|pet sitting|house sitting/.test(desc)) return 'petSitting';
  return 'other';
}

function revenueClientForCharge(charge, customer) {
  const customerId = charge?.customer || null;
  const name = (customer && !customer.deleted && customer.name) || charge?.billing_details?.name || null;
  const email = (customer && !customer.deleted && customer.email) || charge?.billing_details?.email || charge?.receipt_email || null;
  return {
    key: customerId || email || name || 'unknown',
    name: name || email || 'Unknown client',
    email: email || null,
  };
}

// Unix seconds for 00:00 America/New_York on a "YYYY-MM-DD" date. ET is
// UTC-4 or UTC-5 depending on DST; try both and keep the one that really
// lands on local midnight.
function etMidnightUnix(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' });
  for (const offset of [4, 5]) {
    const ms = Date.UTC(y, m - 1, d, offset);
    if (fmt.format(new Date(ms)) === '00') return Math.floor(ms / 1000);
  }
  return Math.floor(Date.UTC(y, m - 1, d, 5) / 1000);
}

exports.getRevenueReport = onCall({ secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 120 }, async (request) => {
  await assertIsAdmin(request.auth);
  // Inclusive ET calendar dates. The page does all the totalling and
  // filtering (month/category/client, events in or out), so it only comes
  // back here when the date range itself changes.
  const { startDate, endDate } = request.data || {};
  const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(startDate) || !isDate(endDate) || endDate < startDate) {
    throw new HttpsError('invalid-argument', 'startDate and endDate must be YYYY-MM-DD, with endDate on or after startDate.');
  }
  const start = etMidnightUnix(startDate);
  const endDay = new Date(`${endDate}T12:00:00Z`);
  endDay.setUTCDate(endDay.getUTCDate() + 1);
  const end = etMidnightUnix(endDay.toISOString().slice(0, 10));
  if (end - start > 3 * 366 * 86400) {
    throw new HttpsError('invalid-argument', 'Date range can be at most 3 years.');
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

  const txns = [];
  await stripe.balanceTransactions.list({
    created: { gte: start, lt: end },
    limit: 100,
    expand: ['data.source'],
  }).autoPagingEach((t) => {
    if (REVENUE_INCLUDED_TYPES.has(t.type)) txns.push(t);
  });

  // Refund rows point at the refund, not the charge — look the original
  // charge up once each so the refund lands in the right category/client.
  const refundChargeIds = [...new Set(txns
    .filter(t => t.source && t.source.object === 'refund' && t.source.charge)
    .map(t => (typeof t.source.charge === 'string' ? t.source.charge : t.source.charge.id)))];
  const chargesById = {};
  await Promise.all(refundChargeIds.map(async (id) => {
    try {
      chargesById[id] = await stripe.charges.retrieve(id);
    } catch (e) {
      console.error(`getRevenueReport: couldn't load charge ${id} for a refund:`, e.message);
    }
  }));

  const chargeOf = (t) => {
    if (t.source && t.source.object === 'charge') return t.source;
    if (t.source && t.source.object === 'refund') {
      const cid = typeof t.source.charge === 'string' ? t.source.charge : t.source.charge?.id;
      return chargesById[cid] || null;
    }
    return null;
  };

  // Customer names, fetched once per customer rather than via a nested
  // list expansion (refund/adjustment sources have no customer field).
  const customerIds = new Set();
  txns.forEach(t => { const ch = chargeOf(t); if (ch && typeof ch.customer === 'string') customerIds.add(ch.customer); });
  const customersById = {};
  await Promise.all([...customerIds].map(async (id) => {
    try {
      customersById[id] = await stripe.customers.retrieve(id);
    } catch (e) {
      console.error(`getRevenueReport: couldn't load customer ${id}:`, e.message);
    }
  }));

  // One compact row per transaction. Amounts in cents; refund/adjustment
  // amounts are negative, feeCents is positive (what Stripe kept).
  const rows = txns.map((t) => {
    const charge = chargeOf(t);
    const row = {
      date: dayFmt.format(new Date(t.created * 1000)),
      grossCents: 0, refundCents: 0, adjustmentCents: 0,
      feeCents: t.fee, netCents: t.net,
      isCharge: false,
      category: 'other',
      clientKey: null, clientName: null, clientEmail: null,
    };
    if (t.type === 'charge' || t.type === 'payment') {
      row.grossCents = t.amount;
      row.isCharge = true;
    } else if (t.type === 'adjustment') {
      row.adjustmentCents = t.amount;
    } else if (t.type === 'stripe_fee' || t.type === 'stripe_fx_fee') {
      // A standalone Stripe fee (e.g. Billing) — amount is negative, no client.
      row.feeCents = -t.amount;
      row.category = 'fees';
      return row;
    } else {
      row.refundCents = t.amount;
    }
    row.category = t.type === 'adjustment' && !charge ? 'other' : revenueCategoryForCharge(charge);
    const client = revenueClientForCharge(charge, charge && customersById[charge.customer]);
    row.clientKey = client.key;
    row.clientName = client.name;
    row.clientEmail = client.email;
    return row;
  });

  return { startDate, endDate, rows, generatedAt: Date.now() };
});

// ─────────────────────────────────────────────────────────────────────────
// Admin Revenue tab, "By service date" view: what each booking is worth on
// the day the service happens, whether or not it's been charged yet. One
// row per unit of service — a walk, a night of an overnight stay, a visit of
// a check-in stay, a charged tip, an event ticket order — tagged:
//   earned   — marked complete (a skipped night counts: the stay was still sold)
//   upcoming — today or later, not complete yet
//   unmarked — dated before today but never marked complete; shown on its
//              own so a forgotten completion doesn't silently vanish
//
// Amounts are price minus credits:
//   - Membership walks: MEMBER_WALK_RATE (+ the extension price when one
//     was charged). Credits come off at the monthly Stripe invoice, so a
//     billed month's credit (invoice subtotal − amount due) is spread over
//     the walks it billed; for walks not billed yet, the customer's current
//     Stripe credit balance is used up against the earliest ones.
//   - One-off walks (submissionId) and stays: the confirmed total. Once
//     charged, the referral credit/discount actually applied comes off; before
//     that, an estimate via computeChargeCredits (the same read the
//     confirmation email previews with), used up once in date order so one
//     credit is never subtracted from two bookings.
//   - A stay's amount is split evenly across its nights (overnight stays) or
//     its visits (check-in stays), so a stay crossing a month lands partly in
//     each and a stay in progress is partly earned, partly upcoming.
// Estimates for upcoming credits are just that — the real charge re-decides.
// Membership walks only exist a month ahead (generateMonthlyWalks), so
// ranges further out undercount memberships.
//
// Each row also carries what it costs, so the page can show profit:
//   - walkerPayCents: the stamped payout once complete, else today's rates
//     (calculateWalkPayout / calculateOvernightPayout — covers split that
//     same total, so they don't change it). A stay's pay is split over the
//     same nights/visits as its price. Tips go to walkers in full.
//   - feeCents: an ESTIMATE at Stripe's standard 2.9% + 30¢ per charge, on
//     the amount after credits — one charge per stay, per one-off booking,
//     per tip, per event order, and per member per month for membership
//     walks (one invoice). The Cash received view has the real fees.
// ─────────────────────────────────────────────────────────────────────────
const EVENT_SERVICE_DATES = { 'puppies-pilates-2026-10-10': '2026-10-17' };
const STRIPE_FEE_PERCENT = 2.9;
const STRIPE_FEE_FIXED_CENTS = 30;
const estimatedStripeFeeCents = (amountCents) => (amountCents > 0 ? Math.round(amountCents * STRIPE_FEE_PERCENT / 100) + STRIPE_FEE_FIXED_CENTS : 0);

exports.getServiceRevenueReport = onCall({ secrets: [STRIPE_SECRET_KEY], timeoutSeconds: 120 }, async (request) => {
  await assertIsAdmin(request.auth);
  const { startDate, endDate } = request.data || {};
  const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(startDate) || !isDate(endDate) || endDate < startDate) {
    throw new HttpsError('invalid-argument', 'startDate and endDate must be YYYY-MM-DD, with endDate on or after startDate.');
  }
  const { MEMBER_WALK_RATE, WALK_EXTENSION_PRICE, SERVICE_PRICES } = await import('./pricing.js');
  const { stayNightDates, stayDateKey, nightIsDone } = await import('./visit-slots.js');
  const { calculateWalkPayout, calculateOvernightPayout } = await import('./walker-pricing.js');
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const { year: ty, monthIndex: tm, day: td } = easternTodayParts();
  const today = `${ty}-${String(tm + 1).padStart(2, '0')}-${String(td).padStart(2, '0')}`;
  const inRange = (d) => d >= startDate && d <= endDate;
  const stateFor = (date, done) => (done ? 'earned' : date >= today ? 'upcoming' : 'unmarked');
  const charged = (d) => d?.paymentMethodStatus === 'charged'
    || d?.chargeAttempt?.status === 'charged' || d?.lastChargeAttempt?.status === 'charged';
  const appliedCreditCents = (d) => Math.round(((d?.referralCreditApplied || 0) + (d?.referralDiscountApplied || 0)) * 100);
  const tipCents = (tip) => (tip?.chargeStatus === 'charged' ? tip.amountCents || 0 : 0);

  // Rows are built with priceCents and a `group` (the booking they belong
  // to) first; credits are spread over each group at the end.
  const rows = [];
  const groups = {}; // key -> { memberId, firstDate, priceCents, creditCents|null, paid, kind }
  const addRow = (row) => rows.push({ creditCents: 0, walkerPayCents: 0, feeCents: 0, ...row });

  // Walks are stamped noon UTC on their date, so a UTC window by date works.
  const walksSnap = await db.collection('walks')
    .where('date', '>=', Timestamp.fromDate(new Date(`${startDate}T00:00:00Z`)))
    .where('date', '<=', Timestamp.fromDate(new Date(`${endDate}T23:59:59Z`)))
    .get();
  const submissionIds = new Set();
  const walkDocs = walksSnap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(w => w.date?.toDate && w.status !== 'cancelled' && w.memberId);
  walkDocs.forEach(w => { if (w.submissionId) submissionIds.add(w.submissionId); });

  // One-off walk submissions: price + charge state, and how many walks
  // the price covers (it can be more than the ones in this range).
  const subsById = {};
  await Promise.all([...submissionIds].map(async (id) => {
    const [subSnap, walkCountSnap] = await Promise.all([
      db.collection('submissions').doc(id).get(),
      db.collection('walks').where('submissionId', '==', id).get(),
    ]);
    if (!subSnap.exists) return;
    const live = walkCountSnap.docs.filter(d => d.data().status !== 'cancelled').length;
    subsById[id] = { ...subSnap.data(), walkCount: Math.max(1, live) };
  }));

  // Walks for a client with no monthly bill (Travel, or a membership that
  // ended — walkHasNoMonthlyBilling) are charged one at a time by chargeWalk,
  // so they're counted like one-off walks: the tier price, paid once charged,
  // $0 when marked no charge. Before 2026-11-11 they fell into the
  // membership branch below at MEMBER_WALK_RATE and never showed as paid.
  const ownChargeMemberIds = [...new Set(walkDocs.filter(w => !w.submissionId && !w.billedPeriod).map(w => w.memberId))];
  const ownChargeMembers = {};
  await Promise.all(ownChargeMemberIds.map(async (id) => {
    const m = (await db.collection('members').doc(id).get()).data();
    if (walkHasNoMonthlyBilling(m)) ownChargeMembers[id] = m;
  }));

  walkDocs.forEach(w => {
    const date = isoDateStr(w.date.toDate());
    const state = stateFor(date, w.status === 'completed');
    const walkerPayCents = Math.round((typeof w.payout?.amount === 'number' ? w.payout.amount : calculateWalkPayout(w)) * 100);
    const ownChargeMember = !w.submissionId && !w.billedPeriod ? ownChargeMembers[w.memberId] : null;
    if (ownChargeMember) {
      const isCharged = w.lastChargeAttempt?.status === 'charged' && w.lastChargeAttempt.chargeKey === `walk:${w.id}`;
      const priceCents = w.chargeWaived && !isCharged
        ? 0
        : Math.round(SERVICE_PRICES[ownChargeMember.tier === 'Member' ? 'member-walk' : 'standard-walk'].price * 100);
      const g = `walk:${w.id}`;
      groups[g] = {
        memberId: w.memberId, firstDate: date, priceCents, kind: 'oneoff',
        paid: isCharged || !!w.chargeWaived,
        // Charged: the credit actually taken. No charge: nothing to credit.
        // Not charged yet: null, so the estimate below fills it in.
        creditCents: isCharged ? appliedCreditCents(w) : w.chargeWaived ? 0 : null,
      };
      addRow({ date, state, kind: 'walk', category: 'extraWalks', memberId: w.memberId, group: g, priceCents, walkerPayCents });
    } else if (w.submissionId) {
      const sub = subsById[w.submissionId];
      const totalCents = Math.round((sub?.amountInDollars ?? sub?.estimatedTotal ?? 0) * 100);
      const g = `sub:${w.submissionId}`;
      groups[g] ||= { memberId: w.memberId, firstDate: date, priceCents: totalCents, paid: charged(sub), creditCents: charged(sub) ? appliedCreditCents(sub) : null, kind: 'oneoff' };
      addRow({ date, state, kind: 'walk', category: 'extraWalks', memberId: w.memberId, group: g, priceCents: Math.round(totalCents / (sub?.walkCount || 1)), walkerPayCents });
    } else {
      // One group per invoice: a billed period, or the month an unbilled
      // walk will be billed in.
      const g = `walks:${w.memberId}:${w.billedPeriod || `unbilled:${date.slice(0, 7)}`}`;
      groups[g] ||= { memberId: w.memberId, firstDate: date, priceCents: 0, paid: !!w.billedPeriod, creditCents: null, kind: w.billedPeriod ? 'billedWalks' : 'unbilledWalks', period: w.billedPeriod || null };
      const priceCents = Math.round(MEMBER_WALK_RATE * 100) + (w.extensionChargeId ? Math.round(WALK_EXTENSION_PRICE * 100) : 0);
      groups[g].priceCents += priceCents;
      if (date < groups[g].firstDate) groups[g].firstDate = date;
      addRow({ date, state, kind: 'walk', category: 'memberships', memberId: w.memberId, group: g, priceCents, walkerPayCents });
    }
    const tip = tipCents(w.tip);
    if (tip) addRow({ date, state: 'earned', kind: 'tip', category: 'tips', memberId: w.memberId, group: null, priceCents: tip, walkerPayCents: tip, feeCents: estimatedStripeFeeCents(tip) });
  });

  // Stays overlapping the range. endDate >= start is the one range filter;
  // the start side is filtered per night/visit below.
  const overnightsSnap = await db.collection('overnights')
    .where('endDate', '>=', Timestamp.fromDate(new Date(`${startDate}T00:00:00Z`)))
    .get();
  // Stays booked before confirmedTotalCents existed on the stay doc (and
  // ones charged through the original request) keep their price and charge
  // record on the submission instead — read those so they aren't valued at $0.
  const staySubs = {};
  await Promise.all(overnightsSnap.docs
    .map(d => d.data())
    .filter(o => typeof o.confirmedTotalCents !== 'number' && o.submissionId)
    .map(async (o) => {
      const snap = await db.collection('submissions').doc(o.submissionId).get();
      if (snap.exists) staySubs[o.submissionId] = snap.data();
    }));
  let staysMissingPrice = 0;
  overnightsSnap.docs.forEach(d => {
    const o = d.data();
    if (o.status !== 'confirmed' && o.status !== 'completed') return;
    const sub = (typeof o.confirmedTotalCents !== 'number' && o.submissionId && staySubs[o.submissionId]) || null;
    const stayDone = o.status === 'completed';
    const visits = (Array.isArray(o.visits) ? o.visits : []).filter(v => v && typeof v.date === 'string');
    const nights = stayNightDates(o);
    // Overnight stays split over nights (included drop-ins are part of the
    // nightly price, add-ons are spread with it); check-in stays over visits.
    const units = nights.length
      ? nights.map(date => ({ date, kind: 'night', done: stayDone || nightIsDone(o.nights?.[date]) }))
      : visits.map(v => ({ date: v.date, kind: 'visit', done: stayDone || v.status === 'completed' }));
    // Whichever doc holds the charge: the stay, else the original request.
    const chargeDoc = charged(o) ? o : charged(sub) ? sub : o;
    const totalCents = typeof o.confirmedTotalCents === 'number' ? o.confirmedTotalCents
      : typeof sub?.amountInDollars === 'number' ? Math.round(sub.amountInDollars * 100)
      : typeof sub?.estimatedTotal === 'number' ? Math.round(sub.estimatedTotal * 100)
      : Math.round((chargeDoc.lastChargeAmount || 0) * 100) + appliedCreditCents(chargeDoc);
    const g = `stay:${d.id}`;
    const paid = charged(chargeDoc);
    // Friends & Family stays get their own category so the discount's cost
    // shows up on its own line.
    const category = (o.travelDiscountApplied ?? sub?.travelDiscountApplied) ? 'petSittingFF' : 'petSitting';
    const payCents = Math.round((typeof o.payout?.amount === 'number' ? o.payout.amount : calculateOvernightPayout(o).total) * 100);
    if (units.length && !totalCents && units.some(u => inRange(u.date))) staysMissingPrice++;
    if (units.length) {
      groups[g] = { memberId: o.memberId || null, firstDate: units[0].date, priceCents: totalCents, paid, creditCents: paid ? appliedCreditCents(chargeDoc) : null, kind: 'oneoff' };
      // Even split, with the rounding remainder on the first unit so the
      // pieces add back up to the exact total.
      const each = Math.floor(totalCents / units.length);
      const payEach = Math.floor(payCents / units.length);
      units.forEach((u, i) => {
        if (!inRange(u.date)) return;
        addRow({
          date: u.date, state: stateFor(u.date, u.done), kind: u.kind, category, memberId: o.memberId || null, clientName: o.memberName || null, group: g,
          priceCents: each + (i === 0 ? totalCents - each * units.length : 0),
          walkerPayCents: payEach + (i === 0 ? payCents - payEach * units.length : 0),
        });
      });
    }
    visits.forEach(v => {
      const tip = tipCents(v.tip);
      if (tip && inRange(v.date)) addRow({ date: v.date, state: 'earned', kind: 'tip', category: 'tips', memberId: o.memberId || null, clientName: o.memberName || null, group: null, priceCents: tip, walkerPayCents: tip, feeCents: estimatedStripeFeeCents(tip) });
    });
    const stayTip = tipCents(o.tip);
    const endKey = stayDateKey(o.endDate);
    if (stayTip && endKey && inRange(endKey)) addRow({ date: endKey, state: 'earned', kind: 'tip', category: 'tips', memberId: o.memberId || null, clientName: o.memberName || null, group: null, priceCents: stayTip, walkerPayCents: stayTip, feeCents: estimatedStripeFeeCents(stayTip) });
  });

  // Event tickets, on the day of the event, net of any refunds.
  await Promise.all(Object.entries(EVENT_SERVICE_DATES).map(async ([eventId, date]) => {
    if (!inRange(date)) return;
    const snap = await eventRef(eventId).collection('tickets').get();
    snap.docs.forEach(t => {
      const ticket = t.data();
      if (ticket.status !== 'paid' && !ticket.refundedCents) return;
      const net = (ticket.amountCents || 0) - (ticket.refundedCents || 0);
      if (net <= 0) return;
      addRow({ date, state: stateFor(date, date < today), kind: 'event', category: 'events', memberId: null, clientName: ticket.name || ticket.email || 'Event guest', clientEmail: ticket.email || null, group: null, priceCents: net, feeCents: estimatedStripeFeeCents(ticket.amountCents || 0) });
    });
  }));

  // ── Credits ────────────────────────────────────────────────────────────
  const memberIds = [...new Set(rows.map(r => r.memberId).filter(Boolean))];
  const members = {};
  await Promise.all(memberIds.map(async (id) => {
    const [m, b] = await Promise.all([db.collection('members').doc(id).get(), billingRef(id).get()]);
    members[id] = { data: m.data() || {}, billing: b.data() || {} };
  }));

  // Billed membership months: the credit/discount the invoice actually took.
  const billedGroups = Object.values(groups).filter(g => g.kind === 'billedWalks');
  const invoicesByCustomer = {};
  await Promise.all([...new Set(billedGroups.map(g => members[g.memberId]?.billing.stripeCustomerId).filter(Boolean))].map(async (cid) => {
    try {
      const list = [];
      await stripe.invoices.list({ customer: cid, limit: 100 }).autoPagingEach(inv => { list.push(inv); });
      invoicesByCustomer[cid] = list;
    } catch (e) {
      console.error(`getServiceRevenueReport: couldn't list invoices for ${cid}:`, e.message);
    }
  }));
  const etMonth = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit' });
  billedGroups.forEach(g => {
    const invoices = invoicesByCustomer[members[g.memberId]?.billing.stripeCustomerId] || [];
    g.creditCents = invoices
      .filter(inv => inv.subscription && inv.status === 'paid' && etMonth.format(new Date(inv.created * 1000)) === g.period)
      .reduce((t, inv) => t + Math.max(0, (inv.subtotal || 0) - (inv.amount_due || 0)), 0);
  });

  // Not-yet-charged bookings: estimate, per member, in date order, using
  // each credit up once.
  const byMember = {};
  Object.values(groups).filter(g => g.creditCents === null).forEach(g => { (byMember[g.memberId] ||= []).push(g); });
  await Promise.all(Object.entries(byMember).map(async ([memberId, list]) => {
    list.sort((a, b) => (a.firstDate < b.firstDate ? -1 : 1));
    list.forEach(g => { g.creditCents = 0; });
    const m = members[memberId];
    if (!m) return;
    // Membership walks: Stripe customer balance (negative = credit).
    const unbilled = list.filter(g => g.kind === 'unbilledWalks');
    if (unbilled.length && m.billing.stripeCustomerId) {
      try {
        const customer = await stripe.customers.retrieve(m.billing.stripeCustomerId);
        let credit = customer && !customer.deleted && customer.balance < 0 ? -customer.balance : 0;
        unbilled.forEach(g => { const use = Math.min(credit, g.priceCents); g.creditCents += use; credit -= use; });
      } catch (e) {
        console.error(`getServiceRevenueReport: couldn't load customer for ${memberId}:`, e.message);
      }
    }
    // Card charges (stays, one-off walks): pending referral credit, plus a
    // new member's one-time referral discount on their first charge.
    let pendingCents = Math.round((m.billing.pendingReferralCredit || 0) * 100);
    let discountChecked = !!m.billing.referralCreditChecked;
    for (const g of list.filter(x => x.kind === 'oneoff')) {
      try {
        const { creditAppliedCents, discountCents } = await computeChargeCredits(memberId, {
          ...m.billing, pendingReferralCredit: pendingCents / 100, referralCreditChecked: discountChecked,
        }, g.priceCents);
        g.creditCents = creditAppliedCents + discountCents;
        pendingCents -= creditAppliedCents;
        discountChecked = true;
      } catch (e) {
        console.error(`getServiceRevenueReport: couldn't estimate credits for ${memberId}:`, e.message);
      }
    }
  }));

  // Spread each group's credit over its rows in this range, by share of price.
  rows.forEach(r => {
    const g = r.group && groups[r.group];
    if (!g || !g.creditCents || !g.priceCents) return;
    // A group's price can extend outside this range (a long stay), so the
    // share is of the whole booking, not just the in-range part.
    r.creditCents = Math.min(r.priceCents, Math.round(g.creditCents * (r.priceCents / g.priceCents)));
  });
  // Estimated Stripe fee: one charge per group, on what's left after
  // credits, shared out by price like the credit.
  rows.forEach(r => {
    const g = r.group && groups[r.group];
    if (!g || !g.priceCents) return;
    r.feeCents = Math.round(estimatedStripeFeeCents(g.priceCents - (g.creditCents || 0)) * (r.priceCents / g.priceCents));
  });

  const out = rows.map(r => {
    const m = r.memberId ? members[r.memberId]?.data : null;
    const g = r.group ? groups[r.group] : null;
    return {
      date: r.date, state: r.state, kind: r.kind, category: r.category,
      priceCents: r.priceCents, creditCents: r.creditCents, amountCents: r.priceCents - r.creditCents,
      walkerPayCents: r.walkerPayCents, feeCents: r.feeCents,
      paid: r.kind === 'tip' || r.kind === 'event' ? true : !!g?.paid,
      creditEstimated: !!g && !g.paid && r.creditCents > 0,
      clientKey: r.memberId || r.clientEmail || r.clientName || 'unknown',
      clientName: m?.name || r.clientName || 'Unknown client',
      clientEmail: m?.email || r.clientEmail || null,
    };
  });
  return { startDate, endDate, today, rows: out, staysMissingPrice, generatedAt: Date.now() };
});

// removeCardOnFile: detaches the caller's own saved card(s) from Stripe and
// clears cardOnFile on their own billing doc.
//
// Guard: fails CLOSED. hasActiveSubscription is only ever written true (by
// createMembershipSubscription) or false (by the subscription.deleted
// webhook handler) — it's never initialized at member-doc creation, so
// "missing" is the default state for two very different members: a
// Travel-tier/one-time client (who never gets a subscription, ever) and a
// membership-tier client whose subscription creation is pending or failed
// (subscription_creation_failed is an existing needsReview reason — a real
// window, not hypothetical). A plain truthy check on hasActiveSubscription
// can't tell those apart and would let the second case remove its only
// card. tier can: it's set once at account creation from what was actually
// signed up for, never reflects billing state, and is 'Travel' ONLY for
// clients who will never have a recurring subscription. So removal is
// allowed ONLY with positive evidence there's no recurring obligation —
// tier === 'Travel', or hasActiveSubscription === false (explicitly
// canceled/ended, same flag chargeCurrentMonthWalks/generateMonthlyWalks/
// resumePausedMemberships filter on; pausing does NOT clear it, so a
// paused member is correctly still blocked too — pause doesn't mean
// billing has stopped for good). Every other case, including missing/
// undefined on an otherwise-membership-tier member, is blocked.
//
// Auth boundary: uid is request.auth.uid alone, same as getCardOnFile/
// confirmCardOnFile above.
exports.removeCardOnFile = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  const uid = request.auth.uid;

  const memberSnap = await db.collection('members').doc(uid).get();
  const memberData = memberSnap.data();
  const noRecurringObligation = memberData?.tier === 'Travel' || memberData?.hasActiveSubscription === false;

  // A member with no recurring subscription can still owe a real, already-
  // confirmed one-off charge: markDatesConfirmed schedules an overnight/
  // check-in charge 24 hours out (runServiceOrOvernightBookingDoc — "the
  // member has a real chance to change plans"), during which the
  // overnights doc sits at chargePending: true with nothing else tracking
  // that a card needs to survive until then. chargeScheduledReservations
  // (the scheduled job that actually charges it) only discovers a missing
  // card AT charge time, and its failure is caught and flagged, not
  // prevented — exactly the outcome this guard exists to avoid. Checked
  // ONLY when the subscription check alone would otherwise allow removal —
  // a member already blocked by hasActiveSubscription doesn't need a
  // second reason. Two equality filters, no orderBy, needs no composite
  // index — same pattern chargeScheduledReservations' own query already
  // relies on.
  let hasPendingReservationCharge = false;
  if (noRecurringObligation) {
    // A one-time walk's scheduled charge sits on its submission instead.
    // portal-account.html's client hint can't see that one (members can't
    // read submissions), so it may show Remove; this server check still
    // blocks it.
    const [pendingSnap, pendingWalkSnap] = await Promise.all([
      db.collection('overnights').where('memberId', '==', uid).where('chargePending', '==', true).limit(1).get(),
      db.collection('submissions').where('memberId', '==', uid).where('chargePending', '==', true).limit(1).get(),
    ]);
    hasPendingReservationCharge = !pendingSnap.empty || !pendingWalkSnap.empty;
  }

  if (!noRecurringObligation || hasPendingReservationCharge) {
    // Three distinct blocked states, three distinct messages — none may
    // claim more than what's actually true, and none may imply removal is
    // an action available right now (the client hides the Remove button in
    // every blocked state — see renderCardOnFile in portal-account.html —
    // so "before removing your card" would describe an action that screen
    // doesn't actually offer):
    //   - a confirmed reservation with chargePending: true has a real,
    //     already-scheduled charge, independent of subscription status —
    //     checked first since it can be true even for a Travel-tier member
    //     who'd otherwise pass the subscription check freely.
    //   - hasActiveSubscription === true genuinely has a subscription
    //     charging every month, so saying so is accurate.
    //   - every other blocked case (a membership-tier member whose
    //     subscription is still pending or failed to create — see
    //     subscription_creation_failed in NEEDS_REVIEW_LABELS) has NO
    //     confirmed subscription yet, so asserting one would be false —
    //     this member needs a human, not a "just add a card" prompt for a
    //     charge that isn't actually scheduled.
    //
    // KEEP IN SYNC with the same three strings in portal-account.html's
    // renderCardOnFile (the proactive client-side hint mirrors this exact
    // guard and message split) — no shared module between this file and
    // the portal pages, so this is a manual duplication, not automatic.
    const message = hasPendingReservationCharge
      ? "Add a new card before removing this one. You have a confirmed reservation that hasn't been charged yet."
      : memberData?.hasActiveSubscription === true
        ? 'Add a new card before removing this one. Your membership charges automatically each month.'
        : "Your billing setup is still being finalized. Email us at hello@portcityleashclub.com and we'll help sort it out.";
    throw new HttpsError('failed-precondition', message);
  }

  const billing = billingRef(uid);
  const billingSnap = await billing.get();
  const stripeCustomerId = billingSnap.data()?.stripeCustomerId;
  if (!stripeCustomerId) return { removed: false };

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const paymentMethods = await stripe.paymentMethods.list({ customer: stripeCustomerId, type: 'card' });
  for (const pm of paymentMethods.data) {
    await stripe.paymentMethods.detach(pm.id);
  }

  await billing.set({ cardOnFile: false, cardOnFileAt: FieldValue.delete() }, { merge: true });

  return { removed: true };
});

// ─────────────────────────────────────────────────────────────────────────
// 1b. Decline a membership_request or service_request, cleaning up whatever
//    orphan an account_created-but-never-billed request leaves behind.
//
//    Account creation (completeMeetGreetAndCreateAccount) now happens at
//    meet-greet completion, well before a card exists, so a declined
//    request can have a real orphaned Auth user + member doc, and possibly
//    a Stripe customer too — createAuthenticatedSetupIntent writes
//    stripeCustomerId to the member's OWN billing subdoc the moment they
//    start adding a card in their portal, before confirmCardOnFile ever
//    completes. So the Stripe customer to clean up (if any) lives on
//    billing, keyed by memberId — no submission ever carries one; card
//    capture only ever happens post-account, in the portal.
//
//    Blocked once status is 'confirmed' (billing actually started — nothing
//    to decline anymore) or already 'declined'. Everything here runs
//    BEFORE the status write: if any delete fails, this throws and the
//    request stays pending for a retry, rather than marking declined while
//    something silently orphans. An already-deleted Stripe customer/Auth
//    user (resource_missing / auth/user-not-found) is treated as success so
//    a retry after a partial failure is safe.
// ─────────────────────────────────────────────────────────────────────────
async function runDeclineRequestOrphanCleanup(stripe, subRef, sub) {
  if (sub.status === 'confirmed') {
    throw new HttpsError('failed-precondition', 'This request already has billing started — decline does not apply.');
  }
  if (sub.status === 'declined') {
    throw new HttpsError('failed-precondition', 'This request was already declined.');
  }

  const memberId = sub.memberId || null;
  let stripeCustomerDeleted = true; // stays true — "nothing to delete" — unless a real customer is found below

  // This cleanup exists for a NET-NEW customer's account — one that only
  // exists because of THIS request (completeMeetGreetAndCreateAccount,
  // triggered by that same one submission) — so declining it means the
  // account was never really "a member" to begin with. It has no business
  // running for an EXISTING member's request (e.g. a portal-submitted
  // service_request from someone who already has an account, dogs, and
  // other bookings): that decline should only ever touch THIS submission.
  // Distinguishes the two the only reliable way available — any OTHER
  // trace of this member (another submission, a walk, an overnight)
  // means the account predates and outlives this one request, so the
  // account/Stripe/Auth teardown below must be skipped entirely.
  if (memberId) {
    const [otherSubsSnap, overnightsSnap, walksSnap] = await Promise.all([
      db.collection('submissions').where('memberId', '==', memberId).get(),
      db.collection('overnights').where('memberId', '==', memberId).limit(1).get(),
      db.collection('walks').where('memberId', '==', memberId).limit(1).get(),
    ]);
    const hasOtherSubmission = otherSubsSnap.docs.some((d) => d.id !== subRef.id);
    const isEstablishedMember = hasOtherSubmission || !overnightsSnap.empty || !walksSnap.empty;
    if (isEstablishedMember) {
      await subRef.set({
        status: 'declined', read: true, declinedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { success: true, stripeCustomerDeleted: false, accountDeleted: false };
    }
  }

  if (memberId) {
    const billingSnap = await billingRef(memberId).get();
    const stripeCustomerId = billingSnap.data()?.stripeCustomerId;
    if (stripeCustomerId) {
      try {
        const res = await stripe.customers.del(stripeCustomerId);
        stripeCustomerDeleted = !!res.deleted;
      } catch (e) {
        if (e.code === 'resource_missing') {
          stripeCustomerDeleted = true;
        } else {
          throw new HttpsError('internal', `Could not delete the Stripe customer (${e.message}). The request was left pending — try again.`);
        }
      }
    }

    const { getAuth } = require('firebase-admin/auth');
    try {
      await getAuth().deleteUser(memberId);
    } catch (e) {
      if (e.code !== 'auth/user-not-found') {
        throw new HttpsError('internal', `Could not delete the orphaned account (${e.message}). The request was left pending — try again.`);
      }
    }

    await db.collection('members').doc(memberId).delete();
    await billingRef(memberId).delete().catch(() => {});
  }

  await subRef.set({
    status: 'declined',
    read: true,
    stripeCustomerDeleted,
    accountDeleted: !!memberId,
    declinedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  return { success: true, stripeCustomerDeleted, accountDeleted: !!memberId };
}

// Sent from declineServiceRequest, declineOvernightRequest, and
// cancelOvernightReservation — NOT declineMembershipRequest, which stays
// silent for now (not asked for, and a declined membership signup usually
// follows a conversation that already happened elsewhere, unlike a
// one-time request/reservation that could otherwise be declined or
// cancelled with zero visible sign anything happened).
//
// Accepts either shape this codebase uses for "someone's one-time
// booking" — a submissions doc (service/dogs/ownerName, and email present
// only for a public, net-new service_request) or an overnights doc
// (serviceType/dogName singular/memberName, never its own email at all).
// Falls back to the member doc for whichever fields the given shape
// doesn't carry directly. Callers must call this BEFORE
// runDeclineRequestOrphanCleanup for a true net-new decline: that function
// can delete the member doc, and this needs to have already read it by
// then.
//
// refundedCents: set only by cancelOvernightReservation, for a reservation
// that was charged and then refunded in Stripe. Sends the refund version of
// the email instead, since request-declined says nothing was charged.
async function sendRequestDeclinedEmail(doc, contextId, refundedCents = 0) {
  let email = doc.email || null;
  let name = doc.ownerName || doc.memberName || null;
  // doc.dogs (a real array) only ever comes from a submissions doc — an
  // overnights doc has no such field, only a single dogName (the FIRST
  // dog's name only — see runServiceOrOvernightBookingDoc). That singular
  // fallback must never be treated as "good enough" ahead of the member
  // record's full dogs[] — otherwise a multi-dog household's cancellation
  // email silently drops every dog but the first. Only used as a last
  // resort, after a member-record lookup has already been tried.
  let dogs = (doc.dogs && doc.dogs.length) ? doc.dogs : null;
  if ((!email || !name || !dogs) && doc.memberId) {
    const memberSnap = await db.collection('members').doc(doc.memberId).get();
    const member = memberSnap.data();
    if (member) {
      email = email || member.email;
      name = name || member.name;
      dogs = dogs || member.dogs;
    }
  }
  if (!dogs || !dogs.length) {
    dogs = doc.dogName ? [{ name: doc.dogName }] : [];
  }
  if (!email) {
    console.error(`sendRequestDeclinedEmail: no email found for ${contextId}.`);
    return;
  }

  const { SERVICE_PRICES, resolveServiceKey } = await import('./pricing.js');
  const serviceLabel = SERVICE_PRICES[resolveServiceKey(doc.service || doc.serviceType)]?.name
    || doc.service || doc.serviceType || 'your request';
  const petNames = (dogs || []).map((d) => d && d.name).filter(Boolean);
  const startDateStr = doc.startDate?.toDate ? isoDateStr(doc.startDate.toDate()) : null;
  const endDateStr = doc.endDate?.toDate ? isoDateStr(doc.endDate.toDate()) : null;

  try {
    await sendEmail({
      to: email,
      template: refundedCents > 0 ? 'reservation-canceled-refund' : 'request-declined',
      data: {
        firstName: (name || '').trim().split(/\s+/)[0] || 'there',
        petNames, serviceLabel, startDateStr, endDateStr,
        ...(refundedCents > 0 ? { refundedCents } : {}),
      },
      idempotencyKey: `request-declined:${contextId}`,
    });
  } catch (e) {
    // sendEmail's own contract is "never throws" — this catch exists only
    // as defense-in-depth so a future change to that contract can't
    // silently take the decline action down with it.
    console.error(`sendRequestDeclinedEmail: threw unexpectedly for ${contextId}:`, e.message);
  }
}

exports.declineMembershipRequest = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  if (sub.type !== 'membership_request') {
    throw new HttpsError('failed-precondition', `Expected a membership_request, got ${sub.type}.`);
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  return runDeclineRequestOrphanCleanup(stripe, subRef, sub);
});

// ─────────────────────────────────────────────────────────────────────────
// Confirms a portal-submitted "Become a Member" request — an existing
// (Travel-tier) member with a portal account, dogs on file, and a card
// already on file, requesting to start the recurring Member subscription.
// Deliberately NOT routed through declineMembershipRequest's cleanup or
// completeMeetGreetAndCreateAccount's account-creation path above — both
// assume a net-new prospect with no account yet; this member already has
// a legitimate Stripe customer from a prior one-time booking, so nothing
// here should ever touch or delete it.
//
// Distinguished from a public-form membership_request by carrying
// memberId + requestedWalkDays/requestedTimeSlot at creation (see
// portal-account.html's submitBecomeMember) — a public submission never
// has memberId set until admin runs it through Add Member, and uses the
// free-text days/timeWindow fields instead.
//
// status starts at 'awaiting_review', NOT 'pending' — confirmCardOnFile
// (above) auto-runs finalizeSubmissionIfReady on every one of a member's
// 'pending' submissions the instant they touch their card, which would
// let this request start billing before admin ever reviewed it if the
// member happened to update their card in the meantime. This function
// flips status to 'pending' and calls finalizeSubmissionIfReady in the
// same request, right after actually setting up the member doc it
// depends on — so there's no window where a 'pending' status exists
// without the tier/schedule already being real.
exports.confirmMembershipUpgradeRequest = onCall({
  secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  if (sub.type !== 'membership_request' || !sub.memberId || !Array.isArray(sub.requestedWalkDays)) {
    throw new HttpsError('failed-precondition', 'This isn\'t a portal membership-upgrade request.');
  }
  if (sub.status !== 'awaiting_review') {
    throw new HttpsError('failed-precondition', `This request has already been acted on (status: ${sub.status}).`);
  }
  if (!sub.requestedWalkDays.length || !sub.requestedTimeSlot) {
    throw new HttpsError('failed-precondition', 'The request is missing a walk day or time slot.');
  }

  const memberRef = db.collection('members').doc(sub.memberId);
  const memberSnap = await memberRef.get();
  const member = memberSnap.data();
  if (!member) throw new HttpsError('not-found', 'Member not found.');
  if (member.tier === 'Member') {
    throw new HttpsError('failed-precondition', 'This member is already a Member.');
  }

  await memberRef.set({
    tier: 'Member',
    status: 'active',
    defaultWalkDays: sub.requestedWalkDays,
    defaultTimeSlot: sub.requestedTimeSlot,
  }, { merge: true });

  await subRef.set({ status: 'pending' }, { merge: true });

  await finalizeSubmissionIfReady(submissionId);

  // finalizeSubmissionIfReady records partial failures (a failed first
  // charge, a failed confirmation email) on the submission itself rather
  // than throwing — re-read it so the admin sees the real outcome instead
  // of a blanket "success" that might be hiding a stuck charge.
  const finalSnap = await subRef.get();
  const final = finalSnap.data() || {};
  return { success: true, status: final.status || null, finalizeError: final.finalizeError || null };
});

// service_request never carried this cleanup before — declining used to be
// a plain client-side status update (admin/dashboard.html), safe only
// because no account could exist yet at decline time under the old flow.
// Same orphan-cleanup logic as declineMembershipRequest above, now that
// completeMeetGreetAndCreateAccount can leave a net-new service_request
// with a real account and no card. overnight_request is NOT covered here —
// it never creates a new account (always an existing member), so its
// decline stays the simple client-side status update it always was.
// True when this submission's own reservation (an overnights doc,
// submissionId-linked — see runServiceOrOvernightBookingDoc) was already
// cancelled via cancelOvernightReservation, which sends this exact same
// decline email itself. Without this check, the recommended sequence for
// an already-confirmed-but-stuck request — Cancel Reservation, then
// Decline the request too, so it can't later auto-finalize in the
// background and send a contradictory "confirmed" email — would email the
// member the SAME "we can't accommodate this" message twice.
async function reservationAlreadyDeclinedFor(submissionId) {
  const snap = await db.collection('overnights')
    .where('submissionId', '==', submissionId)
    .where('status', '==', 'cancelled')
    .limit(1)
    .get();
  return !snap.empty;
}

exports.declineServiceRequest = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  // notify: false is the dashboard's "Decline without email" — same
  // cleanup and status change, just no request-declined email (for when
  // the customer already told us they don't need care, e.g. a pet passed
  // away). Anything other than an explicit false still emails.
  const { submissionId, notify } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  if (sub.type !== 'service_request') {
    throw new HttpsError('failed-precondition', `Expected a service_request, got ${sub.type}.`);
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const result = await runDeclineRequestOrphanCleanup(stripe, subRef, sub);
  // Safe to run AFTER cleanup even though cleanup can delete the member
  // doc: that only happens for a true net-new decline, and a net-new
  // service_request always carries email/ownerName directly on the
  // submission itself (the public form collects them) — sendRequestDeclinedEmail
  // reads those first and only falls back to the member doc for an
  // established member's request, which cleanup never deletes.
  if (notify !== false && !(await reservationAlreadyDeclinedFor(submissionId))) {
    await sendRequestDeclinedEmail(sub, `sub:${submissionId}`);
  }
  return result;
});

// overnight_request never needed runDeclineRequestOrphanCleanup's account
// teardown — unlike a net-new service_request, this type is only ever
// submitted by an existing, authenticated member (portal-request-extras.html),
// so there's never an orphaned account to worry about. Was a plain
// client-side updateDoc for exactly that reason; now a callable purely so
// it can send the same decline notification declineServiceRequest does —
// the status write itself is otherwise unchanged.
exports.declineOvernightRequest = onCall({ secrets: [RESEND_API_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  // notify: false skips the email, same as declineServiceRequest above.
  const { submissionId, notify } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  if (sub.type !== 'overnight_request') {
    throw new HttpsError('failed-precondition', `Expected an overnight_request, got ${sub.type}.`);
  }
  if (sub.status === 'confirmed') {
    throw new HttpsError('failed-precondition', 'This request already has billing started — decline does not apply.');
  }
  if (sub.status === 'declined') {
    throw new HttpsError('failed-precondition', 'This request was already declined.');
  }

  await subRef.set({
    status: 'declined', read: true, declinedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  if (notify !== false && !(await reservationAlreadyDeclinedFor(submissionId))) {
    await sendRequestDeclinedEmail(sub, `sub:${submissionId}`);
  }
  return { success: true };
});

// Cancels an already-CONFIRMED reservation (an overnights doc), not just
// the request that created it — the gap that surfaced when a service/
// overnight request got stuck (confirmed dates, no card, never finished —
// see finalizeSubmissionIfReady) with a real reservation already created
// and a walker already assigned: declining the SUBMISSION never touched
// that reservation at all, leaving it live, still assigned, and still on
// chargeScheduledReservations' every-15-minutes charge sweep regardless of
// the submission's own status. This is the missing other half — it acts
// directly on the reservation itself, independent of whatever the
// originating submission's status says.
//
// chargePending: false stops chargeScheduledReservations from ever
// touching this doc again (it only queries chargePending == true); status:
// 'cancelled' is belt-and-suspenders, since CHARGEABLE_OVERNIGHT_STATUSES
// no longer includes it either. Unassigns the walker unconditionally —
// there's nothing left for them to do once this is cancelled, and an admin
// shouldn't have to remember that as a separate manual step.
//
// A reservation that was already charged can only be canceled once Stripe
// shows a refund on that payment. The refund itself is always issued by hand
// in Stripe (this never moves money), and nothing syncs it back here, so
// Stripe is asked directly.
exports.cancelOvernightReservation = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { overnightId } = request.data || {};
  if (!overnightId) throw new HttpsError('invalid-argument', 'overnightId is required.');

  const ref = db.collection('overnights').doc(overnightId);
  const snap = await ref.get();
  const data = snap.data();
  if (!data) throw new HttpsError('not-found', 'Reservation not found.');
  if (data.status === 'cancelled') {
    throw new HttpsError('failed-precondition', 'This reservation was already canceled.');
  }
  if (data.status === 'completed') {
    throw new HttpsError('failed-precondition', "This reservation is already completed — it can't be canceled.");
  }
  let refundedCents = 0;
  if (data.chargeAttempt?.status === 'charged') {
    const paymentIntentId = data.chargeAttempt.paymentIntentId || data.lastChargeId;
    if (!paymentIntentId) {
      throw new HttpsError('failed-precondition', "This reservation was paid for with credits, not a card, so there's no Stripe refund to check. It can't be canceled here.");
    }
    try {
      const stripe = stripeClient(STRIPE_SECRET_KEY.value());
      const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
      refundedCents = paymentIntent.latest_charge?.amount_refunded || 0;
    } catch (e) {
      console.error(`cancelOvernightReservation: couldn't check refund for ${overnightId}:`, e.message);
      throw new HttpsError('internal', "Couldn't check Stripe for a refund, so nothing was canceled. Please try again.");
    }
    if (!refundedCents) {
      throw new HttpsError('failed-precondition', 'This reservation was already charged, and Stripe shows no refund yet. Refund it in Stripe first, then cancel here.');
    }
  }

  await ref.set({
    status: 'cancelled', chargePending: false, cancelledAt: FieldValue.serverTimestamp(),
    walkerId: '', walkerName: '',
    // Drops any walker covering individual visits too, so it leaves their
    // dashboards along with the default's.
    walkerIds: [],
    ...(refundedCents > 0 ? { refundedCents } : {}),
  }, { merge: true });
  await sendRequestDeclinedEmail(data, `ovn:${overnightId}`, refundedCents);
  return { success: true };
});

// linkServiceRequestBilling removed — its only caller was
// confirmServiceRequest (admin/dashboard.html), which markDatesConfirmed/
// confirmRequestDates replaced. stripeCustomerId now only ever lands on
// billing via createAuthenticatedSetupIntent, and referral-field copying
// moved to completeMeetGreetAndCreateAccount — see its own comment.

// What a charge of amountInCentsRequested would take off for this member,
// from their billing doc: pendingReferralCredit first, then (only before
// their first payment is recorded) the new-member referral discount. The
// ONE place this math lives — chargeCustomerCard charges with it and the
// confirmation emails preview it (previewChargeCredits), so an email can't
// promise a different credit than the charge takes. Pure reads, commits
// nothing.
//
// New-member referral discount — a separate mechanism from
// pendingReferralCredit (that one only ever holds a balance from a PRIOR
// completed payment; a brand-new Travel-tier member has nothing pending yet). Decided fresh right
// here, a pure read that commits nothing (see resolveNewMemberReferralDiscount),
// so a retried/failed charge safely re-evaluates instead of trusting a stale
// decision. Gated on billingData.referralCreditChecked: once this member's
// first-payment outcome has ever been recorded, every later chargeSavedCard
// call (a returning Travel-tier client's next booking) must never re-discount
// them again. Capped at 50% of the ORIGINAL requested amount — never more than
// half off any one charge — and separately bounded by whatever's left after
// the pendingReferralCredit application above, so the two mechanisms can never
// combine to charge less than $0. Applies ONLY to this one charge: whatever
// the cap leaves unclaimed is forfeited, not carried forward or credited
// later — a $25 drop-in visit against a $50 code caps the discount at
// $12.50, and the other $37.50 is simply gone. Deliberate: the code's full
// face value was never a guarantee, only an upper bound on this charge.
async function computeChargeCredits(memberId, billingData, amountInCentsRequested) {
  let creditAppliedCents = 0;
  const pendingCredit = billingData.pendingReferralCredit || 0;
  if (pendingCredit > 0) {
    creditAppliedCents = Math.min(Math.round(pendingCredit * 100), amountInCentsRequested);
  }
  let referralDiscount = null;
  let discountCents = 0;
  if (!billingData.referralCreditChecked) {
    const memberSnap = await db.collection('members').doc(memberId).get();
    const memberData = memberSnap.data();
    if (memberData) {
      referralDiscount = await resolveNewMemberReferralDiscount(memberId, billingData, memberData);
      if (referralDiscount.decision === 'approved') {
        const cappedAtHalf = Math.floor(amountInCentsRequested / 2);
        const remainingAfterPendingCredit = Math.max(0, amountInCentsRequested - creditAppliedCents);
        discountCents = Math.min(referralDiscount.discountCents, cappedAtHalf, remainingAfterPendingCredit);
      }
    }
  }
  return { creditAppliedCents, discountCents, referralDiscount };
}

// The credits a not-yet-run charge is expected to take, in dollars, for a
// confirmation email. Best-effort: a failed read previews no credit rather
// than blocking the email. The real charge re-decides at charge time, so if
// something else uses the credit first, it can come out smaller than shown.
//
// giftBooking (see giftBookingFromOvernight) folds any gift package visits into
// creditApplied, since these emails show one account credit line.
async function previewChargeCredits(memberId, amountInDollars, giftBooking = null) {
  try {
    const billingData = (await billingRef(memberId).get()).data() || {};
    const requestedCents = Math.round((amountInDollars || 0) * 100);
    const gift = await planGiftPackageCredit(memberId, billingData, giftBooking, requestedCents);
    const afterGiftCents = requestedCents - gift.creditCents;
    const { creditAppliedCents, discountCents } = afterGiftCents > 0
      ? await computeChargeCredits(memberId, billingData, afterGiftCents)
      : { creditAppliedCents: 0, discountCents: 0 };
    return { creditApplied: (creditAppliedCents + gift.creditCents) / 100, referralDiscountApplied: discountCents / 100 };
  } catch (e) {
    console.error(`previewChargeCredits: couldn't preview credits for ${memberId}:`, e.message);
    return { creditApplied: 0, referralDiscountApplied: 0 };
  }
}

// Portal booking pages (portal-request-extras.html, portal-extend-walk.html)
// show the signed-in member what their credits would take off an estimate
// before they submit. Same math as the charge (planGiftPackageCredit, then
// computeChargeCredits), keyed on request.auth.uid only, so a member can only
// ever see their own. Commits nothing. amountInDollars is the page's estimate
// AFTER any Friends & Family discount (the page applies that itself with
// pricing.js's applyTravelDiscount, the same way the admin review does).
// booking is { serviceKey, visits } for a walk or pet sitting estimate; a walk
// extension passes none, since its upcharge never uses a package visit.
exports.previewMyChargeCredits = onCall(async (request) => {
  const memberId = request.auth?.uid;
  if (!memberId) throw new HttpsError('unauthenticated', 'Please sign in.');
  const amountInDollars = Number(request.data?.amountInDollars);
  if (!Number.isFinite(amountInDollars) || amountInDollars <= 0 || amountInDollars > 20000) {
    return { giftCredit: 0, giftVisitsUsed: 0, creditApplied: 0, referralDiscountApplied: 0 };
  }
  const rawBooking = request.data?.booking;
  const visits = Math.floor(Number(rawBooking?.visits));
  const serviceKey = typeof rawBooking?.serviceKey === 'string' ? rawBooking.serviceKey : '';
  try {
    const billingData = (await billingRef(memberId).get()).data() || {};
    const { isTravelDiscountService } = await import('./pricing.js');
    const discountOn = billingData.travelDiscountActive === true && billingData.travelDiscountPercent > 0;
    const booking = serviceKey && visits > 0 && visits <= 500
      ? { serviceKey, visits, travelDiscountApplied: discountOn && isTravelDiscountService(serviceKey) }
      : null;
    const requestedCents = Math.round(amountInDollars * 100);
    const gift = await planGiftPackageCredit(memberId, billingData, booking, requestedCents);
    const afterGiftCents = requestedCents - gift.creditCents;
    const { creditAppliedCents, discountCents } = afterGiftCents > 0
      ? await computeChargeCredits(memberId, billingData, afterGiftCents)
      : { creditAppliedCents: 0, discountCents: 0 };
    return {
      giftCredit: gift.creditCents / 100,
      giftVisitsUsed: gift.visitsUsed,
      creditApplied: creditAppliedCents / 100,
      referralDiscountApplied: discountCents / 100,
    };
  } catch (e) {
    console.error(`previewMyChargeCredits: couldn't preview credits for ${memberId}:`, e.message);
    return { giftCredit: 0, giftVisitsUsed: 0, creditApplied: 0, referralDiscountApplied: 0 };
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Core one-time-charge logic, extracted from chargeSavedCard below so it can
// be shared with chargeScheduledReservations (the 24h-delayed reservation
// charge) — a scheduled function has no request.auth, so it can never call
// an onCall function like chargeSavedCard directly. attemptField defaults to
// 'lastChargeAttempt' (chargeSavedCard's original field name, unchanged);
// the scheduled function passes 'chargeAttempt', matching the overnights
// schema.
//
// stripeCustomerId is resolved from members/{memberId}/private/billing, not
// from docData — a submission or overnights doc no longer carries its own
// copy (card capture now happens once, in the portal, after the account
// exists). Both callers' docs always carry memberId by the time either can
// reach a chargeable state: a submission only gets here via completeMeetGreet-
// AndCreateAccount (public/net-new) or the authenticated portal create path
// (already an existing member); an overnights doc is never created for
// anyone but an existing member. So requiring memberId here, rather than a
// per-doc stripeCustomerId, is strictly narrowing what this function trusts,
// not widening it.
// ─────────────────────────────────────────────────────────────────────────
//
// giftBooking is passed only by the walk and pet sitting charges, so a walk
// extension's upcharge (chargeSavedCard) can never use up a package visit.
// The two "this member has no card" failures in chargeCustomerCard, tagged so
// the scheduled sweep can tell "waiting on a card" apart from a real decline.
// Both are thrown before anything is written or sent to Stripe, so a caller
// that treats them as "not yet" leaves nothing half-done behind.
function noCardError(message) {
  const err = new HttpsError('failed-precondition', message);
  err.noCard = true;
  return err;
}

async function chargeCustomerCard(stripe, docRef, docData, { chargeKey, amountInDollars, description, attemptField = 'lastChargeAttempt', giftBooking = null }) {
  const memberId = docData?.memberId || null;
  if (!memberId) {
    throw new HttpsError('failed-precondition', 'No member linked to this charge.');
  }

  const billingSnap = await billingRef(memberId).get();
  const billingData = billingSnap.data() || {};
  const stripeCustomerId = billingData.stripeCustomerId;
  if (!stripeCustomerId) {
    throw noCardError('No saved card found for this member.');
  }

  // Idempotency guard #1: never charge the same chargeKey twice, however
  // this call is retried (double-click, two admin tabs open on the same
  // request, a retried call after a network hiccup) — same pattern as
  // chargeCurrentMonthWalks' currentMonthCharge guard. Blocks ONLY on a
  // prior 'charged' outcome for this exact key — never on 'failed', so a
  // transient Stripe error can always be retried rather than permanently
  // wedging a legitimate charge.
  const priorAttempt = docData[attemptField];
  if (priorAttempt && priorAttempt.chargeKey === chargeKey && priorAttempt.status === 'charged') {
    return {
      success: true, alreadyCharged: true,
      paymentIntentId: docData.lastChargeId || null,
      creditApplied: docData.referralCreditApplied || 0,
      referralDiscountApplied: docData.referralDiscountApplied || 0,
      giftPackageApplied: docData.giftPackageApplied || 0,
    };
  }

  // Attempt ordinal for this exact chargeKey: 0 for a first attempt, then 1,
  // 2, ... for each retry after a recorded failure. Feeds BOTH the Stripe
  // idempotency key and the failureCount written on failure below, derived
  // once here so those two can never disagree about which attempt this is.
  const attemptNo = priorAttempt?.chargeKey === chargeKey ? (priorAttempt.failureCount || 0) : 0;

  // Friends & Family silent-failure guard. Travel service totals are
  // computed client-side in admin/dashboard.html (confirmRequestDates,
  // reviewRecalcOvernight) — this function has always trusted whatever
  // amountInDollars it's handed, the same trust boundary chargeSavedCard has
  // had since before this feature. That's fine for a normal charge, but a
  // member with a snapshotted travelDiscountPercent is exactly the case
  // where "trust the client" can silently cost real money: any travel
  // charge path — today's or a future one — that forgets to apply the
  // discount would otherwise charge full price with no error at all. Rather
  // than re-deriving the correct amount here (which would mean duplicating
  // pricing.js's whole calculation, the bigger server-recompute rework this
  // build deliberately avoided), this only checks for a marker —
  // travelDiscountApplied — that every travel-total call site now sets
  // alongside amountInDollars (see markDatesConfirmed's `reviewed` object).
  // Missing marker + a travel-type charge + a member who has a discount to
  // apply = hard fail, never a silent full-price charge. isTravelDiscountService
  // reads travelDiscountEligible directly off each SERVICE_PRICES entry
  // (pricing.js), not a unit check or a separate list — the exact same
  // function admin/dashboard.html's discount application reads, so this
  // assertion and that application can never disagree about what counts as
  // "travel." A walk/extended-walk charge for the same member is correctly
  // exempt, since Friends & Family never discounts those.
  //
  // travelDiscountActive gates this whole guard — Alison can turn an
  // individual member's discount off (setFriendsFamilyDiscountActive) without
  // clearing travelDiscountPercent, so the percent alone is no longer proof
  // the discount should apply. Checked with === true, not truthiness: a
  // member with travelDiscountPercent set but no travelDiscountActive field
  // at all (every Friends & Family member granted before this switch
  // existed) must resolve to inactive, not active — same "explicit state,
  // never an inferred default" posture as hasActiveSubscription elsewhere in
  // this file. Concretely: this guard is skipped entirely while inactive, so
  // a charge proceeds at full price with no travelDiscountApplied
  // requirement, which is correct — there's nothing to enforce when no
  // discount should be applied.
  if (billingData.travelDiscountPercent > 0 && billingData.travelDiscountActive === true) {
    const { isTravelDiscountService } = await import('./pricing.js');
    const rawServiceKey = docData.service || docData.serviceType || null;
    const isTravelCharge = !!rawServiceKey && isTravelDiscountService(rawServiceKey);
    if (isTravelCharge && !docData.travelDiscountApplied) {
      throw new HttpsError('failed-precondition', `Member ${memberId} has an active Friends & Family travel discount, but this charge was not computed with it applied — recompute from the review screen before charging.`);
    }
  }

  // Symmetric case to the guard directly above, added alongside it rather
  // than folded in: that guard only catches a discount that SHOULD have
  // applied and didn't (billingData.travelDiscountActive === true). This
  // catches the mirror gap — a discount that shouldn't apply anymore but
  // was submitted as applied anyway. Concretely: an admin has a review
  // screen open in one browser tab, the discount gets turned off for this
  // member in another tab (setFriendsFamilyDiscountActive), and the first
  // tab's stale in-memory billing state still computes and submits
  // amountInDollars with travelDiscountApplied: true. billingData here is
  // read fresh from Firestore in this same function, so it's already
  // correctly travelDiscountActive: false by the time this runs — that
  // freshness is what makes this check trustworthy regardless of how stale
  // the client's own state was. Without this, that charge would sail
  // through at the stale discounted amount, since the guard above only
  // fires while travelDiscountActive is true and is skipped entirely here.
  if (docData.travelDiscountApplied === true && billingData.travelDiscountActive !== true) {
    throw new HttpsError('failed-precondition', `Member ${memberId}'s Friends & Family discount is not currently active, but this charge was computed with it applied — likely a stale admin tab left open from before the discount was turned off. Reopen the review screen to recompute the total, then charge again.`);
  }

  // Travel-tier clients receive referral credit as a Firestore balance
  // (members/{id}/private/billing.pendingReferralCredit) instead of a Stripe
  // customer balance — see issueReferralCredit — since they have no ongoing
  // Stripe subscription for a balance credit to naturally apply against.
  // Whatever's pending gets applied here, on their next charge, capped at
  // this charge's own amount (never a negative charge, never over-applies).
  // Cents throughout to avoid floating-point drift on the subtraction.
  const amountInCentsRequested = Math.round(amountInDollars * 100);

  // Gift package visits come off first, so other credits only apply to what's
  // left. If a package covers the whole charge, computeChargeCredits is skipped
  // altogether: this isn't the member's first real payment, and resolving their
  // referral discount against $0 would forfeit it. A failed read here throws
  // rather than charging full price, and the charge stays retryable.
  const gift = await planGiftPackageCredit(memberId, billingData, giftBooking, amountInCentsRequested);
  const amountAfterGiftCents = amountInCentsRequested - gift.creditCents;
  const { creditAppliedCents, discountCents, referralDiscount } = amountAfterGiftCents > 0
    ? await computeChargeCredits(memberId, billingData, amountAfterGiftCents)
    : { creditAppliedCents: 0, discountCents: 0, referralDiscount: null };

  const chargeAmountInCents = amountAfterGiftCents - creditAppliedCents - discountCents;
  const giftPackageApplied = gift.creditCents / 100;
  const creditApplied = creditAppliedCents / 100;
  const referralDiscountApplied = discountCents / 100;
  const chargeAmountInDollars = chargeAmountInCents / 100;

  let paymentIntent = null;
  if (chargeAmountInCents > 0) {
    // Off-session because the client isn't present re-entering their card —
    // they authorized this charge when they added the card in their portal.
    const customer = await stripe.customers.retrieve(stripeCustomerId);
    const paymentMethods = await stripe.paymentMethods.list({ customer: customer.id, type: 'card' });
    if (!paymentMethods.data.length) {
      throw noCardError('Customer has no saved payment method.');
    }

    try {
      paymentIntent = await stripe.paymentIntents.create({
        amount: chargeAmountInCents,
        currency: 'usd',
        customer: customer.id,
        payment_method: paymentMethods.data[0].id,
        off_session: true,
        confirm: true,
        description: description || 'Port City Leash Club service',
      }, {
        // Idempotency guard #2, at Stripe itself: a retry that gets past the
        // Firestore guard above (e.g. two clicks racing before the first
        // write lands) resolves to the same PaymentIntent rather than a
        // second charge.
        //
        // Scoped to the ATTEMPT, not just the chargeKey. A key held constant
        // per chargeKey made every retry within 24h a silent no-op: Stripe
        // caches the first response for a key — including a 402 decline —
        // and replays it verbatim without ever touching the card. Diagnosed
        // 2026-09-22 on a live reservation: six POSTs to /v1/payment_intents,
        // one real decline and five replays, so an admin clicking "Retry
        // Charge" kept getting the original "insufficient funds" back from a
        // card that had since been funded. That directly contradicted guard
        // #1 above, which deliberately never blocks on a prior 'failed'
        // status precisely so a transient failure stays retryable.
        //
        // attemptNo still collapses a genuine RACE, which is all guard #2 was
        // ever for: two concurrent calls both read the same priorAttempt, so
        // they compute the same attemptNo and therefore the same key, and
        // Stripe resolves them to one PaymentIntent. failureCount only
        // advances once a failure is durably recorded, so it cannot diverge
        // mid-race. A SEQUENTIAL retry — an admin clicking after seeing the
        // failure — reads the incremented count and gets a fresh key, which
        // is exactly the case that has to reach the card.
        idempotencyKey: `charge-saved-card:${chargeKey}:${attemptNo}`,
      });
    } catch (e) {
      // Durable failure record, not a block — the guard above only ever
      // matches on status 'charged', so this same chargeKey stays retryable
      // rather than getting permanently wedged by one transient Stripe error.
      // failureCount tracks consecutive failures for this exact chargeKey —
      // it caps automatic retries and drives the idempotency key's attemptNo
      // above; chargeSavedCard's callers don't read it, it's just harmless
      // metadata for them. Derived from attemptNo so it resets to 1 rather
      // than carrying forward when priorAttempt belongs to a different
      // chargeKey (e.g. confirmWalkExtension charging a different subset of
      // walks) — that's a distinct logical charge, not a retry of this one.
      await docRef.set({
        [attemptField]: {
          chargeKey, status: 'failed', amount: chargeAmountInDollars,
          reason: e.message, failedAt: FieldValue.serverTimestamp(),
          failureCount: attemptNo + 1,
        },
      }, { merge: true }).catch(() => {});
      throw new HttpsError('internal', `Card charge failed: ${e.message}`);
    }
  }
  // chargeAmountInCents === 0 means the referral credit fully covered this
  // charge — Stripe doesn't allow a $0 PaymentIntent, so it's skipped
  // entirely rather than attempted; paymentIntent stays null and the
  // doc is still marked charged, since nothing further is owed.

  await docRef.set({
    paymentMethodStatus: 'charged',
    lastChargeId: paymentIntent ? paymentIntent.id : null,
    lastChargeAmount: chargeAmountInDollars,
    lastChargedAt: FieldValue.serverTimestamp(),
    [attemptField]: {
      chargeKey, status: 'charged', amount: chargeAmountInDollars,
      paymentIntentId: paymentIntent ? paymentIntent.id : null,
      chargedAt: FieldValue.serverTimestamp(),
    },
    ...(creditApplied > 0 ? { referralCreditApplied: creditApplied } : {}),
    ...(referralDiscountApplied > 0 ? { referralDiscountApplied } : {}),
    ...(gift.creditCents > 0 ? { giftPackageApplied, giftPackageVisitsUsed: gift.visitsUsed } : {}),
  }, { merge: true });

  if (creditAppliedCents > 0 && memberId) {
    await billingRef(memberId).set({
      pendingReferralCredit: FieldValue.increment(-creditApplied),
    }, { merge: true });
  }

  // Visits only come off once the charge has succeeded, so a declined or
  // canceled booking never touches a package. The card has been charged by this
  // point, so a failure here is flagged on the doc rather than thrown.
  if (gift.allocations.length) {
    await commitGiftPackageCredit(gift.allocations, memberId, chargeKey).catch(async (e) => {
      console.error(`chargeCustomerCard: couldn't take gift package visits for ${chargeKey}:`, e.message);
      await docRef.set({ giftPackageCommitError: String(e.message).slice(0, 300) }, { merge: true }).catch(() => {});
    });
  }

  // Post-charge commit for the discount decided above — see
  // finalizeNewMemberReferralDiscount. This is Travel-tier's equivalent of
  // stripeWebhook's invoice.paid branch: Travel-tier clients are charged via
  // a one-off PaymentIntent, never a Stripe Invoice, so invoice.paid never
  // fires for them at all. Only called when referralDiscount was actually
  // computed above (i.e. this genuinely might be the member's first
  // payment) — never throws, never re-decides eligibility, only records
  // what was already applied to the charge that just succeeded.
  if (referralDiscount) {
    await finalizeNewMemberReferralDiscount(stripe, memberId, billingData.referralSubmissionId || null, referralDiscount, discountCents);
  }

  return {
    success: true, paymentIntentId: paymentIntent ? paymentIntent.id : null,
    creditApplied, referralDiscountApplied, giftPackageApplied,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// 1b. Member-initiated feedback + tips on a completed walk or overnight/
//    check-in visit (portal-walk-history.html's Care History cards). Both
//    submitWalkFeedback and chargeWalkTip need the exact same "is this my
//    own, already-completed record" lookup, over two different shapes (a
//    single walks/{id} doc vs. one entry inside an overnights/{id}.visits[]
//    array) — factored out once here rather than duplicated in both.
// ─────────────────────────────────────────────────────────────────────────
async function resolveOwnedCompletedRecord(uid, { recordType, walkId, overnightId, visitId } = {}) {
  if (recordType === 'walk') {
    if (!walkId) throw new HttpsError('invalid-argument', 'walkId is required.');
    const ref = db.collection('walks').doc(walkId);
    const snap = await ref.get();
    const data = snap.data();
    if (!data) throw new HttpsError('not-found', 'Walk not found.');
    if (data.memberId !== uid) throw new HttpsError('permission-denied', 'That walk does not belong to you.');
    if (data.status !== 'completed') throw new HttpsError('failed-precondition', 'This walk is not completed yet.');
    return { kind: 'walk', ref, data, memberId: data.memberId };
  }
  if (recordType === 'visit') {
    if (!overnightId || !visitId) throw new HttpsError('invalid-argument', 'overnightId and visitId are required.');
    const ref = db.collection('overnights').doc(overnightId);
    const snap = await ref.get();
    const overnight = snap.data();
    if (!overnight) throw new HttpsError('not-found', 'Reservation not found.');
    if (overnight.memberId !== uid) throw new HttpsError('permission-denied', 'That reservation does not belong to you.');
    const visit = (Array.isArray(overnight.visits) ? overnight.visits : []).find(v => v.id === visitId);
    if (!visit) throw new HttpsError('not-found', 'Visit not found.');
    if (visit.status !== 'completed') throw new HttpsError('failed-precondition', 'This visit is not completed yet.');
    return { kind: 'visit', ref, data: visit, memberId: overnight.memberId };
  }
  // 'overnight' is the whole RESERVATION, not one visit inside it — used
  // only for feedback (submitWalkFeedback), never for tips. A multi-day
  // stay can carry a dozen individually-completed visits; asking a member
  // to rate every one of them separately trains them to ignore the prompt.
  // One rating per reservation, submitted once the whole thing hits
  // status: 'completed' (set automatically the moment its last visit is
  // marked done — see completeVisit, walker/dashboard.html), covers what
  // the member actually experienced as one continuous stay. Per-visit
  // TIPS are a separate, deliberately-kept-granular concept (recordType
  // 'visit' above) — a member tipping for one especially great day is a
  // real, different thing from rating the stay overall.
  if (recordType === 'overnight') {
    if (!overnightId) throw new HttpsError('invalid-argument', 'overnightId is required.');
    const ref = db.collection('overnights').doc(overnightId);
    const snap = await ref.get();
    const overnight = snap.data();
    if (!overnight) throw new HttpsError('not-found', 'Reservation not found.');
    if (overnight.memberId !== uid) throw new HttpsError('permission-denied', 'That reservation does not belong to you.');
    if (overnight.status !== 'completed') throw new HttpsError('failed-precondition', 'This reservation is not completed yet.');
    return { kind: 'overnight', ref, data: overnight, memberId: overnight.memberId };
  }
  throw new HttpsError('invalid-argument', 'recordType must be "walk", "visit", or "overnight".');
}

// Merges `patch` onto the resolved record — a top-level field set for a
// walk doc or a whole-reservation overnight doc, or a replace-in-place of
// the matching visits[] element inside a transaction for a single visit
// (re-read fresh each retry, same pattern as completeVisit's own
// visits-array update in walker/dashboard.html).
async function writeOwnedRecordPatch(record, patch) {
  if (record.kind === 'walk' || record.kind === 'overnight') {
    await record.ref.set(patch, { merge: true });
    return;
  }
  await db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(record.ref);
    const freshVisits = (freshSnap.data()?.visits || [])
      .map(v => v.id === record.data.id ? { ...v, ...patch } : v);
    tx.update(record.ref, { visits: freshVisits });
  });
}

exports.submitWalkFeedback = onCall({}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in required.');
  const { rating, comment } = request.data || {};
  const ratingNum = Number(rating);
  if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) {
    throw new HttpsError('invalid-argument', 'rating must be an integer from 1 to 5.');
  }
  const trimmedComment = (typeof comment === 'string' ? comment : '').trim().slice(0, 1000) || null;

  const record = await resolveOwnedCompletedRecord(request.auth.uid, request.data || {});
  if (record.data.feedback) {
    throw new HttpsError('already-exists', 'Feedback was already submitted for this one.');
  }

  await writeOwnedRecordPatch(record, {
    feedback: { rating: ratingNum, comment: trimmedComment, submittedAt: Timestamp.now() },
  });
  return { success: true };
});

// Small, self-contained Stripe charge for a member-initiated tip —
// deliberately NOT built on chargeCustomerCard below. That helper is wired
// for SERVICE charges: it auto-applies a member's pendingReferralCredit
// balance toward whatever it's charging, and unconditionally stamps
// lastChargeId/lastChargeAmount/paymentMethodStatus onto whatever doc it's
// handed. A tip must never silently consume credit meant for the member's
// next real charge, and must never overwrite a reservation's own
// charge-audit fields — portal-walk-history.html's tip-percentage presets
// themselves read confirmedTotalCents/lastChargeAmount, so those fields
// have to keep meaning exactly what the reservation was actually charged.
async function runTipCharge(stripe, memberId, idempotencyKey, amountCents) {
  const billingSnap = await billingRef(memberId).get();
  const stripeCustomerId = billingSnap.data()?.stripeCustomerId;
  if (!stripeCustomerId) {
    return { chargeStatus: 'failed', amountCents, failureReason: 'No saved card on file.', attemptedAt: Timestamp.now() };
  }
  try {
    const customer = await stripe.customers.retrieve(stripeCustomerId);
    const paymentMethods = await stripe.paymentMethods.list({ customer: customer.id, type: 'card' });
    if (!paymentMethods.data.length) {
      return { chargeStatus: 'failed', amountCents, failureReason: 'No saved payment method.', attemptedAt: Timestamp.now() };
    }
    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency: 'usd',
      customer: customer.id,
      payment_method: paymentMethods.data[0].id,
      off_session: true,
      confirm: true,
      description: 'Port City Leash Club — tip',
    }, { idempotencyKey });
    return { chargeStatus: 'charged', amountCents, paymentIntentId: paymentIntent.id, chargedAt: Timestamp.now() };
  } catch (e) {
    return { chargeStatus: 'failed', amountCents, failureReason: e.message, attemptedAt: Timestamp.now() };
  }
}

exports.chargeWalkTip = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in required.');
  const amountCents = Math.round(Number(request.data?.amountInDollars) * 100);
  if (!Number.isFinite(amountCents) || amountCents < 100) {
    throw new HttpsError('invalid-argument', 'Tip must be at least $1.');
  }

  const record = await resolveOwnedCompletedRecord(request.auth.uid, request.data || {});
  if (record.data.tip?.chargeStatus === 'charged') {
    throw new HttpsError('already-exists', 'This one has already been tipped.');
  }

  // 'overnight' (a whole reservation, record.data === the overnights doc
  // itself) is the only tippable kind besides 'walk' now — tipping is a
  // single reservation-wide action (portal-walk-history.html), not
  // per-visit, so there's no more 'visit' case reaching this function in
  // practice. record.data.id would be undefined for 'overnight' (the doc's
  // own id lives on record.ref, not inside its data), which is exactly why
  // this needs its own branch rather than falling through to the old
  // visit-shaped key below.
  const idempotencyKey = record.kind === 'walk'
    ? `tip:walk:${record.ref.id}`
    : record.kind === 'overnight'
    ? `tip:overnight:${record.ref.id}`
    : `tip:visit:${record.ref.id}:${record.data.id}`;
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const result = await runTipCharge(stripe, record.memberId, idempotencyKey, amountCents);

  await writeOwnedRecordPatch(record, { tip: result });

  if (result.chargeStatus === 'failed') {
    throw new HttpsError('internal', result.failureReason || 'Tip charge failed — please try again.');
  }
  return { success: true, amountCents };
});

// ─────────────────────────────────────────────────────────────────────────
// 2. Charge the saved card for a one-time service (drop-in visit,
//    overnight stay, standard/extended walk). Admin-triggered only —
//    call this from the admin dashboard's "Confirm" button, after the
//    meet & greet (first-time clients) or immediately (returning clients).
//    Thin onCall wrapper around chargeCustomerCard above — auth check and
//    request-payload validation only; the charging logic itself is shared
//    with chargeScheduledReservations.
// ─────────────────────────────────────────────────────────────────────────
exports.chargeSavedCard = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);

  const { submissionId, amountInDollars, description, chargeKey: chargeKeyInput } = request.data || {};
  if (!submissionId || !amountInDollars) {
    throw new HttpsError('invalid-argument', 'submissionId and amountInDollars are required.');
  }
  // Defaults to submissionId — correct for every caller except
  // confirmWalkExtension, which confirms a checked SUBSET of a submission's
  // walks at a time. A later confirm of the remaining walks from that same
  // submission is a legitimate second charge, not a duplicate, so that
  // caller passes a finer key (submissionId + the sorted walk ids) instead.
  // See the idempotencyKey note on sendBookingConfirmedEmail in
  // confirmWalkExtension for the same problem solved the same way.
  const chargeKey = chargeKeyInput || submissionId;

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const subRef = db.collection('submissions').doc(submissionId);
  const subDoc = await subRef.get();
  const sub = subDoc.data();

  return chargeCustomerCard(stripe, subRef, sub, { chargeKey, amountInDollars, description });
});

// Charges one walk added with the admin Add Walk button, for a client the
// monthly walk bill never reaches (Travel tier, or a membership that has
// ended). Those walks used to be put on the calendar and never charged,
// while the walker was still paid for them (added 2026-11-11). Called by
// Add Walk's "Charge their card" box and by the Overview To Do item that
// lists such walks after the fact.
//
// The price is worked out here from the member's tier, never sent by the
// client: the standard walk price for Travel, the member walk price for a
// Member-tier client whose subscription ended, same pairing as the portal's
// extra walk. A walk the extension flow made 45 minutes was charged for the
// extra time on its own, so only the base walk is charged here. No email,
// by decision. The charge result lands on the walk doc itself
// (lastChargeAttempt etc., via chargeCustomerCard), which is what the To Do
// item reads to drop it.
// A member doc with no tier is a leftover, not a client (see the matching
// memberHasNoMonthlyBilling in admin/dashboard.html), so it never qualifies.
function walkHasNoMonthlyBilling(member) {
  return !!member?.tier && (member.tier === 'Travel' || member.hasActiveSubscription === false);
}

exports.chargeWalk = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { walkId } = request.data || {};
  if (!walkId || typeof walkId !== 'string') throw new HttpsError('invalid-argument', 'walkId is required.');

  const walkRef = db.collection('walks').doc(walkId);
  const walk = (await walkRef.get()).data();
  if (!walk) throw new HttpsError('not-found', 'Walk not found.');
  if (!walk.memberId || !walk.date?.toDate) throw new HttpsError('failed-precondition', 'This walk has no member or date.');
  if (walk.status === 'cancelled') throw new HttpsError('failed-precondition', 'This walk was canceled.');
  if (walk.submissionId) throw new HttpsError('failed-precondition', 'This walk was booked as its own request and charged there.');
  if (walk.billedPeriod) throw new HttpsError('failed-precondition', 'This walk was already billed on a monthly bill.');
  if (walk.chargeWaived) throw new HttpsError('failed-precondition', 'This walk was marked as no charge.');

  const member = (await db.collection('members').doc(walk.memberId).get()).data();
  if (!walkHasNoMonthlyBilling(member)) {
    throw new HttpsError('failed-precondition', 'This member has a monthly subscription, so this walk is charged on their monthly bill.');
  }

  const { SERVICE_PRICES } = await import('./pricing.js');
  const serviceKey = member.tier === 'Member' ? 'member-walk' : 'standard-walk';
  const amountInDollars = SERVICE_PRICES[serviceKey].price;
  const dogs = Array.isArray(member.dogs) ? member.dogs.map(d => d?.name).filter(Boolean) : [];
  const description = `Port City Leash Club - ${SERVICE_PRICES[serviceKey].name} ${isoDateStr(walk.date.toDate())}${dogs.length ? ` (${dogs.join(', ')})` : ''}`;

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  // One chargeKey per walk: a repeat click returns the earlier charge
  // instead of charging twice (chargeCustomerCard's alreadyCharged check).
  const result = await chargeCustomerCard(stripe, walkRef, walk, {
    chargeKey: `walk:${walkId}`,
    amountInDollars,
    description,
    giftBooking: { serviceKey, visits: 1, travelDiscountApplied: false },
  });
  return { ...result, amountInDollars };
});

// A reservation whose card keeps failing stops being retried automatically
// after this many consecutive failures (roughly 1 hour at the 15-minute
// schedule below) — a declined card doesn't get better by asking again every
// 15 minutes for a full day. needsReview is already set by the first failed
// attempt and stays set, so admin isn't relying on the retries themselves for
// visibility; once capped, resolution is manual via chargeSavedCard once the
// card issue is sorted out.
const MAX_SCHEDULED_CHARGE_ATTEMPTS = 4;

// Hours to wait after a failed attempt before the sweep tries again, indexed
// by how many failures this reservation has already recorded. Attempt 1 fires
// immediately at chargeScheduledFor (index 0 is never consulted, since there
// is no prior attempt to measure from); the three retries then land ~1, ~3 and
// ~6 days out.
//
// Before this existed, the sweep simply retried on its next 15-minute tick, so
// all four attempts burned inside ~45 minutes — four declines against a card
// whose balance could not plausibly have changed in between. Card networks
// discourage exactly that pattern, and for the overwhelmingly common decline
// reasons here (insufficient_funds, expired card) nothing about the outcome
// can differ until the member actually does something. Spacing the retries is
// what gives them the chance to.
const SCHEDULED_CHARGE_BACKOFF_HOURS = [0, 24, 48, 72];

// Minimum gap between MANUAL charge retries — the admin-facing "Retry Charge"
// (retryReservationCharge) and request "Retry" (retryFinalizeSubmission)
// buttons. This replaced a 24-hour block whose entire purpose was that a
// sooner retry could not possibly work: the Stripe idempotency key was
// constant per charge, so anything inside 24h replayed the cached decline.
// Both keys are now per-attempt, so a retry is a genuine new attempt at any
// point and that block no longer has anything to protect.
//
// A short rail is still worth keeping, for the same reason the sweep backs
// off: an immediate re-click after a decline is nearly always the same card in
// the same state, and repeatedly re-presenting it is a pattern card networks
// penalise. 15 minutes stops accidental hammering without getting in the way
// of the case that matters — a member fixing their card and an admin retrying
// — which realistically happens hours later, not seconds.
//
// This is NOT double-charge protection. That remains idempotency guard #1 in
// Firestore (blocks a prior 'charged'), the per-attempt Stripe key (collapses
// true races), and the dashboard's confirm() dialog naming the amount.
const MANUAL_CHARGE_RETRY_MIN_MINUTES = 15;

// Only these statuses are safe to charge — an allowlist, not a denylist, so
// any future status this doc might carry (e.g. a cancellation status, if one
// is ever added) fails safe by default instead of becoming chargeable by
// accident. Both values are real, current states: 'confirmed' is set at
// write time (confirmServiceRequest/confirmOvernight) and 'completed' is set
// by the walker's "Mark as Completed" action (walker/dashboard.html) — a
// walker finishing early shouldn't be able to make a reservation invisible
// to its own scheduled charge.
const CHARGEABLE_OVERNIGHT_STATUSES = ['confirmed', 'completed'];

// ─────────────────────────────────────────────────────────────────────────
// 2b. Charge confirmed reservations — pet sitting (check-in visits and
//    overnight stays) and, since 2026-11, one-time walks — 24 hours after
//    admin confirms them (or 48h before start for a few clients). Confirming
//    writes chargeScheduledFor, confirmedTotalCents, and chargePending: true
//    (on the overnights doc for pet sitting, on the submission for a walk)
//    but never charges immediately; this is what actually charges the card.
//
//    A member with no card yet is waited on, not failed: no retry counted,
//    and "No card on file" is flagged once, when the charge is actually due.
//    The first sweep after they add a card charges it.
//
//    Query filters on chargePending == true — a single equality filter, so
//    no composite index is needed, same reasoning as resumePausedMemberships'
//    single-filter pattern above. Deliberately NOT filtered on status: an
//    earlier version filtered on status == 'confirmed', which meant a walker
//    marking the reservation 'completed' before the 24-hour window elapsed
//    silently dropped it out of this query forever — an unpaid, completed
//    service with no error and no flag. chargePending is set true exactly
//    while a charge is owed and cleared the instant one succeeds, so it
//    tracks "is money owed" independently of the reservation's service-status
//    lifecycle. The "is it due yet" (chargeScheduledFor) and "is this status
//    safe to charge" (CHARGEABLE_OVERNIGHT_STATUSES) checks both happen in JS
//    inside the loop, same codebase convention.
//
//    Each candidate gets a FRESH .get() immediately before charging, not
//    just the query snapshot from the top of the run — admin may have
//    cancelled or modified this exact reservation sometime in the 24-hour
//    window, and a long-running batch can go stale by the time it reaches
//    a given doc.
//
//    Uses chargeCustomerCard (shared with chargeSavedCard above) with
//    attemptField: 'chargeAttempt' — the overnights-doc idempotency guard,
//    same shape and semantics as chargeSavedCard's lastChargeAttempt and
//    chargeCurrentMonthWalks' currentMonthCharge, just a different field
//    name so it reads clearly on this collection. chargePending is cleared
//    here, not inside chargeCustomerCard, so the shared helper stays
//    collection-agnostic — chargeSavedCard's submissions docs have no such
//    field.
//
//    A charge failure is not re-thrown past this loop (this is a scheduled
//    job, nothing is waiting to catch it) — chargeCustomerCard's own
//    failure branch already durably records the attempt (including
//    failureCount, which the cap above reads) on the overnights doc; on top
//    of that, this flags the member's billing record the same way
//    onOvernightCompleted already does for a payout-calc failure, so a
//    failed automated charge is visible on the admin Members table instead
//    of silently vanishing — see NEEDS_REVIEW_LABELS.reservation_charge_failed
//    in admin/dashboard.html.
// ─────────────────────────────────────────────────────────────────────────
exports.chargeScheduledReservations = onSchedule({
  schedule: 'every 15 minutes',
  secrets: [STRIPE_SECRET_KEY],
}, async () => {
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const now = new Date();
  // Pet sitting charges live on the overnights doc; a one-time walk's lives
  // on its submission (runServiceOrOvernightCharge), the same doc its charge
  // was always recorded on. Same sweep, same retry rules, for both.
  const [overnightSnap, walkSubSnap] = await Promise.all([
    db.collection('overnights').where('chargePending', '==', true).get(),
    db.collection('submissions').where('chargePending', '==', true).get(),
  ]);
  const candidates = [
    ...overnightSnap.docs.map((doc) => ({ doc, kind: 'overnight' })),
    ...walkSubSnap.docs.map((doc) => ({ doc, kind: 'walk' })),
  ];
  for (const { doc, kind } of candidates) {
    try {
      await sweepScheduledCharge(stripe, doc, kind, now);
    } catch (e) {
      // sweepScheduledCharge records its own failures; this only stops one
      // unexpected error from ending the whole run.
      console.error(`chargeScheduledReservations: unexpected error on ${doc.ref.path}:`, e.message);
    }
  }
});

// What a scheduled charge needs to know about its own doc: which attempt
// field it records on, the charge key, amount, description, and gift package
// booking. Overnights keep the exact values the sweep has always used; a walk
// uses the ones its old charge-at-confirm used, so a walk confirmed before
// this change and retried after it is still recognized as the same charge.
async function scheduledChargeParams(kind, id, data) {
  if (kind === 'overnight') {
    const isCheckin = data.serviceType === 'checkin' || data.serviceType === 'drop-in-visit';
    return {
      attemptField: 'chargeAttempt',
      chargeKey: `scheduled-reservation:${id}`,
      amountInDollars: (data.confirmedTotalCents || 0) / 100,
      description: `Port City Leash Club - ${isCheckin ? 'Drop-In Visits' : 'Overnight Stay'}`,
      giftBooking: giftBookingFromOvernight(data),
    };
  }
  const { SERVICE_PRICES, resolveServiceKey } = await import('./pricing.js');
  return {
    attemptField: 'lastChargeAttempt',
    chargeKey: id,
    amountInDollars: (data.confirmedTotalCents || 0) / 100,
    description: serviceChargeDescription(data.service, data, SERVICE_PRICES, resolveServiceKey),
    giftBooking: { serviceKey: resolveServiceKey(data.service), visits: Math.max(data.unitCount || 1, 1), travelDiscountApplied: false },
  };
}

// A scheduled walk charge is only owed while the walk it pays for is still
// on the calendar. Admin's Cancel walk deletes the walk doc, so a walk
// canceled before its charge came due is never charged.
async function scheduledWalkStillBooked(sub) {
  if (sub.status !== 'confirmed' || !sub.memberId || !sub.startDate?.toDate) return false;
  const walkSnap = await db.collection('walks').doc(`${sub.memberId}_${isoDateStr(sub.startDate.toDate())}`).get();
  const walk = walkSnap.data();
  return !!walk && walk.submissionId === sub.id && walk.status !== 'cancelled';
}

async function sweepScheduledCharge(stripe, candidate, kind, now) {
  const data = candidate.data();
  const scheduledFor = data.chargeScheduledFor?.toDate ? data.chargeScheduledFor.toDate() : null;
  if (!scheduledFor || scheduledFor > now) return;
  const attemptField = kind === 'overnight' ? 'chargeAttempt' : 'lastChargeAttempt';
  if (data[attemptField]?.status === 'charged') return; // cheap skip before the fresh re-read below
  // Legacy cap, kept so reservations that recorded failures before
  // chargeRetry existed stay capped rather than becoming eligible again.
  if (data[attemptField]?.status === 'failed' && (data[attemptField].failureCount || 0) >= MAX_SCHEDULED_CHARGE_ATTEMPTS) return;

  // Retry pacing. chargeRetry is THIS sweep's own bookkeeping, deliberately
  // separate from chargeAttempt: chargeCustomerCard only writes chargeAttempt
  // once a Stripe call has actually failed. Counting attempts here covers
  // every kind of real failure with one number, so the cap and the backoff
  // apply whether or not the card was ever actually reached. "No card yet"
  // is not counted (see the noCard branch below).
  const retryCount = data.chargeRetry?.count || 0;
  if (retryCount >= MAX_SCHEDULED_CHARGE_ATTEMPTS) return; // capped — needsReview already flagged, leave for manual resolution
  const lastAttemptAt = data.chargeRetry?.lastAttemptAt?.toDate ? data.chargeRetry.lastAttemptAt.toDate() : null;
  if (lastAttemptAt) {
    const waitHours = SCHEDULED_CHARGE_BACKOFF_HOURS[Math.min(retryCount, SCHEDULED_CHARGE_BACKOFF_HOURS.length - 1)];
    if (now.getTime() - lastAttemptAt.getTime() < waitHours * 60 * 60 * 1000) return;
  }

  // Fresh read immediately before charging — admin may have canceled or
  // changed this exact booking since the query ran.
  const freshSnap = await candidate.ref.get();
  const freshData = freshSnap.data();
  if (!freshData) return;
  if (kind === 'overnight') {
    if (!CHARGEABLE_OVERNIGHT_STATUSES.includes(freshData.status)) return;
  } else if (!(await scheduledWalkStillBooked({ ...freshData, id: candidate.id }))) {
    await candidate.ref.set({ chargePending: false, chargeAwaitingCard: false, chargeCanceledReason: 'walk_not_on_calendar' }, { merge: true });
    return;
  }

  // Already known to be waiting on a card, and still no card: nothing to
  // try. confirmCardOnFile (or getCardOnFile correcting a stale flag) sets
  // cardOnFile true when one is added, and the next sweep charges it.
  const billing = freshData.memberId ? billingRef(freshData.memberId) : null;
  const billingData = billing ? ((await billing.get()).data() || {}) : {};
  if (freshData.chargeAwaitingCard && billingData.cardOnFile !== true) return;

  const params = await scheduledChargeParams(kind, candidate.id, freshData);
  try {
    await chargeCustomerCard(stripe, candidate.ref, freshData, params);
    await candidate.ref.set({
      chargePending: false, chargeAwaitingCard: false,
      ...(kind === 'walk' ? { paymentStatus: 'charged' } : {}),
    }, { merge: true });

    // A prior run may have flagged the member for reservation_charge_failed;
    // this success makes that flag stale, so clear it here, the same way
    // retryReservationCharge's own success path does.
    if (billing && billingData.needsReviewReason === 'reservation_charge_failed') {
      await billing.set({ needsReview: false, needsReviewReason: null }, { merge: true }).catch(() => {});
    }
  } catch (e) {
    if (e.noCard) {
      // The member hasn't added a card yet. Not a failed attempt: no retry
      // counted, no backoff, no "charge failed" flag. The charge stays
      // pending and goes through on the first sweep after a card is added.
      // Flag "No card on file" once, now that the charge is actually due —
      // never over another open needsReview reason (single slot), and
      // onBillingNeedsReview emails admin only on the false→true change.
      console.log(`chargeScheduledReservations: ${candidate.ref.path} is due but member ${freshData.memberId || 'unknown'} has no card yet — waiting.`);
      await candidate.ref.set({ chargeAwaitingCard: true }, { merge: true }).catch(writeErr => {
        console.error(`chargeScheduledReservations: failed to mark ${candidate.ref.path} awaiting card:`, writeErr.message);
      });
      if (billing && !billingData.needsReview) {
        await billing.set({ needsReview: true, needsReviewReason: 'no_card_on_file' }, { merge: true }).catch(writeErr => {
          console.error(`chargeScheduledReservations: failed to flag no_card_on_file for ${freshData.memberId}:`, writeErr.message);
        });
      }
      return;
    }
    console.error(
      `chargeScheduledReservations: charge failed for ${candidate.ref.path} `
      + `(memberId=${freshData.memberId || 'unknown'}, amount=${params.amountInDollars}):`,
      e.message
    );
    // Record the attempt BEFORE anything that could itself throw, so a
    // failure can never leave the counter un-advanced and put this doc back
    // on a 15-minute loop. reason is for a human reading the doc; the cap
    // and backoff only ever look at count and lastAttemptAt.
    await candidate.ref.set({
      chargeAwaitingCard: false,
      chargeRetry: {
        count: retryCount + 1,
        lastAttemptAt: FieldValue.serverTimestamp(),
        reason: e.message,
      },
    }, { merge: true }).catch(writeErr => {
      console.error(`chargeScheduledReservations: failed to record chargeRetry for ${candidate.ref.path}:`, writeErr.message);
    });
    if (billing) {
      await billing.set({
        needsReview: true, needsReviewReason: 'reservation_charge_failed',
      }, { merge: true }).catch(writeErr => {
        console.error(`chargeScheduledReservations: failed to write needsReview for ${freshData.memberId}:`, writeErr.message);
      });
    }
  }
}

// retryReservationCharge: admin-only manual retry for a reservation whose
// scheduled charge failed (see NEEDS_REVIEW_LABELS.reservation_charge_failed,
// admin/dashboard.html) — chargeScheduledReservations above gives up after
// MAX_SCHEDULED_CHARGE_ATTEMPTS and just leaves the flag for manual
// resolution, which until now meant charging in Stripe directly. This lets
// admin retry the exact same charge in-app once the underlying problem
// (usually: member had no card on file yet) is actually fixed.
//
// Uses the SAME chargeKey the scheduled sweep uses — chargeCustomerCard's
// own idempotency guard #1 blocks only a prior 'charged' outcome for that
// key, never a prior 'failed' one, so this can never double-charge a
// reservation the sweep already succeeded on, and is safe to click more
// than once if it fails again.
exports.retryReservationCharge = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  // overnightId for pet sitting; submissionId for a one-time walk, whose
  // scheduled charge lives on its submission (runServiceOrOvernightCharge).
  const { overnightId, submissionId } = request.data || {};
  if (!overnightId && !submissionId) throw new HttpsError('invalid-argument', 'overnightId or submissionId is required.');
  const kind = overnightId ? 'overnight' : 'walk';
  const attemptField = kind === 'overnight' ? 'chargeAttempt' : 'lastChargeAttempt';

  const ref = kind === 'overnight'
    ? db.collection('overnights').doc(overnightId)
    : db.collection('submissions').doc(submissionId);
  const snap = await ref.get();
  const data = snap.data();
  if (!data) throw new HttpsError('not-found', 'Reservation not found.');
  if (kind === 'overnight') {
    if (!CHARGEABLE_OVERNIGHT_STATUSES.includes(data.status)) {
      throw new HttpsError('failed-precondition', `This reservation's status (${data.status}) can't be charged.`);
    }
  } else {
    if (!data.chargePending) {
      throw new HttpsError('failed-precondition', "This walk has no scheduled charge to retry.");
    }
    if (!(await scheduledWalkStillBooked({ ...data, id: snap.id }))) {
      throw new HttpsError('failed-precondition', "This walk is no longer on the calendar, so there's nothing to charge.");
    }
  }
  if (data[attemptField]?.status === 'charged') {
    throw new HttpsError('failed-precondition', 'This reservation was already charged.');
  }
  // Settled outside this system (dismissBillingReview, after an admin charged
  // the card directly in Stripe). chargePending is already false so the button
  // shouldn't render at all — this is the defensive half, since charging here
  // would be charging a member who has already paid.
  if (data[attemptField]?.status === 'resolved_externally') {
    throw new HttpsError('failed-precondition', 'This reservation was already settled outside the app — it was marked resolved when its review flag was dismissed. Charging here would double-charge the member.');
  }
  // Only a reservation whose scheduled charge has actually FAILED can be
  // retried — the same failure markers dismissBillingReview keys off
  // (chargeRetry.count from the sweep, which also covers failures that never
  // reached Stripe; the attempt field's status 'failed' for older and
  // manual-retry failures). Without this, a reservation that simply isn't
  // due yet could be charged early from here; it will charge on schedule by
  // itself. One that's only waiting on a card isn't failed either — it
  // charges by itself once the card is added.
  const hasFailed = (data.chargeRetry?.count || 0) > 0 || data[attemptField]?.status === 'failed';
  if (!hasFailed) {
    throw new HttpsError('failed-precondition', "This reservation's charge hasn't failed — it will charge automatically when it's due. Nothing to retry.");
  }
  // Pacing rail — see MANUAL_CHARGE_RETRY_MIN_MINUTES. This function
  // previously had no gap at all: it was safe only by accident, because the
  // constant idempotency key made a rapid re-click replay the cached decline
  // instead of re-presenting the card. Now that a retry is a real attempt,
  // the rail has to be explicit.
  const lastFailedAt = data[attemptField]?.failedAt?.toDate ? data[attemptField].failedAt.toDate() : null;
  if (lastFailedAt && (Date.now() - lastFailedAt.getTime()) / (60 * 1000) < MANUAL_CHARGE_RETRY_MIN_MINUTES) {
    throw new HttpsError('failed-precondition', `This charge failed less than ${MANUAL_CHARGE_RETRY_MIN_MINUTES} minutes ago. Give it a few minutes before retrying — if the card itself is the problem, it needs fixing first, since an immediate retry will just decline again.`);
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  await chargeCustomerCard(stripe, ref, data, await scheduledChargeParams(kind, snap.id, data));
  await ref.set({
    chargePending: false, chargeAwaitingCard: false,
    ...(kind === 'walk' ? { paymentStatus: 'charged' } : {}),
  }, { merge: true });

  // Only clears the review flag on an EXACT reason match — same posture as
  // confirmCardOnFile/getCardOnFile's own needsReview clears — so this
  // never clobbers a different, unrelated needsReview reason that happens
  // to be set on this member at the same time.
  if (data.memberId) {
    const billing = billingRef(data.memberId);
    const billingSnap = await billing.get();
    if (billingSnap.data()?.needsReviewReason === 'reservation_charge_failed') {
      await billing.set({ needsReview: false, needsReviewReason: null }, { merge: true }).catch(() => {});
    }
  }

  return { success: true };
});

// ─────────────────────────────────────────────────────────────────────────
// 3. Start a recurring monthly membership subscription (Essential /
//    Standard / Daily). Triggered after a member's card is confirmed on
//    file. Uses billing_cycle_anchor so the recurring charge lands on the
//    1st of the month regardless of the day the membership actually starts.
//
//    Core logic lives in runCreateMembershipSubscription, a plain function,
//    not inline in the onCall handler below — finalizeSubmissionIfReady (the
//    card-on-file/dates-confirmed trigger) has no request.auth to hand an
//    onCall function, the same reason chargeCustomerCard was already
//    extracted from chargeSavedCard. The onCall export is now a thin
//    wrapper kept for the still-live saveMember() admin flow during the
//    build — removed once admin/dashboard.html is cut over to the new flow.
//
//    stripeCustomerId is resolved from members/{memberId}/private/billing,
//    not from the submission — a submission no longer carries its own copy.
//    submissionId is still used, for sub.startDate/referredByCode only —
//    both unrelated to card capture and unaffected by that move.
// ─────────────────────────────────────────────────────────────────────────
async function runCreateMembershipSubscription(submissionId, memberId) {
  // Resolve the member and their tier BEFORE touching the submission or
  // Stripe. Travel-tier (and any non-billed tier) has no subscription price,
  // and such a member may legitimately have no card on file — so that case
  // has to return before the card check below, not fall into it.
  const memberDoc = await db.collection('members').doc(memberId).get();
  const member = memberDoc.data();
  if (!member) {
    throw new HttpsError('not-found', 'Member record not found.');
  }

  // resolveMemberPriceId throws for anything that isn't 'Member'/'Travel'.
  // Nothing has been written yet at this point (this is still before the
  // try block below), so propagating that throw is safe.
  const priceId = resolveMemberPriceId(member.tier);
  if (!priceId) {
    // Not an error: this is the normal path for Travel-tier members. The
    // caller uses `skipped` to decide whether to generate walks.
    return { success: true, skipped: true, tier: member.tier || null };
  }

  // Idempotency guard — required now that finalizeSubmissionIfReady is
  // retryable (recordFinalizeFailure clears billingFinalized on failure).
  // stripe.subscriptions.create() below has no Stripe-level idempotencyKey
  // of its own, unlike every charge call in this file (chargeCustomerCard,
  // runChargeCurrentMonthWalks) — so without this check, a retry after a
  // LATER step in the same finalize run failed (generateInitialWalks,
  // chargeCurrentMonthWalks, the email) would call it again and create a
  // genuine second Stripe subscription for this member. stripeSubscriptionId
  // only ever lands on billing via the batch.commit() below, which writes
  // it together with everything else in ONE atomic commit — so its
  // presence means that whole commit already succeeded; there is nothing
  // left for a retry to do here.
  const existingBillingSnap = await billingRef(memberId).get();
  const existingSubscriptionId = existingBillingSnap.data()?.stripeSubscriptionId;
  if (existingSubscriptionId) {
    return { success: true, skipped: false, alreadyExists: true, subscriptionId: existingSubscriptionId };
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());

  // Everything below this point either succeeds with a real subscription or
  // throws — no more early "not an error" returns past this line. On any
  // throw, needsReview is set on the billing subdoc before rethrowing, so a
  // member left active with no subscription is never silently unbilled — see
  // dismissBillingReview for how this clears.
  try {
    const subDoc = await db.collection('submissions').doc(submissionId).get();
    const sub = subDoc.data();

    const billingSnap = await billingRef(memberId).get();
    const stripeCustomerId = billingSnap.data()?.stripeCustomerId;
    if (!stripeCustomerId) {
      throw new HttpsError('failed-precondition', 'No saved card found for this member.');
    }

    const paymentMethods = await stripe.paymentMethods.list({ customer: stripeCustomerId, type: 'card' });
    if (!paymentMethods.data.length) {
      throw new HttpsError('failed-precondition', 'Customer has no saved payment method.');
    }

    // Set as the default payment method for invoices on this customer, and tag
    // the customer with the Firestore memberId — stripeWebhook's Stripe-side
    // fallback lookup (see findMemberIdByStripeCustomerId) reads this back when
    // the Firestore-side lookup (billing.stripeCustomerId) can't resolve it.
    await stripe.customers.update(stripeCustomerId, {
      metadata: { memberId },
      invoice_settings: { default_payment_method: paymentMethods.data[0].id },
    });

    // Target billing month: the 1st of next calendar month — used below both
    // for the walk-day quantity (that first period this subscription is
    // actually billed for) and as the date billing_cycle_anchor lands on.
    const now = new Date();
    const nextFirst = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

    // 6:00 PM ET on the 1st, not midnight — gives syncMonthlyWalkQuantities
    // (which runs at 12:05 AM ET that same day) an ~18-hour buffer to push the
    // correct quantity before Stripe actually generates this invoice. Deliberately
    // kept under the UTC day boundary (18:00 ET is 22:00-23:00 UTC depending on
    // DST) so Stripe's dashboard — which displays in UTC — also shows the 1st,
    // not the 2nd, even though the underlying instant is what actually matters.
    const billingCycleAnchor = Math.floor(
      easternTimeToUtc(nextFirst.getUTCFullYear(), nextFirst.getUTCMonth(), 1, 18, 0).getTime() / 1000
    );

    // If the member's requested start date (submission.startDate, a Firestore
    // Timestamp — written as local noon so its UTC calendar-date components
    // never roll over a day boundary) falls inside the anchor month, that
    // first invoice is a partial month — only count walk days from that date
    // through month end. Any other case (no start date given, or it falls
    // outside the anchor month entirely) bills the full month, same as every
    // month after.
    const fromDay = firstBilledMonthFromDay(sub?.startDate, nextFirst.getUTCFullYear(), nextFirst.getUTCMonth());
    const quantity = countWalkDaysInMonth(member.defaultWalkDays, nextFirst.getUTCFullYear(), nextFirst.getUTCMonth(), fromDay);

    if (!quantity) {
      throw new HttpsError('failed-precondition', 'This member has no scheduled walk days next month — set defaultWalkDays before starting billing.');
    }

    const subscription = await stripe.subscriptions.create({
      customer: stripeCustomerId,
      items: [{ price: priceId, quantity }],
      billing_cycle_anchor: billingCycleAnchor,
      proration_behavior: 'none',
    });

    // membershipStartDate is copied onto the member so the scheduled jobs on
    // the 1st can honor a mid-month start. It lived only on the submission
    // before, which those jobs never read — which is exactly why they used to
    // revert the proration set here.
    const startDate = toDateOrNull(sub?.startDate);
    // A gift code in referredByCode isn't a referral: apply it (a no-op if it's
    // already on this account) and leave the billing referral fields alone.
    const subCodeIsGift = sub?.referredByCode ? !!(await findGiftPackageByCode(sub.referredByCode)) : false;
    if (subCodeIsGift) {
      await redeemGiftPackageForMember(sub.referredByCode, memberId).catch((e) => {
        console.error(`runCreateMembershipSubscription: couldn't apply gift code for ${memberId}:`, e.message);
      });
    }
    // Atomic split write. The 4 billing fields go to the protected subdoc; the
    // member doc keeps membershipStartDate (scheduled jobs read it) and gains
    // hasActiveSubscription — a NON-sensitive boolean the crons filter on in
    // place of the now-relocated stripeSubscriptionItemId.
    const batch = db.batch();
    batch.set(db.collection('members').doc(memberId), {
      hasActiveSubscription: true,
      ...(startDate ? { membershipStartDate: Timestamp.fromDate(startDate) } : {}),
    }, { merge: true });
    batch.set(billingRef(memberId), {
      stripeCustomerId,
      stripeSubscriptionId: subscription.id,
      stripeSubscriptionItemId: subscription.items.data[0].id,
      billingStatus: 'active',
      // Referral credit intake: normally already written by
      // completeMeetGreetAndCreateAccount at account-creation time — this is
      // a redundant, idempotent re-write (merge:true, same values), kept as
      // a safety net for the still-live old saveMember() flow during the
      // build, which never calls that function. One code per member,
      // structurally: only written if billingSnap (read above, before this
      // batch was built) shows nothing already there — never overwrites a
      // real value with a second write, even a same-flow retry.
      ...(billingSnap.data()?.referredByCode || subCodeIsGift ? {} : {
        referredByCode: sub?.referredByCode || null,
        referralSubmissionId: submissionId,
      }),
    }, { merge: true });
    await batch.commit();

    // Cancellation: see exports.cancelMembership below, which does all
    // three things this TODO originally called for.

    return { success: true, subscriptionId: subscription.id, quantity };
  } catch (e) {
    // Best-effort — a failure to write this flag must never hide the real
    // error above from the admin who needs to see and act on it.
    await billingRef(memberId).set({
      needsReview: true, needsReviewReason: 'subscription_creation_failed',
    }, { merge: true }).catch(writeErr => {
      console.error(`createMembershipSubscription: failed to write needsReview for ${memberId}:`, writeErr.message);
    });
    throw e;
  }
}

exports.createMembershipSubscription = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId, memberId } = request.data || {};
  if (!submissionId || !memberId) {
    throw new HttpsError('invalid-argument', 'submissionId and memberId are required.');
  }
  return runCreateMembershipSubscription(submissionId, memberId);
});

// ─────────────────────────────────────────────────────────────────────────
// Cancels a Member's recurring subscription. Admin-only by design — cancel-
// membership is deliberately NOT a member-facing self-service action (see
// the FAQ's own "email us and we'll take care of it" answer). This closes
// the TODO(cancel) gap above: previously nothing in the app actually
// cancelled anything — a cancellation request was handled entirely outside
// this system, in the Stripe dashboard, with nothing here ever reflecting
// it, leaving the crons (generateMonthlyWalks, chargeCurrentMonthWalks)
// still trying to bill someone who'd supposedly cancelled.
//
// Does all three things that TODO called for, plus two more that follow
// from them: (a) hasActiveSubscription: false, the durable cron filter —
// see its own comment at the top of this file; (b) null the subscription-
// specific billing fields, NOT the whole subdoc — stripeCustomerId stays,
// since the Stripe customer itself is still real and legitimate (e.g. for
// a future one-time booking) even once the recurring subscription is gone;
// (c) stripe.subscriptions.cancel(...), tolerating an already-gone
// subscription rather than erroring on it (nothing left to clean up there
// either way). Reverts tier to 'Travel' and status to 'active' has its own
// note below — this is what lets a cancelled member re-request membership
// later through the exact same "Become a Member" portal flow
// (confirmMembershipUpgradeRequest above), rather than needing a manual
// fix to un-stick them.
//
// Deliberately does NOT touch any already-generated `walks` docs — per the
// FAQ, walks already scheduled for the current month still happen;
// cancellation only stops FUTURE months from generating.
exports.cancelMembership = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId } = request.data || {};
  if (!memberId) throw new HttpsError('invalid-argument', 'memberId is required.');

  const memberRef = db.collection('members').doc(memberId);
  const memberSnap = await memberRef.get();
  const member = memberSnap.data();
  if (!member) throw new HttpsError('not-found', 'Member not found.');
  if (member.tier !== 'Member' || member.hasActiveSubscription !== true) {
    throw new HttpsError('failed-precondition', 'This member has no active membership subscription to cancel.');
  }

  const billingSnap = await billingRef(memberId).get();
  const subscriptionId = billingSnap.data()?.stripeSubscriptionId;

  if (subscriptionId) {
    const stripe = stripeClient(STRIPE_SECRET_KEY.value());
    try {
      await stripe.subscriptions.cancel(subscriptionId);
    } catch (e) {
      // A subscription Stripe already considers gone (deleted, or the id
      // is stale) has nothing left to cancel — that's success for our
      // purposes, not a failure. Any other Stripe error still blocks: this
      // must not silently mark cancelled while the member is really still
      // being billed.
      if (e.code !== 'resource_missing') {
        throw new HttpsError('internal', `Stripe cancellation failed: ${e.message}`);
      }
    }
  }

  await memberRef.set({
    tier: 'Travel',
    status: 'active',
    hasActiveSubscription: false,
  }, { merge: true });
  await billingRef(memberId).set({
    stripeSubscriptionId: null,
    stripeSubscriptionItemId: null,
    billingStatus: 'cancelled',
  }, { merge: true });

  return { success: true };
});

// ─────────────────────────────────────────────────────────────────────────
// 3a-review. Clears billing.needsReview/needsReviewReason on a member's
// billing subdoc. Generic across every reason that flag gets set for
// (subscription_creation_failed here, plus runFirstPaymentReferralCredit's
// possible_self_referral/single_use_code_already_redeemed and the walk
// extension credit failure) — same acknowledgment posture as the
// tier_change "Mark Applied" and walker_incident "Mark Done" actions in
// admin/dashboard.html: admin has resolved it themselves (in Stripe, in
// Firestore, wherever the actual fix lives — there's no in-app retry for
// any of these yet), and is manually clearing the flag, not the app
// verifying the underlying problem is actually fixed.
// ─────────────────────────────────────────────────────────────────────────
exports.dismissBillingReview = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);

  const { memberId } = request.data || {};
  if (!memberId) {
    throw new HttpsError('invalid-argument', 'memberId is required.');
  }

  // Without this, set({merge:true}) on an unknown memberId would silently
  // create a fresh billing subdoc at a path with no member behind it,
  // rather than failing — same not-found check createMembershipSubscription
  // does just above.
  const memberDoc = await db.collection('members').doc(memberId).get();
  if (!memberDoc.data()) {
    throw new HttpsError('not-found', 'Member record not found.');
  }

  // Read the reason BEFORE clearing it — the reservation cleanup below keys
  // off what was actually being dismissed, and the write immediately after
  // wipes it.
  const billing = billingRef(memberId);
  const priorReason = (await billing.get()).data()?.needsReviewReason || null;

  // dismissedBy/dismissedAt: this flag means "a human manually verified the
  // underlying issue was fixed elsewhere" — worth knowing who and when,
  // same accountability reasoning as meetGreetCompletedAt on membership
  // requests. Last-write-wins across repeat dismissals, same as every other
  // single-attempt field in this file (e.g. lastChargeAttempt) — acceptable
  // since only the most recent dismissal is ever actionable.
  await billing.set({
    needsReview: false, needsReviewReason: null,
    dismissedBy: request.auth.uid, dismissedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  // Reservation cleanup, scoped to the ONE reason whose dismissal actually
  // means "this charge is settled": reservation_charge_failed. Dismissing it
  // is an admin saying they collected the money elsewhere — in practice, by
  // charging the card directly in the Stripe Dashboard, since that is the
  // only thing that works while the idempotency key is still live.
  //
  // Until now that left chargePending: true on the reservation forever.
  // Two consequences, both real: the member could never have their card
  // removed (nothing else ever clears the flag), and the Retry Charge button
  // stayed rendered — so once the key expired, one click would charge a
  // member who had already paid. Clearing it here is what makes dismissal
  // mean the same thing to the data that it means to the admin.
  //
  // Recorded as a distinct chargeAttempt status ('resolved_externally', never
  // 'charged') so this can't be mistaken later for a payment this system
  // actually took — there is no PaymentIntent of ours behind it. chargePending
  // is what the sweep and the button both read, so that is what stops them;
  // the status is for whoever reads the doc afterward.
  //
  // Every pending reservation for this member whose charge has actually
  // FAILED, not just one: the dashboard only ever surfaces the first match,
  // so a member with two failed reservations would otherwise leave the
  // second silently armed. Reservations that haven't failed — typically
  // future ones whose chargeScheduledFor hasn't arrived — are left pending
  // so they still charge on schedule; clearing those would mean they're
  // never charged at all.
  //
  // "Failed" = either failure marker is present. chargeRetry.count is
  // written by chargeScheduledReservations on EVERY failed sweep attempt,
  // including failures that never reach Stripe (no stripeCustomerId — the
  // most common cause), where chargeCustomerCard writes nothing.
  // chargeAttempt.status 'failed' covers failures recorded before chargeRetry
  // existed and failed manual retries via retryReservationCharge. Neither is
  // ever written on a reservation that hasn't been attempted yet.
  if (priorReason === 'reservation_charge_failed') {
    const pendingSnap = await db.collection('overnights')
      .where('memberId', '==', memberId)
      .where('chargePending', '==', true)
      .get();
    for (const resDoc of pendingSnap.docs) {
      const resData = resDoc.data() || {};
      // Never touch one that genuinely charged — a sweep succeeding between
      // the failure and this dismissal is unlikely but not impossible, and
      // overwriting a real 'charged' record would lose the PaymentIntent id.
      if (resData.chargeAttempt?.status === 'charged') continue;
      const hasFailed = (resData.chargeRetry?.count || 0) > 0
        || resData.chargeAttempt?.status === 'failed';
      if (!hasFailed) continue;
      await resDoc.ref.set({
        chargePending: false,
        chargeAttempt: {
          ...(resDoc.data()?.chargeAttempt || {}),
          status: 'resolved_externally',
          resolvedBy: request.auth.uid,
          resolvedAt: FieldValue.serverTimestamp(),
        },
      }, { merge: true }).catch(e => {
        console.error(`dismissBillingReview: failed to clear chargePending on overnights/${resDoc.id}:`, e.message);
      });
    }
    // Same for a one-time walk's scheduled charge, which sits on its
    // submission and records its attempts in lastChargeAttempt.
    const pendingWalkSnap = await db.collection('submissions')
      .where('memberId', '==', memberId)
      .where('chargePending', '==', true)
      .get();
    for (const subDoc of pendingWalkSnap.docs) {
      const subData = subDoc.data() || {};
      if (subData.lastChargeAttempt?.status === 'charged') continue;
      const hasFailed = (subData.chargeRetry?.count || 0) > 0
        || subData.lastChargeAttempt?.status === 'failed';
      if (!hasFailed) continue;
      await subDoc.ref.set({
        chargePending: false,
        lastChargeAttempt: {
          ...(subData.lastChargeAttempt || {}),
          status: 'resolved_externally',
          resolvedBy: request.auth.uid,
          resolvedAt: FieldValue.serverTimestamp(),
        },
      }, { merge: true }).catch(e => {
        console.error(`dismissBillingReview: failed to clear chargePending on submissions/${subDoc.id}:`, e.message);
      });
    }
  }

  return { success: true };
});

// ─────────────────────────────────────────────────────────────────────────
// Turns an already-granted Friends & Family discount on or off for one
// member, without touching travelDiscountPercent — that field is the
// historical record of what claimFriendsFamilyRedemption granted; this is a
// separate switch layered on top, so Alison can pause a member's discount
// (a falling-out, a code given in error, whatever the reason) and restore it
// later without the member re-claiming a code they may not even still have.
// One code per person is the model (see FRIENDS_FAMILY_DEFAULT_MAX_REDEMPTIONS),
// so this is deliberately per-member state, not a lookup against the
// referralCodes doc at charge time.
//
// Every read site (chargeCustomerCard's guard above, and every review/recalc
// site in admin/dashboard.html) requires travelDiscountActive === true
// explicitly — a member who has travelDiscountPercent set but no
// travelDiscountActive field (every Friends & Family member granted before
// this switch shipped) resolves to inactive until an admin turns it on here.
// Requires travelDiscountPercent already on file: this switch has nothing to
// turn on or off for a member who never claimed a code at all.
// ─────────────────────────────────────────────────────────────────────────
exports.setFriendsFamilyDiscountActive = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);

  const { memberId, active } = request.data || {};
  if (!memberId || typeof active !== 'boolean') {
    throw new HttpsError('invalid-argument', 'memberId and a boolean active are required.');
  }

  const billingSnap = await billingRef(memberId).get();
  const billingData = billingSnap.data();
  if (!billingData || !(billingData.travelDiscountPercent > 0)) {
    throw new HttpsError('failed-precondition', 'This member has no Friends & Family discount on file.');
  }

  await billingRef(memberId).set({
    travelDiscountActive: active,
    travelDiscountActiveChangedBy: request.auth.uid,
    travelDiscountActiveChangedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { success: true, active };
});

// ─────────────────────────────────────────────────────────────────────────
// 3b. Generate walk documents for a brand-new member's first (partial)
//    billed month. Called as a separate follow-up step right after
//    createMembershipSubscription succeeds — not folded into that
//    function's body — so a bug here can never affect the billing path
//    it's paired with. Records initialWalksGenerated on the member doc
//    (true/false) so a failure is durable, checkable state rather than
//    just a banner that disappears when the modal closes.
//
//    Extracted to a plain function for the same reason as
//    runCreateMembershipSubscription above — finalizeSubmissionIfReady has
//    no request.auth to hand an onCall function.
// ─────────────────────────────────────────────────────────────────────────
async function runGenerateInitialWalks(submissionId, memberId) {
  try {
    const subDoc = await db.collection('submissions').doc(submissionId).get();
    const sub = subDoc.data() || {};

    const memberDoc = await db.collection('members').doc(memberId).get();
    const member = memberDoc.data();
    if (!member) {
      throw new HttpsError('not-found', 'Member record not found.');
    }

    // Same target-month/fromDay derivation as createMembershipSubscription,
    // so the walks generated here line up exactly with what was billed.
    // sub.startDate is a Firestore Timestamp (new Date(sub.startDate) below
    // is a fallback for any pre-existing docs still stored as a string).
    //
    // "Now" is Eastern time, same as every other date-sensitive function
    // here (chargeCurrentMonthWalks, updateWalkSchedule, submitVacationHold)
    // — a bare `new Date()` + UTC getters used to disagree with those in the
    // ~7pm-midnight ET window on the last day of a month (UTC already reads
    // the next month while ET doesn't), computing the wrong "next month".
    const { year: todayYear, monthIndex: todayMonthIndex } = easternTodayParts();
    const nextMonthIndex = todayMonthIndex === 11 ? 0 : todayMonthIndex + 1;
    const nextYear = todayMonthIndex === 11 ? todayYear + 1 : todayYear;
    const nextFirst = new Date(Date.UTC(nextYear, nextMonthIndex, 1));
    let fromDay = 1;
    if (sub.startDate) {
      const startDateObj = sub.startDate.toDate ? sub.startDate.toDate() : new Date(sub.startDate);
      const startYear = startDateObj.getUTCFullYear();
      const startMonth = startDateObj.getUTCMonth() + 1;
      const startDay = startDateObj.getUTCDate();
      if (startYear === nextFirst.getUTCFullYear() && startMonth - 1 === nextFirst.getUTCMonth()) {
        fromDay = startDay;
      }
    }

    const result = await generateWalksForMember(memberId, member, nextFirst.getUTCFullYear(), nextFirst.getUTCMonth(), fromDay);
    if (result.blocked) {
      throw new HttpsError('failed-precondition', 'This member has no preferred time slot set — set defaultTimeSlot before generating walks.');
    }
    if (result.failed > 0) {
      throw new HttpsError('internal', `${result.failed} of ${result.created + result.failed} walk(s) failed to generate — check function logs.`);
    }

    await db.collection('members').doc(memberId).set({ initialWalksGenerated: true }, { merge: true });
    return { success: true, ...result };
  } catch (e) {
    // Record the failure durably before re-throwing, so admin can see it
    // without depending on this one-time error banner.
    await db.collection('members').doc(memberId).set({ initialWalksGenerated: false }, { merge: true }).catch(() => {});
    throw e;
  }
}

exports.generateInitialWalks = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId, memberId } = request.data || {};
  if (!submissionId || !memberId) {
    throw new HttpsError('invalid-argument', 'submissionId and memberId are required.');
  }
  return runGenerateInitialWalks(submissionId, memberId);
});

// ─────────────────────────────────────────────────────────────────────────
// Member self-service: change preferred walk days / time slot.
//
// defaultWalkDays drives the Stripe billing quantity (countWalkDaysInMonth)
// AND walk generation (datesMatchingWeekdaysInMonth), so it is deliberately
// EXCLUDED from the member-writable allowlist in firestore.rules — a direct
// client write is rejected. This callable is the only path a member has to
// change it, and it validates the day-count against the member's tier so a
// member can't quietly inflate their walk quantity (e.g. an Essential member
// jumping to 5 days) without the billing tier to match. Only defaultWalkDays
// and defaultTimeSlot are ever written here — nothing billing-adjacent.
//
// Returns { success:false, error } for the expected member-facing outcomes
// (not a member, invalid input, tier violation) so the portal can show the
// reason inline. Throws HttpsError only for no-auth and infrastructure faults.
const VALID_WALK_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
// The valid time-slot keys now live in time-slots.js (mirrored the same way
// pricing.js/walker-pricing.js are — see firebase.json's predeploy cp), not
// a local literal here — fetched via dynamic import at the one call site
// below, same pattern as every other pricing.js import in this file (this
// module is CommonJS; a static top-level import of an ES module isn't
// available without converting the whole file).
// Flat day-count rule for every recurring member. The old per-tier ranges
// (Essential 1-2, Standard 3-4, Daily fixed at 5) are retired along with the
// tiers themselves — this also lifts the previous restriction that Daily
// members couldn't change their days at all; every recurring member can now
// pick any 1-7 day count, weekends included.
const RECURRING_MEMBER_DAY_RULE = { min: 1, max: 7, label: 'Choose between 1 and 7 walk days per week' };

exports.updateWalkSchedule = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  // No auth context at all — callable convention is to throw (the client's
  // try/catch surfaces it). Everything else is a returned {success:false}.
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }
  const uid = request.auth.uid;

  const memberDoc = await db.collection('members').doc(uid).get();
  if (!memberDoc.exists) {
    return { success: false, error: 'Not a member.' };
  }
  const member = memberDoc.data() || {};

  const rule = member.tier === 'Member' ? RECURRING_MEMBER_DAY_RULE : null;
  if (!rule) {
    return { success: false, error: `Your account tier (${member.tier || 'none'}) does not support schedule changes here. Please contact us.` };
  }

  const { defaultWalkDays, defaultTimeSlot, resolutions } = request.data || {};

  // Normalize days: lowercase + trim, drop blanks, dedupe. Reject anything
  // that isn't a recognized day name.
  if (!Array.isArray(defaultWalkDays)) {
    return { success: false, error: 'Please select your walk days.' };
  }
  const days = [...new Set(defaultWalkDays.map(d => String(d || '').toLowerCase().trim()).filter(Boolean))];
  const invalidDay = days.find(d => !VALID_WALK_DAYS.includes(d));
  if (invalidDay) {
    return { success: false, error: `"${invalidDay}" is not a valid walk day.` };
  }

  // Time slot must be one of the canonical values the walk generator understands.
  const { WALK_TIME_SLOTS } = await import('./time-slots.js');
  if (!WALK_TIME_SLOTS.includes(defaultTimeSlot)) {
    return { success: false, error: 'Please choose a valid time slot (morning, early afternoon, or late afternoon).' };
  }

  // Day-count must fit the member's tier.
  if (days.length < rule.min || days.length > rule.max) {
    return { success: false, error: `${rule.label}. You selected ${days.length}.` };
  }

  // Store days in canonical weekday order so the record is stable regardless
  // of the order the member checked them.
  const orderedDays = VALID_WALK_DAYS.filter(d => days.includes(d));

  // Reconcile NEXT month's walk docs against the new schedule. Under the
  // rolling two-month window next month always has generated walks by the
  // time a member can see/edit it, so this fires on essentially every
  // schedule change, not just the rare mid-signup edge case it used to be
  // limited to. Current month is never touched — already billed, and
  // "changes take effect next month" covers it.
  const { year, monthIndex } = easternTodayParts();
  const nextMonthIndex = monthIndex === 11 ? 0 : monthIndex + 1;
  const nextYear = monthIndex === 11 ? year + 1 : year;

  // Query by memberId (not constructed IDs) so this also catches any walk
  // added manually via the admin "Add Walk" modal or moved by an approved
  // reschedule (approveReschedule updates date/timeSlot on the walk's
  // ORIGINAL doc in place, so its live `date` can diverge from what its own
  // deterministic ID implies) — same reasoning as submitVacationHold's
  // identical query. Everything below keys off each walk's live `date`
  // field, never its doc ID, for the same reason.
  const memberWalksSnap = await db.collection('walks').where('memberId', '==', uid).get();

  // Snapshot every next-month, non-completed walk BEFORE deleting anything,
  // keyed by ISO date — this is what makes regeneration below able to
  // restore per-walk state (walker assignment, an in-progress extension,
  // a rescheduled time slot) on any date that survives into the new
  // schedule, instead of silently discarding it the way a plain
  // delete-and-regenerate would.
  //
  // Two or more docs can in principle share a date (an ad hoc admin-added
  // walk on a day the recurring schedule also covers, most likely) — a
  // pre-existing possibility this change doesn't introduce. When that
  // happens, the canonical deterministic-ID doc wins if one of them is it
  // (since that's the one regeneration will recreate); otherwise the most
  // recently created doc wins and the collision is logged.
  const snapshotByDate = new Map(); // dateStr -> snapshot
  const oldDateStrs = new Set();
  memberWalksSnap.forEach(snap => {
    const walk = snap.data();
    if (walk.status === 'completed') return; // never touch history
    const walkDate = walk.date?.toDate?.();
    if (!walkDate) return;
    if (walkDate.getUTCFullYear() !== nextYear || walkDate.getUTCMonth() !== nextMonthIndex) return; // this month or beyond next month — not our concern
    const dateStr = isoDateStr(walkDate);
    oldDateStrs.add(dateStr);
    const isCanonicalId = snap.id === `${uid}_${dateStr}`;
    const existing = snapshotByDate.get(dateStr);
    const createdAtMs = walk.createdAt?.toMillis?.() || 0;
    if (existing && !isCanonicalId && (existing.isCanonicalId || existing.createdAtMs >= createdAtMs)) {
      console.warn(`updateWalkSchedule: multiple walks for member ${uid} on ${dateStr} (${existing.docId}, ${snap.id}) — keeping ${existing.docId}.`);
      return;
    }
    if (existing) {
      console.warn(`updateWalkSchedule: multiple walks for member ${uid} on ${dateStr} (${existing.docId}, ${snap.id}) — keeping ${snap.id}.`);
    }
    snapshotByDate.set(dateStr, {
      date: dateStr,
      docId: snap.id,
      isCanonicalId,
      createdAtMs,
      walkerId: walk.walkerId || null,
      extended: !!walk.extended,
      extendedStatus: walk.extendedStatus || null,
      duration: walk.duration || null,
      timeSlot: walk.timeSlot || null,
      // Stamped by confirmWalkExtension (admin/dashboard.html) at the moment
      // this specific walk's extension was actually charged — see the credit
      // idempotency key below for why this, not just the date, is what a
      // credit gets keyed on.
      extensionChargeId: walk.extensionChargeId || null,
    });
  });

  // Canonical dates the PROPOSED schedule would produce. Uses the same
  // fromDay regeneration below will actually use (normally 1, but a member
  // whose billing start date falls IN this exact target month — the narrow
  // window between confirmation and their first billed month starting — is
  // only ever generated from that start day forward). Computed once here so
  // eligibleDates/newDateStrs can never disagree with what regeneration
  // actually produces.
  const fromDay = firstBilledMonthFromDay(member.membershipStartDate, nextYear, nextMonthIndex);
  const newDateNums = datesMatchingWeekdaysInMonth(orderedDays, nextYear, nextMonthIndex, fromDay);
  const newDateStrs = new Set(newDateNums.map(day =>
    `${nextYear}-${String(nextMonthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  ));

  // Extension pricing/description — needed for the preview response, the
  // credit description, and rewriting a scrubbed pending-extension submission.
  const { WALK_EXTENSION_PRICE, calculateWalkExtensionTotal } = await import('./pricing.js');

  // Dates being dropped that carried a CONFIRMED (paid) extension — the
  // only case with real money already spent that a plain delete would
  // otherwise silently erase. A PENDING extension on a dropped date is
  // handled separately below (no money moved, so no member resolution is
  // needed — just cleanup of the submission that references it).
  const orphanedConfirmed = [...oldDateStrs]
    .filter(d => !newDateStrs.has(d))
    .map(d => snapshotByDate.get(d))
    .filter(s => s && s.extendedStatus === 'confirmed');

  // Eligible "move a paid extension here" targets: survives into the new
  // schedule AND isn't already extended itself.
  const eligibleDates = [...newDateStrs].filter(d => {
    const existing = snapshotByDate.get(d);
    return !existing || !existing.extended;
  }).sort();

  let validatedResolutions = [];
  if (orphanedConfirmed.length > 0) {
    if (!Array.isArray(resolutions)) {
      // First pass: report what needs resolving, write nothing.
      return {
        success: false,
        needsResolution: true,
        orphanedExtensions: orphanedConfirmed.map(o => ({ date: o.date, amount: WALK_EXTENSION_PRICE })),
        eligibleDates,
      };
    }

    // Re-derive the orphan set fresh (above) rather than trusting the
    // client's copy of it — reject a stale/mismatched submission (e.g. the
    // schedule changed again, or admin declined an extension, since the
    // member last saw the preview) instead of silently mis-crediting.
    const orphanedDateSet = new Set(orphanedConfirmed.map(o => o.date));
    const resolvedDateSet = new Set(resolutions.map(r => r && r.date));
    const missing = [...orphanedDateSet].filter(d => !resolvedDateSet.has(d));
    const extra = [...resolvedDateSet].filter(d => !orphanedDateSet.has(d));
    if (missing.length || extra.length) {
      return {
        success: false,
        needsResolution: true,
        error: 'Your schedule may have changed since you last reviewed this — please review the affected extensions again.',
        orphanedExtensions: orphanedConfirmed.map(o => ({ date: o.date, amount: WALK_EXTENSION_PRICE })),
        eligibleDates,
      };
    }

    const chosenTargets = new Set();
    for (const r of resolutions) {
      if (r.action === 'move') {
        if (!eligibleDates.includes(r.targetDate)) {
          return { success: false, error: `"${r.targetDate}" isn't an eligible date for moving an extension to.` };
        }
        if (chosenTargets.has(r.targetDate)) {
          return { success: false, error: `More than one extension was moved to ${r.targetDate} — each date can only take one.` };
        }
        chosenTargets.add(r.targetDate);
      } else if (r.action !== 'credit') {
        return { success: false, error: `Unrecognized resolution action "${r.action}".` };
      }
    }
    validatedResolutions = resolutions;
  }

  // Dropped dates with a PENDING (unpaid, unconfirmed) extension — no money
  // involved, so no member resolution is needed. But the walk_extension
  // submission that named this walkId will otherwise reference a deleted
  // doc, which throws if admin later tries to confirm it — scrub the stale
  // ID out of that submission (or mark it stale if that empties it) rather
  // than leaving a landmine. Computed now, applied after the delete below.
  const droppedPendingDates = [...oldDateStrs]
    .filter(d => !newDateStrs.has(d))
    .map(d => snapshotByDate.get(d))
    .filter(s => s && s.extendedStatus === 'pending');

  const batch = db.batch();
  batch.set(
    db.collection('members').doc(uid),
    { defaultWalkDays: orderedDays, defaultTimeSlot },
    { merge: true }
  );

  memberWalksSnap.forEach(snap => {
    const walk = snap.data();
    if (walk.status === 'completed') return; // never touch history
    const walkDate = walk.date?.toDate?.();
    if (!walkDate) return;
    if (walkDate.getUTCFullYear() !== nextYear || walkDate.getUTCMonth() !== nextMonthIndex) return; // this month or beyond next month — not our concern
    batch.delete(snap.ref);
  });

  try {
    await batch.commit();
  } catch (e) {
    console.error('updateWalkSchedule write failed:', e);
    throw new HttpsError('internal', 'Could not save schedule.');
  }

  // Everything past this point is best-effort, sequential follow-through —
  // same pattern as chargeCurrentMonthWalks/createMembershipSubscription's
  // own multi-step flows, not a single mega-transaction (generateWalksForMember's
  // per-date .create() loop and the Stripe credit call below can't
  // meaningfully participate in one Firestore transaction anyway). The
  // schedule change itself already committed above; a failure from here on
  // is logged and, for walk generation, self-healing via the same
  // deterministic-ID/.create() idempotency every other caller relies on.
  const updatedMember = { ...member, defaultWalkDays: orderedDays, defaultTimeSlot };
  try {
    const result = await generateWalksForMember(uid, updatedMember, nextYear, nextMonthIndex, fromDay);
    if (result.failed > 0) {
      console.error(`updateWalkSchedule: ${result.failed} walk(s) failed to regenerate for member ${uid} after schedule change`);
    }
  } catch (e) {
    console.error(`updateWalkSchedule: regeneration failed for member ${uid}:`, e.message);
  }

  // Restore per-walk state onto any date that survived the change.
  const defaultWalkerId = updatedMember.assignedWalkerId || null;
  const survivingDates = [...oldDateStrs].filter(d => newDateStrs.has(d));
  for (const dateStr of survivingDates) {
    const snap = snapshotByDate.get(dateStr);
    if (!snap) continue;
    const update = {};
    if (snap.walkerId && snap.walkerId !== defaultWalkerId) update.walkerId = snap.walkerId;
    if (snap.extended) {
      update.extended = true;
      if (snap.extendedStatus) update.extendedStatus = snap.extendedStatus;
      if (snap.duration) update.duration = snap.duration;
    }
    if (snap.timeSlot && snap.timeSlot !== defaultTimeSlot) update.timeSlot = snap.timeSlot;
    if (!Object.keys(update).length) continue; // regenerated doc's defaults already match
    try {
      await db.collection('walks').doc(`${uid}_${dateStr}`).update(update);
    } catch (e) {
      console.error(`updateWalkSchedule: failed to restore state for ${uid}_${dateStr}:`, e.message);
    }
  }

  // Apply move/credit resolutions for orphaned confirmed extensions.
  const failedMoves = [];
  const creditResults = [];
  for (const r of validatedResolutions) {
    if (r.action === 'move') {
      try {
        await db.collection('walks').doc(`${uid}_${r.targetDate}`).update({
          extended: true,
          extendedStatus: 'confirmed',
          duration: '45-minute walk',
        });
      } catch (e) {
        console.error(`updateWalkSchedule: failed to move extension from ${r.date} to ${r.targetDate} for member ${uid}:`, e.message);
        failedMoves.push(r);
      }
    }
  }

  const creditResolutions = validatedResolutions.filter(r => r.action === 'credit');
  if (creditResolutions.length) {
    const billingSnap = await billingRef(uid).get();
    const stripeCustomerId = billingSnap.data()?.stripeCustomerId;
    const stripe = stripeClient(STRIPE_SECRET_KEY.value());
    for (const r of creditResolutions) {
      // Keyed on the SPECIFIC charge that paid for this extension
      // (extensionChargeId, stamped by confirmWalkExtension), not just the
      // date — a calendar date can cycle through extend -> drop -> re-add ->
      // re-extend -> drop more than once while it's still reachable here,
      // and each cycle is a genuinely distinct paid extension with its own
      // Stripe PaymentIntent. Keying on date alone would make the SECOND
      // cycle's credit collide with (and silently no-op against) the
      // FIRST's already-issued record. Falls back to the walk's own
      // createdAt (also changes every regeneration cycle) only if
      // extensionChargeId is somehow missing — see the comment where it's
      // stamped for when that can happen. Either way, this is a permanent,
      // safe-to-retry idempotency key: a retried call that already claimed
      // this credit record (tx.create() below) skips straight to checking
      // its status rather than issuing a second Stripe credit.
      const snap = snapshotByDate.get(r.date);
      const keyPart = snap?.extensionChargeId || `c${snap?.createdAtMs || 0}`;
      const creditRef = db.collection('walkExtensionCredits').doc(`${uid}_${r.date}_${keyPart}`);
      let claimed = true;
      try {
        await db.runTransaction(async (tx) => {
          const existing = await tx.get(creditRef);
          if (existing.exists) throw new Error('already-claimed');
          tx.create(creditRef, {
            memberId: uid,
            date: r.date,
            amount: WALK_EXTENSION_PRICE,
            chargeId: snap?.extensionChargeId || null,
            reason: 'schedule_change_orphan',
            status: 'pending',
            createdAt: FieldValue.serverTimestamp(),
          });
        });
      } catch (e) {
        claimed = false;
      }
      if (!claimed) {
        const existing = (await creditRef.get()).data() || {};
        if (existing.status === 'issued') {
          creditResults.push({ ...r, status: 'issued' });
          continue;
        }
        // status is 'pending' or 'failed' from an earlier attempt — fall
        // through and retry issuing it below, same record, no re-claim needed.
      }
      if (!stripeCustomerId) {
        await creditRef.set({ status: 'failed', error: 'No stripeCustomerId on file', failedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
        creditResults.push({ ...r, status: 'failed', error: 'no-stripe-customer' });
        continue;
      }
      try {
        const bt = await issueStripeBalanceCredit(
          stripe, stripeCustomerId, Math.round(WALK_EXTENSION_PRICE * 100),
          `Port City Leash Club walk extension credit — schedule change (${r.date})`
        );
        await creditRef.set({ status: 'issued', stripeBalanceTransactionId: bt.id, issuedAt: FieldValue.serverTimestamp() }, { merge: true });
        creditResults.push({ ...r, status: 'issued' });
      } catch (e) {
        console.error(`updateWalkSchedule: extension credit failed for member ${uid} date ${r.date}:`, e.message);
        await creditRef.set({ status: 'failed', error: e.message, failedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
        await billingRef(uid).set({ needsReview: true, needsReviewReason: 'walk_extension_credit_failed' }, { merge: true }).catch(() => {});
        creditResults.push({ ...r, status: 'failed', error: e.message });
      }
    }
  }

  // Scrub stale walkIds out of any still-pending walk_extension submission
  // that named a date we just dropped for free (unpaid, so nothing to
  // credit — see droppedPendingDates above).
  if (droppedPendingDates.length) {
    const staleWalkIds = new Set(droppedPendingDates.map(s => s.docId));
    try {
      const pendingExtSnap = await db.collection('submissions')
        .where('memberId', '==', uid)
        .where('type', '==', 'walk_extension')
        .where('status', '==', 'pending')
        .get();
      for (const doc of pendingExtSnap.docs) {
        const sub = doc.data();
        const walkIds = Array.isArray(sub.walkIds) ? sub.walkIds : [];
        const kept = walkIds.filter(id => !staleWalkIds.has(id));
        if (kept.length === walkIds.length) continue; // nothing stale in this one
        if (kept.length === 0) {
          await doc.ref.update({ status: 'stale', walkIds: kept, count: 0 });
        } else {
          await doc.ref.update({ walkIds: kept, count: kept.length, estimatedTotal: calculateWalkExtensionTotal(kept.length) });
        }
      }
    } catch (e) {
      console.error(`updateWalkSchedule: failed to scrub stale walk_extension submissions for member ${uid}:`, e.message);
    }
  }

  // Admin-visible record of what happened — mirrors pause_membership's
  // informational-record pattern. Only written when there was something to
  // resolve; a plain day/time-slot change writes nothing here, same as today.
  const failedCredits = creditResults.filter(c => c.status === 'failed');
  if (validatedResolutions.length) {
    const needsManualHandling = failedMoves.length > 0 || failedCredits.length > 0;
    try {
      await db.collection('submissions').add({
        type: 'walk_extension_reassignment',
        memberId: uid,
        memberName: member.name || '',
        status: needsManualHandling ? 'pending' : 'applied',
        read: false,
        resolutions: validatedResolutions.map(r => ({ date: r.date, action: r.action, targetDate: r.targetDate || null })),
        failedMoves: failedMoves.map(r => r.date),
        failedCredits: failedCredits.map(c => ({ date: c.date, error: c.error })),
        createdAt: FieldValue.serverTimestamp(),
      });
    } catch (e) {
      console.error(`updateWalkSchedule: failed to write the schedule-change record for member ${uid}:`, e.message);
    }
  }

  return { success: true, message: 'Walk schedule updated', resolutions: validatedResolutions };
});

// Today's calendar date in Eastern time, as UTC-style components.
//
// Deliberately not `new Date().getUTCDate()`: after 8pm ET the UTC date is
// already tomorrow, so a member converted on a July evening would have their
// partial month computed against July 21 when it's still July 20 locally.
// Every other date in this system is a local calendar date, so this one has
// to be too.
function easternTodayParts() {
  const [year, month, day] = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date()).split('-').map(Number);
  return { year, monthIndex: month - 1, day };
}

// ─────────────────────────────────────────────────────────────────────────
// 3b-ii. Charge for the remainder of the CURRENT month at conversion.
//
//    The subscription's first invoice is the 1st of next month, so without
//    this a member converting mid-month gets no walks and no charge for the
//    rest of the month they actually signed up in — and converting ON the 1st
//    means a whole free month. This generates the remaining walks and charges
//    for exactly those walks, once.
//
//    Deliberately a separate call from createMembershipSubscription and
//    generateInitialWalks, same as those two are from each other: this is the
//    only code path in the app that charges a card without an admin clicking
//    a charge button, so it must not be able to take the conversion down
//    with it.
//
//    Extracted to a plain function for the same reason as
//    runCreateMembershipSubscription above — finalizeSubmissionIfReady has
//    no request.auth to hand an onCall function. Already read
//    stripeCustomerId from the billing subdoc, not the submission — no
//    repoint needed here, unlike createMembershipSubscription/
//    chargeCustomerCard.
// ─────────────────────────────────────────────────────────────────────────
async function runChargeCurrentMonthWalks(memberId) {
  const memberRef = db.collection('members').doc(memberId);
  const billing = billingRef(memberId);
  // Dual-read: member doc (tier, schedule, membershipStartDate) + billing
  // subdoc (currentMonthCharge idempotency guard, stripeCustomerId). Both are
  // needed before we can decide whether to charge.
  const [memberDoc, billingDoc] = await Promise.all([memberRef.get(), billing.get()]);
  const member = memberDoc.data();
  if (!member) throw new HttpsError('not-found', 'Member record not found.');
  const billingData = billingDoc.data() || {};

  // resolveMemberPriceId throws for anything that isn't 'Member'/'Travel'.
  // Nothing has been written yet at this point — the idempotency guard, walk
  // generation, and the charge itself all come after — so propagating that
  // throw is safe.
  const priceId = resolveMemberPriceId(member.tier);
  if (!priceId) {
    return { success: true, skipped: true, reason: 'no-subscription-tier', tier: member.tier || null };
  }

  const { year, monthIndex, day: todayDay } = easternTodayParts();
  const periodKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;

  // Idempotency guard #1: never charge the same member twice for the same
  // month, however this call is retried (double-click, retry after a partial
  // failure, an admin re-running it). currentMonthCharge lives in the billing subdoc.
  const currentMonthCharge = billingData.currentMonthCharge;
  if (currentMonthCharge && currentMonthCharge.periodKey === periodKey
      && currentMonthCharge.status === 'charged') {
    return {
      success: true, alreadyCharged: true, periodKey,
      walkCount: currentMonthCharge.walkCount || 0,
      amount: currentMonthCharge.amount || 0,
    };
  }

  // Attempt ordinal for this member+period, mirroring chargeCustomerCard's
  // attemptNo — see the idempotency-key comment further down for why a key
  // that stays constant across retries makes every retry within 24h a no-op.
  // Scoped to periodKey so a new billing month always restarts at 0 rather
  // than inheriting last month's failures.
  const monthAttemptNo = currentMonthCharge?.periodKey === periodKey
    ? (currentMonthCharge.failureCount || 0)
    : 0;

  // Earliest billable day is tomorrow — walks can't be scheduled into the
  // past, and nothing in this system is scheduled same-day (the meet & greet
  // calendar applies the same rule).
  const tomorrow = new Date(Date.UTC(year, monthIndex, todayDay + 1));
  if (tomorrow.getUTCFullYear() !== year || tomorrow.getUTCMonth() !== monthIndex) {
    return { success: true, skipped: true, reason: 'month-already-over', periodKey };
  }
  let fromDay = tomorrow.getUTCDate();

  // A start date later than this month means there's nothing to bill now —
  // the subscription's first invoice already covers it.
  const start = toDateOrNull(member.membershipStartDate);
  if (start) {
    const startsLaterMonth = start.getUTCFullYear() > year
      || (start.getUTCFullYear() === year && start.getUTCMonth() > monthIndex);
    if (startsLaterMonth) {
      return { success: true, skipped: true, reason: 'starts-next-month', periodKey };
    }
    if (start.getUTCFullYear() === year && start.getUTCMonth() === monthIndex) {
      fromDay = Math.max(fromDay, start.getUTCDate());
    }
  }

  const days = datesMatchingWeekdaysInMonth(member.defaultWalkDays, year, monthIndex, fromDay);
  if (!days.length) {
    await billing.set({
      currentMonthCharge: { periodKey, walkCount: 0, amount: 0, status: 'skipped', reason: 'no-walks-remaining' },
    }, { merge: true });
    return { success: true, skipped: true, reason: 'no-walks-remaining', periodKey, fromDay };
  }

  // Generate the walks BEFORE charging: charging for walks that then fail to
  // appear is the one outcome worth avoiding outright. If they can't be
  // generated, nothing is charged.
  const walkResult = await generateWalksForMember(memberId, member, year, monthIndex, fromDay);
  if (walkResult.blocked) {
    throw new HttpsError('failed-precondition', 'This member has no preferred time slot set — set defaultTimeSlot before charging for this month.');
  }
  if (walkResult.failed > 0) {
    throw new HttpsError('internal', `${walkResult.failed} of ${walkResult.created + walkResult.failed} walk(s) failed to generate — nothing was charged.`);
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  if (!billingData.stripeCustomerId) {
    throw new HttpsError('failed-precondition', 'No Stripe customer on this member — start the membership subscription first.');
  }
  const paymentMethods = await stripe.paymentMethods.list({ customer: billingData.stripeCustomerId, type: 'card' });
  if (!paymentMethods.data.length) {
    throw new HttpsError('failed-precondition', 'Customer has no saved payment method.');
  }

  // Per-walk rate comes from the tier's Stripe Price, never a hardcoded
  // number — same source the subscription bills against.
  const price = await stripe.prices.retrieve(priceId);
  const unitAmount = price.unit_amount || 0;
  const amountInCents = unitAmount * days.length;
  if (amountInCents <= 0) {
    throw new HttpsError('failed-precondition', `Price ${priceId} has no unit_amount — cannot charge for this month.`);
  }

  // New-member referral discount is deliberately NEVER applied to this
  // charge — a decision, not an oversight. It's applied instead by
  // runFirstPaymentReferralCredit, on the subscription's first FULL-MONTH
  // invoice, via the invoice.paid webhook. Why: this charge is prorated to
  // whatever walk days remain in the signup month, which can be as low as a
  // single walk — $27 at this tier's per-walk rate. Against that, the
  // existing 50%-of-this-charge cap (see resolveNewMemberReferralDiscount)
  // would bind hard and forfeit most of a $50 credit, with no carry-forward
  // to make up the difference later. A full month is at least $108, so the
  // same cap never binds there and the member always receives the full
  // credit instead. referralDiscount/discountCents stay fixed at
  // null/0 — not deleted outright, since chargeAmountInCents and the
  // currentMonthCharge/return-value guards below all still read them by
  // name; restructuring those wasn't part of this change.
  //
  // CRITICAL OPERATIONAL DEPENDENCY: this only works because
  // runFirstPaymentReferralCredit is reachable at all, which requires
  // invoice.paid to be an enabled event on the Stripe Dashboard's webhook
  // endpoint (Developers → Webhooks). If that event is ever removed,
  // membership referral credits stop being applied ANYWHERE, for ANY
  // member, silently — no error, no needsReview flag, nothing to notice
  // until someone asks why their referral credit never showed up.
  const referralDiscount = null;
  const discountCents = 0;
  const chargeAmountInCents = amountInCents - discountCents;

  const monthName = new Date(Date.UTC(year, monthIndex, 1))
    .toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const description = `Port City Leash Club - ${member.tier} Membership (${monthName} ${days[0]}-${days[days.length - 1]}, ${days.length} walk${days.length === 1 ? '' : 's'})`;

  let paymentIntent;
  try {
    paymentIntent = await stripe.paymentIntents.create({
      amount: chargeAmountInCents,
      currency: price.currency || 'usd',
      customer: billingData.stripeCustomerId,
      payment_method: paymentMethods.data[0].id,
      off_session: true,
      confirm: true,
      description,
      metadata: { memberId, periodKey, walkCount: String(days.length) },
    }, {
      // Idempotency guard #2, at Stripe itself: a retry that gets past the
      // Firestore guard above (e.g. two clicks racing before the first write
      // lands) resolves to the same PaymentIntent rather than a second charge.
      //
      // Scoped to the attempt, for exactly the reason chargeCustomerCard's
      // key is — Stripe caches the first response for a key, including a
      // decline, and replays it for 24h without touching the card, so a
      // constant key turned every retry into a silent no-op. Guard #1 above
      // remains the real double-charge protection (it blocks on a prior
      // 'charged' for this period), and two RACING calls still read the same
      // failureCount, so they still produce the same key and collapse to one
      // PaymentIntent.
      idempotencyKey: `current-month-walks:${memberId}:${periodKey}:${monthAttemptNo}`,
    });
  } catch (e) {
    await billing.set({
      currentMonthCharge: {
        periodKey, walkCount: days.length, amount: chargeAmountInCents / 100,
        status: 'failed', reason: e.message, failedAt: FieldValue.serverTimestamp(),
        // Drives monthAttemptNo on the next retry. Counts only attempts that
        // actually reached Stripe — the precondition throws above never write
        // a currentMonthCharge record at all, so they can't inflate it.
        failureCount: monthAttemptNo + 1,
      },
    }, { merge: true }).catch(() => {});
    // isChargeFailure marked HERE, at the one point in this function where a
    // real Stripe charge attempt actually failed — not by a wrapper further
    // up the call stack that can't tell this apart from the five
    // precondition throws above (no time slot, walk generation failed, no
    // Stripe customer, no payment method, no unit_amount), none of which
    // ever reach Stripe or write a currentMonthCharge record at all. Marking
    // here, at the source, guarantees the two travel together: any caller
    // that sees isChargeFailure can rely on amount/failedAt having just been
    // written above in this same catch, not merely "usually" written by
    // some other path. See finalizeSubmissionIfReady's outer catch for where
    // this becomes finalizeErrorKind:'charge_failed', and
    // retryFinalizeSubmission for why that distinction (real money attempted
    // vs. a precondition that was never going to touch Stripe) has to be
    // exact, not approximate.
    const chargeError = new HttpsError('internal', `Card charge for this month failed: ${e.message}`);
    chargeError.isChargeFailure = true;
    throw chargeError;
  }

  await billing.set({
    currentMonthCharge: {
      periodKey, walkCount: days.length, amount: chargeAmountInCents / 100,
      status: 'charged', paymentIntentId: paymentIntent.id,
      chargedAt: FieldValue.serverTimestamp(),
      ...(discountCents > 0 ? { referralDiscountApplied: discountCents / 100 } : {}),
    },
  }, { merge: true });

  // Mark the walks this charge paid for, so the next 1st's catch-up
  // (billableWalksInMonth) doesn't bill them again. Per walk and non-fatal:
  // the card is already charged, so a failed mark is logged, not thrown.
  await Promise.all(days.map(day => {
    const dateStr = `${periodKey}-${String(day).padStart(2, '0')}`;
    return db.collection('walks').doc(`${memberId}_${dateStr}`).update({ billedPeriod: periodKey })
      .catch(e => console.error(`runChargeCurrentMonthWalks: failed to mark ${memberId}_${dateStr} billed:`, e.message));
  }));

  // Unreachable from this function — referralDiscount is permanently null
  // (see the comment where it's declared above), so this block can never
  // run here. Retained rather than deleted so this function's shape stays
  // parallel with chargeCustomerCard, which still resolves and applies its
  // own new-member discount and still calls finalizeNewMemberReferralDiscount
  // through this exact same guard — a reader comparing the two sees the
  // same structure in both, with only the one declaration above explaining
  // why this copy never fires, rather than this function silently missing a
  // block chargeCustomerCard still has.
  if (referralDiscount) {
    await finalizeNewMemberReferralDiscount(stripe, memberId, billingData.referralSubmissionId || null, referralDiscount, discountCents);
  }

  return {
    success: true, periodKey, walkCount: days.length,
    amount: chargeAmountInCents / 100, fromDay, dates: days,
    paymentIntentId: paymentIntent.id,
    ...(discountCents > 0 ? { referralDiscountApplied: discountCents / 100 } : {}),
  };
}

exports.chargeCurrentMonthWalks = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId } = request.data || {};
  if (!memberId) throw new HttpsError('invalid-argument', 'memberId is required.');
  return runChargeCurrentMonthWalks(memberId);
});

// previewChargeCurrentMonthWalks: read-only counterpart to
// chargeCurrentMonthWalks, for the admin dashboard's "Charge Current Month
// Walks" button (member detail modal) — lets an admin see the walk count,
// date range, and dollar amount BEFORE committing to a real charge, and
// says plainly if this member has already been charged for the current
// period so a second click doesn't double-charge someone.
//
// Deliberately NOT a refactor of runChargeCurrentMonthWalks into a shared
// helper — that function moves real money and writes real walk docs, and
// bending its guard order to also serve a preview isn't worth the risk to
// the thing that already works. Instead this mirrors the SAME guard order
// (idempotency check, month-already-over, starts-next-month,
// no-walks-remaining, no-time-slot, no-stripe-customer, no-payment-method)
// using the same pure helpers (datesMatchingWeekdaysInMonth,
// resolveMemberPriceId, easternTodayParts, toDateOrNull), but never calls
// generateWalksForMember or paymentIntents.create — nothing here writes
// anything. If runChargeCurrentMonthWalks's guard order or reasons ever
// change, update this to match, or the preview will start lying.
exports.previewChargeCurrentMonthWalks = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId } = request.data || {};
  if (!memberId) throw new HttpsError('invalid-argument', 'memberId is required.');

  const memberRef = db.collection('members').doc(memberId);
  const billing = billingRef(memberId);
  const [memberDoc, billingDoc] = await Promise.all([memberRef.get(), billing.get()]);
  const member = memberDoc.data();
  if (!member) throw new HttpsError('not-found', 'Member record not found.');
  const billingData = billingDoc.data() || {};

  const priceId = resolveMemberPriceId(member.tier);
  if (!priceId) {
    return { ready: false, reason: 'no-subscription-tier', tier: member.tier || null };
  }

  const { year, monthIndex, day: todayDay } = easternTodayParts();
  const periodKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;

  const currentMonthCharge = billingData.currentMonthCharge;
  if (currentMonthCharge && currentMonthCharge.periodKey === periodKey
      && currentMonthCharge.status === 'charged') {
    return {
      ready: false, reason: 'already-charged', periodKey,
      walkCount: currentMonthCharge.walkCount || 0,
      amount: currentMonthCharge.amount || 0,
      chargedAt: currentMonthCharge.chargedAt?.toDate?.().toISOString() || null,
      paymentIntentId: currentMonthCharge.paymentIntentId || null,
    };
  }

  const tomorrow = new Date(Date.UTC(year, monthIndex, todayDay + 1));
  if (tomorrow.getUTCFullYear() !== year || tomorrow.getUTCMonth() !== monthIndex) {
    return { ready: false, reason: 'month-already-over', periodKey };
  }
  let fromDay = tomorrow.getUTCDate();

  const start = toDateOrNull(member.membershipStartDate);
  if (start) {
    const startsLaterMonth = start.getUTCFullYear() > year
      || (start.getUTCFullYear() === year && start.getUTCMonth() > monthIndex);
    if (startsLaterMonth) {
      return { ready: false, reason: 'starts-next-month', periodKey };
    }
    if (start.getUTCFullYear() === year && start.getUTCMonth() === monthIndex) {
      fromDay = Math.max(fromDay, start.getUTCDate());
    }
  }

  const days = datesMatchingWeekdaysInMonth(member.defaultWalkDays, year, monthIndex, fromDay);
  if (!days.length) {
    return { ready: false, reason: 'no-walks-remaining', periodKey, fromDay };
  }

  if (!member.defaultTimeSlot) {
    return { ready: false, reason: 'no-time-slot', periodKey, walkCount: days.length };
  }

  if (!billingData.stripeCustomerId) {
    return { ready: false, reason: 'no-stripe-customer', periodKey, walkCount: days.length };
  }

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const paymentMethods = await stripe.paymentMethods.list({ customer: billingData.stripeCustomerId, type: 'card' });
  if (!paymentMethods.data.length) {
    return { ready: false, reason: 'no-payment-method', periodKey, walkCount: days.length };
  }

  // Read-only price lookup — same call runChargeCurrentMonthWalks makes
  // before charging, safe to repeat here since it never mutates anything.
  const price = await stripe.prices.retrieve(priceId);
  const unitAmount = price.unit_amount || 0;
  const monthName = new Date(Date.UTC(year, monthIndex, 1))
    .toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });

  return {
    ready: true, periodKey, walkCount: days.length,
    startDay: days[0], endDay: days[days.length - 1], monthName,
    amount: (unitAmount * days.length) / 100, currency: price.currency || 'usd',
  };
});

// ─────────────────────────────────────────────────────────────────────────
// 3c. Count every active member's walks on the calendar for the month that's
//    just starting and push that to their Stripe subscription item. Runs at
//    12:05 AM ET on the 1st — ~18 hours before Stripe actually generates
//    that month's invoice, at the 6:00 PM ET billing_cycle_anchor set in
//    createMembershipSubscription.
//
//    Bills the calendar, not defaultWalkDays: the 25th reminder email asks
//    members to review next month's walks, and any move or removal made
//    before the 1st has to show up in the charge.
// ─────────────────────────────────────────────────────────────────────────

// Walks billed through the monthly subscription for one member and month.
// billedPeriod is the paid/unpaid mark: set on every walk once it's billed
// (here, or runChargeCurrentMonthWalks for a first partial month), so a walk
// is charged exactly once whichever way it's moved between months:
//   - moved to a later month after being billed: marked, so skipped there.
//   - moved into a month that's already been billed: unmarked, so caught up
//     here on the next 1st (hence "on or before" this month, not just in it).
// Excluded: cancelled, and one-off walks (submissionId — extra walks and
// one-time service walks are charged on their own). Admin "Add Walk" walks
// count. A walk already marked with THIS period still counts, so a re-run
// on the same 1st bills the same set.
async function billableWalksInMonth(memberId, year, monthIndex) {
  const periodKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
  const monthEnd = new Date(Date.UTC(year, monthIndex + 1, 1));
  const snap = await db.collection('walks').where('memberId', '==', memberId).get();
  return snap.docs.filter(d => {
    const w = d.data();
    const date = w.date?.toDate?.();
    if (!date || date >= monthEnd) return false;
    if (w.status === 'cancelled' || w.submissionId) return false;
    return !w.billedPeriod || w.billedPeriod === periodKey;
  });
}

exports.syncMonthlyWalkQuantities = onSchedule({
  schedule: '5 0 1 * *',
  timeZone: 'America/New_York',
  secrets: [STRIPE_SECRET_KEY],
}, async () => {
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());

  // "Now" already IS the 1st of the billed month at this point — unlike
  // the old few-days-early schedule, there's no "next month" to look ahead
  // to anymore.
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const periodKey = `${year}-${String(month + 1).padStart(2, '0')}`;

  const membersSnap = await db.collection('members').where('status', '==', 'active').get();

  for (const memberDoc of membersSnap.docs) {
    const member = memberDoc.data();
    if (!member.hasActiveSubscription) continue; // Travel-tier / one-time clients

    // The Stripe subscription-item id now lives in the billing subdoc.
    const billingData = (await billingRef(memberDoc.id).get()).data() || {};
    if (!billingData.stripeSubscriptionItemId) continue; // flag set but subdoc absent — skip, don't throw

    // Walk docs already start at a mid-month member's start date
    // (generateMonthlyWalks uses the same firstBilledMonthFromDay), so the
    // calendar count needs no separate proration.
    let walks;
    try {
      walks = await billableWalksInMonth(memberDoc.id, year, month);
    } catch (e) {
      console.error(`Failed to count walks for member ${memberDoc.id}:`, e.message);
      continue;
    }
    try {
      await stripe.subscriptionItems.update(billingData.stripeSubscriptionItemId, {
        quantity: walks.length,
        proration_behavior: 'none',
      });
    } catch (e) {
      console.error(`Failed to sync walk quantity for member ${memberDoc.id}:`, e.message);
      continue;
    }
    // Mark what was billed (see billableWalksInMonth).
    try {
      const batch = db.batch();
      walks.forEach(d => batch.update(d.ref, { billedPeriod: periodKey }));
      await batch.commit();
    } catch (e) {
      console.error(`Failed to stamp billedPeriod for member ${memberDoc.id}:`, e.message);
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 3d. Generate walk documents for every active member with a subscription,
//    one month ahead of the month that just started — this is what keeps
//    the rolling two-month window (current + next always generated) intact
//    going forward. Same schedule as syncMonthlyWalkQuantities, but a
//    separate function — a bug in walk generation can't take down the
//    Stripe quantity sync, or vice versa. syncMonthlyWalkQuantities and
//    resumePausedMemberships deliberately stay bound to the month that just
//    started (billing/reactivation, not schedule-visibility, concerns) —
//    only this function's target shifts.
// ─────────────────────────────────────────────────────────────────────────
exports.generateMonthlyWalks = onSchedule({
  schedule: '5 0 1 * *',
  timeZone: 'America/New_York',
}, async () => {
  // "Now" is the month that just started (this cron fires 5 minutes after
  // midnight ET on the 1st) — the target for generation is one month past
  // that, so next month is always generated a full month ahead of when it
  // starts, same as this month was.
  const now = new Date();
  const thisRunMonth = now.getUTCMonth();
  const thisRunYear = now.getUTCFullYear();
  const month = thisRunMonth === 11 ? 0 : thisRunMonth + 1;
  const year = thisRunMonth === 11 ? thisRunYear + 1 : thisRunYear;

  const membersSnap = await db.collection('members').where('status', '==', 'active').get();

  for (const memberDoc of membersSnap.docs) {
    const member = memberDoc.data();
    if (!member.hasActiveSubscription) continue; // Travel-tier / one-time clients

    // Same fromDay as syncMonthlyWalkQuantities computes for this member, so
    // the walks generated match the quantity billed. Passing 1 unconditionally
    // used to create a walk before a mid-month member's start date.
    const fromDay = firstBilledMonthFromDay(member.membershipStartDate, year, month);
    const result = await generateWalksForMember(memberDoc.id, member, year, month, fromDay);
    if (result.blocked) {
      console.error(`generateMonthlyWalks: member ${memberDoc.id} has no defaultTimeSlot — skipped`);
    } else if (result.failed > 0) {
      console.error(`generateMonthlyWalks: member ${memberDoc.id} had ${result.failed} failed walk(s)`);
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Monthly schedule reminder: 9am ET on the 25th. Emails every subscribed
// Member-tier member the walks they have scheduled NEXT month (already
// created a month ahead by generateMonthlyWalks above), so they can move a
// walk or change their days before the 1st, when syncMonthlyWalkQuantities
// and the subscription invoice bill that month.
//
// Driven by the actual walk docs, not defaultWalkDays: a vacation hold
// deletes the walks in its window (submitVacationHold), so a member on hold
// for the whole month has none and is skipped, and one whose hold ends
// mid-month is sent just the walks they really have. Paused members are
// deliberately NOT filtered on status for the same reason.
//
// idempotencyKey is per member per month, so a retried or double-fired run
// never sends anyone a second reminder for the same month.
exports.sendMonthlyScheduleReminders = onSchedule({
  schedule: '0 9 25 * *',
  timeZone: 'America/New_York',
  secrets: [RESEND_API_KEY],
}, async () => {
  const { year, monthIndex } = easternTodayParts();
  const nextMonthIndex = monthIndex === 11 ? 0 : monthIndex + 1;
  const nextYear = monthIndex === 11 ? year + 1 : year;
  const periodKey = `${nextYear}-${String(nextMonthIndex + 1).padStart(2, '0')}`;
  const monthLabel = new Date(Date.UTC(nextYear, nextMonthIndex, 15)).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });

  // Walks are stamped at noon UTC on their calendar date, so a UTC month
  // window catches exactly that month's walks. One single-field range
  // query for everyone, grouped in JS, rather than a query per member.
  const walksSnap = await db.collection('walks')
    .where('date', '>=', Timestamp.fromDate(new Date(Date.UTC(nextYear, nextMonthIndex, 1))))
    .where('date', '<', Timestamp.fromDate(new Date(Date.UTC(nextYear, nextMonthIndex + 1, 1))))
    .get();
  const walksByMember = {};
  walksSnap.docs.forEach((d) => {
    const w = d.data();
    if (w.status !== 'scheduled' || !w.memberId || !w.date?.toDate) return;
    (walksByMember[w.memberId] ||= []).push({ dateStr: isoDateStr(w.date.toDate()), slot: w.timeSlot || null });
  });

  const membersSnap = await db.collection('members').where('hasActiveSubscription', '==', true).get();
  let sent = 0, skipped = 0, failed = 0;
  for (const memberDoc of membersSnap.docs) {
    const member = memberDoc.data();
    const walks = (walksByMember[memberDoc.id] || []).sort((a, b) => a.dateStr.localeCompare(b.dateStr));
    if (member.tier !== 'Member' || !member.email || !walks.length) { skipped++; continue; }

    const result = await sendEmail({
      to: member.email,
      template: 'monthly-schedule-reminder',
      data: {
        firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
        // Every dog on dogs[]; falls back to the legacy single dogName field
        // (same fallback as admin/dashboard.html's getMemberDogs).
        dogNames: (Array.isArray(member.dogs) && member.dogs.length
          ? member.dogs.map((d) => d && d.name)
          : [member.dogName]).filter(Boolean),
        monthLabel,
        billingDateLabel: `${monthLabel} 1`,
        walks,
        // Opens the dashboard calendar on the month this email is about;
        // rescheduling is done from there (click the walk -> Reschedule).
        calendarUrl: `${BUSINESS_PORTAL_ORIGIN}/portal-dashboard?month=${periodKey}#calendar`,
        scheduleUrl: `${BUSINESS_PORTAL_ORIGIN}/portal-account`,
      },
      idempotencyKey: `monthly-schedule-reminder:${memberDoc.id}:${periodKey}`,
    });
    if (result.ok) sent++;
    else { failed++; console.error(`sendMonthlyScheduleReminders: ${memberDoc.id} failed: ${result.error}`); }
  }
  console.log(`sendMonthlyScheduleReminders ${periodKey}: sent ${sent}, skipped ${skipped}, failed ${failed}`);
});

// ─────────────────────────────────────────────────────────────────────────
// 3c-ii. Pet-sitting wrap-up email — 10am ET daily, a thank-you for every
//    overnight stay / drop-in reservation that ENDED 2-4 days ago and is
//    status 'completed' (functions/templates/stay-wrap-up.js). Normally
//    that's the second morning after the stay ends (ends Saturday -> Monday
//    10am), giving the family a day to settle back in first.
//
//    The window reaches back to 4 days, not just 2, so a stay whose
//    last visit gets marked complete late still gets its email on the next
//    run; the idempotencyKey (one per reservation) is what keeps the later
//    runs from sending it again. Nothing is written back to the overnights
//    doc, so none of the onDocumentUpdated triggers on it are touched.
//
//    endDate is a noon-UTC calendar-date stamp, so a UTC-day range over it
//    selects exactly those calendar dates, same as the walks query above.
// ─────────────────────────────────────────────────────────────────────────
// Families who should never get the wrap-up email, as [owner first name,
// dog name] pairs (lowercase). Both have to match, so another Emily or
// another Bo still gets theirs.
const STAY_WRAP_UP_EXCLUDED = [
  ['emily', 'bo'],
];

exports.sendStayWrapUpEmails = onSchedule({
  schedule: '0 10 * * *',
  timeZone: 'America/New_York',
  secrets: [RESEND_API_KEY],
}, async () => {
  const { year, monthIndex, day } = easternTodayParts();
  const snap = await db.collection('overnights')
    .where('endDate', '>=', Timestamp.fromDate(new Date(Date.UTC(year, monthIndex, day - 4))))
    .where('endDate', '<', Timestamp.fromDate(new Date(Date.UTC(year, monthIndex, day - 1))))
    .get();

  let sent = 0, skipped = 0, failed = 0;
  for (const doc of snap.docs) {
    const o = doc.data();
    if (o.status !== 'completed' || !o.memberId || !o.endDate?.toDate) { skipped++; continue; }
    const memberSnap = await db.collection('members').doc(o.memberId).get();
    const member = memberSnap.exists ? memberSnap.data() : null;
    if (!member?.email) { skipped++; continue; }

    const ownerFirst = (member.name || '').trim().split(/\s+/)[0].toLowerCase();
    const dogNames = (Array.isArray(member.dogs) ? member.dogs.map((d) => d && d.name) : [])
      .concat(member.dogName || [])
      .filter(Boolean)
      .map((n) => n.trim().toLowerCase());
    if (STAY_WRAP_UP_EXCLUDED.some(([owner, dog]) => owner === ownerFirst && dogNames.includes(dog))) {
      skipped++; continue;
    }

    // Everyone who worked the stay, default walker first — a tip is split
    // across all of them (proportional tip split), so all are named.
    const walkerNames = [...new Set(
      [o.walkerName, ...(Array.isArray(o.visits) ? o.visits.map((v) => v && v.walkerName) : [])]
        .map((n) => (n || '').trim().split(/\s+/)[0])
        .filter(Boolean)
    )];

    const result = await sendEmail({
      to: member.email,
      template: 'stay-wrap-up',
      data: {
        firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
        petNames: (Array.isArray(member.dogs) && member.dogs.length
          ? member.dogs.map((d) => d && d.name)
          : [member.dogName]).filter(Boolean),
        hasFeedback: !!o.feedback,
        hasTip: !!o.tip,
        walkerNames,
        portalUrl: `${BUSINESS_PORTAL_ORIGIN}/portal-walk-history?overnight=${doc.id}`,
      },
      idempotencyKey: `stay-wrap-up:${doc.id}`,
    });
    if (result.ok) sent++;
    else { failed++; console.error(`sendStayWrapUpEmails: overnights/${doc.id} failed: ${result.error}`); }
  }
  console.log(`sendStayWrapUpEmails: sent ${sent}, skipped ${skipped}, failed ${failed}`);
});

// ─────────────────────────────────────────────────────────────────────────
// 3c-ii-b. Meet & greet reminder: 24 hours before each meet and greet
//    (functions/templates/meet-greet-reminder.js). Runs every 30 minutes
//    because meet & greet slots are on the hour or half hour, so each
//    reminder lands at the same clock time as the meet and greet, the day
//    before.
//
//    A run sends for every meet and greet starting in the next 24 hours that
//    hasn't been reminded yet (idempotencyKey per submission + date + time;
//    sendEmail skips one already sent). So one booked less than 24 hours out
//    is caught by the next run instead of being missed, with one exception,
//    by decision (2026-11-13): a client who booked it themselves less than
//    24 hours ahead is skipped, since their request-received email from a
//    few hours earlier already has the time and address. Meet & greets
//    added, linked, or rescheduled from the admin side send no email to the
//    client at all, so those still get the reminder right away, worded
//    "today" when it's later the same day.
//
//    submissions/{id}.meetGreetDateTime is "YYYY-MM-DD h:mmam", so a string
//    range over today and tomorrow finds the candidates with no index. That
//    covers membership requests, public service requests, and admin-added
//    'meet_greet' placeholders. Admin cancel clears meetGreetDateTime and a
//    linked placeholder hands it to the real request, so neither is
//    double-sent; declined/canceled are skipped, matching the admin To Do
//    card. A reschedule changes the key, so the new time gets its own reminder.
// ─────────────────────────────────────────────────────────────────────────
const MEET_GREET_REMINDER_LEAD_MS = 24 * 60 * 60 * 1000;

// "2026-11-14" + "5:30pm" -> the UTC instant of 5:30pm Eastern that day, or
// null if the slot isn't a clock time.
function meetGreetStartsAt(dateStr, slot) {
  const m = String(slot || '').match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (!m) return null;
  const [year, month, day] = dateStr.split('-').map(Number);
  const hour = (Number(m[1]) % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
  return easternTimeToUtc(year, month - 1, day, hour, Number(m[2]));
}

exports.sendMeetGreetReminders = onSchedule({
  schedule: '*/30 * * * *',
  timeZone: 'America/New_York',
  secrets: [RESEND_API_KEY],
}, async () => {
  const now = Date.now();
  const { year, monthIndex, day } = easternTodayParts();
  const todayStr = isoDateStr(new Date(Date.UTC(year, monthIndex, day)));
  const dayAfterStr = isoDateStr(new Date(Date.UTC(year, monthIndex, day + 2)));
  const snap = await db.collection('submissions')
    .where('meetGreetDateTime', '>=', `${todayStr} `)
    .where('meetGreetDateTime', '<', `${dayAfterStr} `)
    .get();

  let sent = 0, lateSelfBooked = 0;
  for (const doc of snap.docs) {
    const sub = doc.data();
    const meetGreet = parseMeetGreetDateTime(sub.meetGreetDateTime);
    const startsAt = meetGreet && meetGreetStartsAt(meetGreet.dateStr, meetGreet.slot);
    if (!startsAt) continue;
    const startMs = startsAt.getTime();
    if (startMs <= now || startMs - now > MEET_GREET_REMINDER_LEAD_MS) continue;
    if (['declined', 'cancelled', 'canceled'].includes(sub.status) || sub.meetGreetCompletedAt || !sub.email) continue;

    const selfBooked = !sub.adminCreated && !sub.meetGreetScheduledByAdminAt && !sub.meetGreetRescheduledAt;
    const bookedMs = sub.createdAt?.toMillis?.();
    if (selfBooked && bookedMs && startMs - bookedMs < MEET_GREET_REMINDER_LEAD_MS) { lateSelfBooked++; continue; }

    const result = await sendEmail({
      to: sub.email,
      template: 'meet-greet-reminder',
      data: {
        firstName: (sub.ownerName || sub.name || '').trim().split(/\s+/)[0] || 'there',
        petNames: Array.isArray(sub.dogs) ? sub.dogs.map((d) => d && d.name).filter(Boolean) : [],
        meetGreetDateStr: meetGreet.dateStr,
        meetGreetSlot: meetGreet.slot,
        isToday: meetGreet.dateStr === todayStr,
        address: sub.address || null,
      },
      idempotencyKey: `meet-greet-reminder:${doc.id}:${meetGreet.dateStr}:${meetGreet.slot}`,
    });
    if (result.ok) sent++;
    else console.error(`sendMeetGreetReminders: submissions/${doc.id} failed: ${result.error}`);
  }
  if (sent || lateSelfBooked) console.log(`sendMeetGreetReminders: sent or already sent ${sent}, skipped late self-booked ${lateSelfBooked}`);
});

// ─────────────────────────────────────────────────────────────────────────
// 3c-ii-c. Meet & greet calendar feed: a private link Alison's Apple Calendar
//    subscribes to. Calendar re-fetches it on its own schedule, so new meet &
//    greets appear, rescheduled ones move, and canceled or declined ones drop
//    off without anything here having to push to Apple.
//
//    Calendar apps can't sign in, so the long random token in the link is the
//    only thing protecting client names, addresses, and phone numbers. It
//    lives in system/meetGreetCalendar, which has no client-readable rule;
//    only an admin can fetch the link (getMeetGreetCalendarLink), and
//    reset: true replaces the token so an old link stops working.
// ─────────────────────────────────────────────────────────────────────────
const meetGreetCalendarRef = () => db.collection('system').doc('meetGreetCalendar');

exports.getMeetGreetCalendarLink = onCall(async (request) => {
  await assertIsAdmin(request.auth);
  const reset = request.data?.reset === true;
  // In a transaction so two tabs opening this at once can't each make a
  // token, leaving one of them showing a dead link.
  const token = await db.runTransaction(async (tx) => {
    const existing = (await tx.get(meetGreetCalendarRef())).data()?.token;
    if (existing && !reset) return existing;
    const created = crypto.randomBytes(32).toString('hex');
    tx.set(meetGreetCalendarRef(), { token: created, createdAt: FieldValue.serverTimestamp() });
    return created;
  });
  const project = process.env.GCLOUD_PROJECT;
  return { url: `https://us-central1-${project}.cloudfunctions.net/meetGreetCalendar?t=${token}` };
});

exports.meetGreetCalendar = onRequest(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).send('');
  const given = typeof req.query.t === 'string' ? req.query.t : '';
  if (!/^[a-f0-9]{64}$/.test(given)) return res.status(404).send('Not found');
  const token = (await meetGreetCalendarRef().get()).data()?.token;
  if (!token || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return res.status(404).send('Not found');

  // Every dated meet & greet, past ones included, so they stay on the calendar
  // as history. A canceled or linked-away one has meetGreetDateTime '' and
  // isn't matched.
  const snap = await db.collection('submissions').where('meetGreetDateTime', '>=', '2').get();
  const { SERVICE_PRICES, resolveServiceKey } = await import('./pricing.js');
  const events = [];
  for (const doc of snap.docs) {
    const sub = doc.data();
    // Same closed statuses the reminder skips, except one that already
    // happened stays put if the request is declined afterward.
    if (['declined', 'cancelled', 'canceled'].includes(sub.status) && !sub.meetGreetCompletedAt) continue;
    const meetGreet = parseMeetGreetDateTime(sub.meetGreetDateTime);
    const startsAt = meetGreet && meetGreetStartsAt(meetGreet.dateStr, meetGreet.slot);
    if (!startsAt || Number.isNaN(startsAt.getTime())) {
      console.error(`meetGreetCalendar: submissions/${doc.id} has an unreadable meetGreetDateTime, left off the calendar`);
      continue;
    }
    const petNames = (Array.isArray(sub.dogs) ? sub.dogs.map((d) => d && d.name) : [sub.dogName]).filter(Boolean);
    events.push({
      id: doc.id,
      startsAt,
      updatedAt: doc.updateTime.toDate(),
      name: sub.ownerName || sub.name || 'Unknown',
      petNames,
      kind: sub.type === 'membership_request' ? 'Membership'
        : sub.type === 'meet_greet' ? null
        : SERVICE_PRICES[resolveServiceKey(sub.service)]?.name || sub.service || null,
      phone: sub.phone || null,
      email: sub.email || null,
      address: sub.address || null,
    });
  }
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Cache-Control', 'private, no-store');
  return res.status(200).send(buildMeetGreetIcs(events));
});

// ─────────────────────────────────────────────────────────────────────────
// 3c-ii-d. Admin phone notifications: web push to the admin app saved on
//    Alison's Home Screen (admin/sw.js shows them; the Phone Notifications
//    window in admin/dashboard.html turns them on). What's sent:
//      - meet & greets: 1 day and 1 hour before, and booked/moved/canceled
//      - new client requests, walker incident reports, and payment problems (onMeetGreetChanged and
//        onBillingNeedsReview below)
//      - a walk or visit not marked done 30 minutes after its window, and at
//        6pm, anything tomorrow with no walker (sendSchedulePushAlerts)
//    Wording and timing: lib/admin-push.js.
//
//    adminPushSubscriptions/{hash of endpoint}: one per device.
//    adminPushSent/{hash of key}: what's already gone out, so a repeat run or
//    a re-delivered trigger can't send it twice.
//    system/adminPush: the key pair that signs our messages, made on first
//    use. Replacing it silently disconnects every device.
//    None of these has a Firestore rule, so clients can't reach them.
// ─────────────────────────────────────────────────────────────────────────
const adminPushSubs = () => db.collection('adminPushSubscriptions');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

async function adminPushKeys() {
  const ref = db.collection('system').doc('adminPush');
  const existing = (await ref.get()).data();
  if (existing?.privateKey) return existing;
  return db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data();
    if (current?.privateKey) return current;
    const keys = require('web-push').generateVAPIDKeys();
    tx.set(ref, { ...keys, createdAt: FieldValue.serverTimestamp() });
    return keys;
  });
}

// Sends to each device, removing any the push service says is gone. Returns
// how many it reached and how many failed in a way worth retrying.
async function pushToDevices(docs, message, ttlSeconds) {
  if (!docs.length) return { sent: 0, failed: 0 };
  const webpush = require('web-push');
  const { publicKey, privateKey } = await adminPushKeys();
  let sent = 0, failed = 0;
  await Promise.all(docs.map(async (d) => {
    const { endpoint, keys } = d.data();
    try {
      await webpush.sendNotification({ endpoint, keys }, JSON.stringify(message), {
        TTL: ttlSeconds,
        urgency: 'high',
        timeout: 10000,
        vapidDetails: { subject: 'https://www.portcityleashclub.com', publicKey, privateKey },
      });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        await d.ref.delete();
        console.log(`pushToDevices: removed a device that's no longer registered (${d.id.slice(0, 8)})`);
      } else {
        failed++;
        console.error(`pushToDevices: ${d.id.slice(0, 8)} failed: ${e.statusCode || ''} ${e.body || e.message}`);
      }
    }
  }));
  return { sent, failed };
}

// Sends one notification to every admin device, once per key.
async function notifyAdminDevices(key, message, ttlSeconds) {
  const subs = await adminPushSubs().get();
  // Someone whose admin access was removed shouldn't keep getting these.
  const uids = [...new Set(subs.docs.map((d) => d.data().uid))];
  const admins = new Set();
  await Promise.all(uids.map(async (uid) => {
    if ((await db.collection('admins').doc(uid).get()).exists) admins.add(uid);
  }));
  const docs = subs.docs.filter((d) => admins.has(d.data().uid));
  if (!docs.length) return false;

  const claim = db.collection('adminPushSent').doc(sha256(key));
  try {
    await claim.create({ key, createdAt: FieldValue.serverTimestamp() });
  } catch (e) {
    if (e.code === 6) return false; // already sent
    throw e;
  }
  let result;
  try {
    result = await pushToDevices(docs, message, ttlSeconds);
  } catch (e) {
    await claim.delete();
    throw e;
  }
  // Reached nobody: let the next run try again. If any device got it, leave
  // it, or that device would be told twice.
  if (!result.sent && result.failed) await claim.delete();
  return result.sent > 0;
}

exports.adminPushSettings = onCall(async (request) => {
  await assertIsAdmin(request.auth);
  const { action, subscription, endpoint } = request.data || {};

  if (action === 'key') return { publicKey: (await adminPushKeys()).publicKey };

  if (action === 'subscribe') {
    const clean = cleanSubscription(subscription);
    if (!clean) throw new HttpsError('invalid-argument', "This device's notification details weren't valid.");
    await adminPushSubs().doc(sha256(clean.endpoint)).set({
      ...clean, uid: request.auth.uid, updatedAt: FieldValue.serverTimestamp(),
    });
    return { ok: true };
  }

  if (typeof endpoint !== 'string' || !endpoint) throw new HttpsError('invalid-argument', 'Missing device.');
  const ref = adminPushSubs().doc(sha256(endpoint));

  if (action === 'unsubscribe') {
    await ref.delete();
    return { ok: true };
  }

  if (action === 'test') {
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError('not-found', "This device isn't set up for notifications. Turn them on again.");
    const { sent } = await pushToDevices([snap], {
      title: 'Notifications are working',
      body: 'Your admin alerts will show up here.',
      tag: 'test',
      url: '/admin/dashboard#availability',
    }, 300);
    if (!sent) throw new HttpsError('unavailable', "The test didn't go through. Turn notifications off and on, then try again.");
    return { ok: true };
  }

  throw new HttpsError('invalid-argument', 'Unknown action.');
});

exports.sendMeetGreetPushReminders = onSchedule({
  schedule: '*/30 * * * *',
  timeZone: 'America/New_York',
}, async () => {
  const now = Date.now();
  const { year, monthIndex, day } = easternTodayParts();
  const todayStr = isoDateStr(new Date(Date.UTC(year, monthIndex, day)));
  const dayAfterStr = isoDateStr(new Date(Date.UTC(year, monthIndex, day + 2)));
  const snap = await db.collection('submissions')
    .where('meetGreetDateTime', '>=', `${todayStr} `)
    .where('meetGreetDateTime', '<', `${dayAfterStr} `)
    .get();
  for (const doc of snap.docs) {
    const sub = doc.data();
    const meetGreet = parseMeetGreetDateTime(activeMeetGreet(sub));
    const startsAt = meetGreet && meetGreetStartsAt(meetGreet.dateStr, meetGreet.slot);
    if (!startsAt) continue;
    const leadMs = startsAt.getTime() - now;
    const kind = dueReminder(leadMs);
    if (!kind) continue;
    try {
      // The time is in the key, so a moved meet & greet gets new reminders.
      await notifyAdminDevices(`reminder:${kind}:${doc.id}:${sub.meetGreetDateTime}`, {
        ...reminderMessage(kind, sub, meetGreet, leadMs),
        tag: `reminder-${kind}-${doc.id}`,
        url: '/admin/dashboard#availability',
      }, kind === 'hour' ? Math.max(60, Math.floor(leadMs / 1000)) : 12 * 60 * 60);
    } catch (e) {
      console.error(`sendMeetGreetPushReminders: submissions/${doc.id} failed: ${e.message}`);
    }
  }
});

// Everything on one day's schedule, one entry per walk, visit, and night, in
// the shape lib/admin-push.js works with. Same rules for what counts as
// buildWalkerAssignments, except work with no walker is kept.
async function collectDayWork(dayStr) {
  const { VISIT_SLOT_LABELS, VISIT_SLOT_RANGES, visitWindow, parseRange, stayNightDates, nightWalkerId, stayDateKey } = await import('./visit-slots.js');
  const { WALK_TIME_SLOT_LABELS, WALK_TIME_SLOT_RANGES } = await import('./time-slots.js');
  const { visitWalkerId } = await import('./walker-pricing.js');
  const [y, m, d] = dayStr.split('-').map(Number);
  const dayStart = Timestamp.fromDate(new Date(Date.UTC(y, m - 1, d)));
  const dayEnd = Timestamp.fromDate(new Date(Date.UTC(y, m - 1, d + 1)));
  const work = [];

  const walks = await db.collection('walks').where('date', '>=', dayStart).where('date', '<', dayEnd).get();
  walks.docs.forEach((snap) => {
    const w = snap.data();
    if (w.demo === true || !['scheduled', 'completed'].includes(w.status)) return;
    work.push({
      key: `walk:${snap.id}:${dayStr}:${w.timeSlot || ''}`, kind: 'walk',
      slotLabel: WALK_TIME_SLOT_LABELS[w.timeSlot] || '',
      endMin: parseRange(WALK_TIME_SLOT_RANGES[w.timeSlot])?.end ?? null,
      walkerId: (w.walkerId || '').trim(), done: w.status === 'completed',
      memberId: w.memberId || null, clientName: null,
    });
  });

  const stays = await db.collection('overnights').where('endDate', '>=', dayStart).get();
  stays.docs.forEach((snap) => {
    const o = snap.data();
    if (o.demo === true || !['confirmed', 'completed'].includes(o.status)) return;
    const base = { memberId: o.memberId || null, clientName: o.memberName || null };
    const closed = o.status === 'completed';
    (Array.isArray(o.visits) ? o.visits : []).forEach((v) => {
      if (!v || v.date !== dayStr) return;
      work.push({
        ...base, key: `visit:${snap.id}:${v.id}:${dayStr}`, kind: 'visit',
        slotLabel: VISIT_SLOT_LABELS[v.slot] || '',
        endMin: (visitWindow(v) || parseRange(VISIT_SLOT_RANGES[v.slot]))?.end ?? null,
        walkerId: visitWalkerId(v, o), done: closed || v.status === 'completed',
      });
    });
    const nights = stayNightDates(o);
    if (nights.includes(dayStr)) {
      const status = o.nights?.[dayStr]?.status;
      // endMin null: a night isn't over until the next morning, so it's never
      // reported as not marked done.
      work.push({
        ...base, key: `night:${snap.id}:${dayStr}`, kind: 'night', slotLabel: '', endMin: null,
        walkerId: nightWalkerId(o, dayStr), done: closed || status === 'completed' || status === 'skipped',
      });
    }
    // Older drop-in bookings have no visits listed, only a default walker.
    const start = stayDateKey(o.startDate);
    if (!Array.isArray(o.visits) && !nights.length && start && start <= dayStr) {
      work.push({ ...base, key: `stay:${snap.id}:${dayStr}`, kind: 'stay', slotLabel: '', endMin: null, walkerId: (o.walkerId || '').trim(), done: closed });
    }
  });
  return work;
}

// Fills in client names for just the entries about to be mentioned.
async function addClientNames(work) {
  await Promise.all(work.map(async (w) => {
    if (w.memberId) w.clientName = (await db.collection('members').doc(w.memberId).get()).data()?.name || w.clientName;
  }));
  return work;
}

exports.sendSchedulePushAlerts = onSchedule({
  schedule: '*/30 * * * *',
  timeZone: 'America/New_York',
}, async () => {
  const { year, monthIndex, day } = easternTodayParts();
  const todayStr = isoDateStr(new Date(Date.UTC(year, monthIndex, day)));
  const tomorrowStr = isoDateStr(new Date(Date.UTC(year, monthIndex, day + 1)));
  const [hour, minute] = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date()).split(':').map(Number);
  const nowMin = hour * 60 + minute;

  // The first visit window of the day closes at 8am at the earliest.
  if (nowMin >= 8 * 60) {
    const overdue = await addClientNames(overdueWork(await collectDayWork(todayStr), nowMin));
    for (const w of overdue) {
      try {
        const walkerName = w.walkerId ? (await db.collection('walkers').doc(w.walkerId).get()).data()?.name : null;
        await notifyAdminDevices(`overdue:${w.key}`, {
          ...overdueMessage(w, walkerName), tag: `overdue-${w.key}`, url: '/admin/dashboard#calendar',
        }, 3 * 60 * 60);
      } catch (e) {
        console.error(`sendSchedulePushAlerts: ${w.key} failed: ${e.message}`);
      }
    }
  }

  // 6pm, after the walkers' 5pm schedule email. Once a day; the later runs
  // only matter if 6pm's was missed.
  if (hour >= 18 && hour < 21) {
    const open = (await collectDayWork(tomorrowStr)).filter((w) => !w.done && !w.walkerId);
    const message = unassignedMessage(await addClientNames(open));
    if (message) {
      await notifyAdminDevices(`unassigned:${tomorrowStr}`, {
        ...message, tag: `unassigned-${tomorrowStr}`, url: '/admin/dashboard#calendar',
      }, 6 * 60 * 60);
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 3c-iii. Walker schedule update: 5pm ET daily, one email per walker
//    listing every walk, drop-in visit, and overnight night put on their
//    schedule since the last update, and anything taken off it
//    (functions/templates/walker-schedule-update.js). No email when nothing
//    changed. Sent from Alison, and replies go to her.
//
//    "New" is a diff, not a timestamp: nothing records when a walker was
//    assigned (generated walks inherit members.assignedWalkerId,
//    updateWalkSchedule recreates walk docs, and covers live inside one
//    overnights doc), so each run builds every walker's current upcoming
//    assignments and compares them with the set they were last told about,
//    stored at walkerAssignmentDigest/{walkerId}.notified as { key: item }.
//    A key includes the date and time (slot plus any custom window), so a rescheduled walk reads as the
//    new date added and the old one taken off.
//
//    Removed = in the notified set, dated today or later, no longer on this
//    walker's schedule, and not completed/skipped (finishing work isn't a
//    removal). That covers reassignment, a canceled stay, and deleted walks
//    (vacation hold, schedule change). Anything assigned and then reassigned
//    or canceled before 5pm was never sent, so it's never mentioned at all.
//    Monthly walk generation on the 1st shows up as new that evening, by
//    decision: those are real new assignments.
//
//    The very first run (collection empty) records everyone's current
//    assignments without emailing, so launch doesn't send a backlog. After
//    that, a walker with no state doc (a new hire) gets everything.
//
//    State is only updated after a successful send, so a failed send is
//    retried with the same items (plus anything newer) the next day. The
//    idempotencyKey is per walker per day, so a re-fired run can't double send.
// ─────────────────────────────────────────────────────────────────────────
async function buildWalkerAssignments(todayStr, todayTs) {
  const { stayNightDates, nightWalkerId, visitDigestTime, visitWindow } = await import('./visit-slots.js');
  const { visitWalkerId } = await import('./walker-pricing.js');
  const byWalker = {};
  const doneKeys = new Set();
  const add = (walkerId, a) => {
    const id = (walkerId || '').trim();
    if (id) (byWalker[id] ||= []).push(a);
  };

  const walksSnap = await db.collection('walks').where('date', '>=', todayTs).get();
  walksSnap.docs.forEach((d) => {
    const w = d.data();
    if (!w.date?.toDate) return;
    const dateStr = isoDateStr(w.date.toDate());
    const key = `walk:${d.id}:${dateStr}:${w.timeSlot || ''}`;
    if (w.status === 'completed') doneKeys.add(key);
    if (w.status !== 'scheduled') return;
    add(w.walkerId, { key, dateStr, kind: 'walk', slot: w.timeSlot || null, memberId: w.memberId || null, fallbackName: null, fallbackDog: null });
  });

  const overnightsSnap = await db.collection('overnights').where('endDate', '>=', todayTs).get();
  overnightsSnap.docs.forEach((d) => {
    const o = d.data();
    if (o.status !== 'confirmed' && o.status !== 'completed') return; // canceled: everything on it reads as removed
    const stayDone = o.status === 'completed';
    const base = { memberId: o.memberId || null, fallbackName: o.memberName || null, fallbackDog: o.dogName || null };
    (Array.isArray(o.visits) ? o.visits : []).forEach((v) => {
      if (!v || typeof v.date !== 'string' || v.date < todayStr) return;
      const key = `visit:${d.id}:${v.id}:${v.date}:${visitDigestTime(v)}`;
      if (stayDone || v.status === 'completed') { doneKeys.add(key); return; }
      add(visitWalkerId(v, o), { ...base, key, dateStr: v.date, kind: 'visit', slot: v.slot || null, window: visitWindow(v) });
    });
    stayNightDates(o).forEach((date) => {
      const night = o.nights?.[date];
      if (date < todayStr) return;
      const key = `night:${d.id}:${date}`;
      if (stayDone || night?.status === 'completed' || night?.status === 'skipped') { doneKeys.add(key); return; }
      add(nightWalkerId(o, date), { ...base, key, dateStr: date, kind: 'night', slot: null });
    });
  });
  return { byWalker, doneKeys };
}

// Same-day order: walks and visits by slot, the night last.
const DIGEST_ITEM_ORDER = ['morning', 'early-afternoon', 'midday', 'afternoon', 'late-afternoon', 'evening', 'last-out'];
function digestItemRank(a) {
  return a.kind === 'night' ? 99 : DIGEST_ITEM_ORDER.indexOf(a.slot);
}

async function groupDigestByClient(items) {
  const memberCache = {};
  const clients = {};
  for (const a of items) {
    const groupKey = a.memberId || `name:${a.fallbackName || ''}`;
    if (!clients[groupKey]) {
      let member = null;
      if (a.memberId) {
        if (!(a.memberId in memberCache)) {
          const snap = await db.collection('members').doc(a.memberId).get();
          memberCache[a.memberId] = snap.exists ? snap.data() : null;
        }
        member = memberCache[a.memberId];
      }
      clients[groupKey] = {
        clientName: (member?.name || a.fallbackName || '').trim() || 'Client',
        // Every dog on dogs[], falling back to the legacy single dogName.
        dogNames: (Array.isArray(member?.dogs) && member.dogs.length
          ? member.dogs.map((dog) => dog && dog.name)
          : [member?.dogName || a.fallbackDog]).filter(Boolean),
        items: [],
      };
    }
    clients[groupKey].items.push({ dateStr: a.dateStr, kind: a.kind, slot: a.slot, window: a.window || null });
  }
  const list = Object.values(clients);
  list.forEach((c) => c.items.sort((x, y) => x.dateStr.localeCompare(y.dateStr) || digestItemRank(x) - digestItemRank(y)
    || (x.window?.start ?? 0) - (y.window?.start ?? 0)));
  return list.sort((x, y) => x.items[0].dateStr.localeCompare(y.items[0].dateStr));
}

exports.sendWalkerAssignmentDigests = onSchedule({
  schedule: '0 17 * * *',
  timeZone: 'America/New_York',
  secrets: [RESEND_API_KEY],
}, async () => {
  const { year, monthIndex, day } = easternTodayParts();
  const todayStr = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  // Walk/stay dates are noon-UTC calendar-date stamps, so UTC midnight of
  // today's ET date catches today onward.
  const todayTs = Timestamp.fromDate(new Date(Date.UTC(year, monthIndex, day)));

  const { byWalker, doneKeys } = await buildWalkerAssignments(todayStr, todayTs);
  const stateCol = db.collection('walkerAssignmentDigest');
  const stateSnap = await stateCol.get();
  const seeding = stateSnap.empty;
  const notifiedByWalker = {};
  stateSnap.docs.forEach((d) => { notifiedByWalker[d.id] = d.data().notified || {}; });

  // Two docs per walker (friendly ID + Auth UID); assignments use the
  // friendly one, which is the doc whose ID matches its own walkerId field.
  const walkersSnap = await db.collection('walkers').get();
  const walkers = {};
  walkersSnap.docs.forEach((d) => {
    const w = d.data();
    if (d.id === w.walkerId) walkers[d.id] = w;
  });

  // Each item is stored whole (not just its date) so a removal can still be
  // described after its walk or reservation is gone.
  const writeState = (walkerId, current) => stateCol.doc(walkerId).set({
    notified: Object.fromEntries(current.map(({ key, ...item }) => [key, item])),
    updatedAt: FieldValue.serverTimestamp(),
  });

  let sent = 0, quiet = 0, failed = 0;
  const walkerIds = new Set([...Object.keys(byWalker), ...Object.keys(notifiedByWalker)]);
  for (const walkerId of walkerIds) {
    const current = byWalker[walkerId] || [];
    const notified = notifiedByWalker[walkerId] || {};
    const currentKeys = new Set(current.map((a) => a.key));
    const fresh = current.filter((a) => !(a.key in notified));
    const removed = Object.entries(notified)
      .filter(([key, item]) => item?.dateStr >= todayStr && !currentKeys.has(key) && !doneKeys.has(key))
      .map(([key, item]) => ({ key, ...item }));
    const walker = walkers[walkerId];

    if (seeding || (!fresh.length && !removed.length) || !walker || walker.status === 'inactive' || !walker.email) {
      await writeState(walkerId, current);
      quiet++;
      continue;
    }

    const result = await sendEmail({
      to: walker.email,
      template: 'walker-schedule-update',
      from: 'Alison Gamble <alison@portcityleashclub.com>',
      replyTo: 'alison@portcityleashclub.com',
      data: {
        firstName: (walker.name || '').trim().split(/\s+/)[0] || 'there',
        added: await groupDigestByClient(fresh),
        removed: await groupDigestByClient(removed),
        dashboardUrl: `${BUSINESS_PORTAL_ORIGIN}/walker`,
      },
      idempotencyKey: `walker-schedule-update:${walkerId}:${todayStr}`,
    });
    if (result.ok) {
      await writeState(walkerId, current);
      sent++;
    } else {
      failed++;
      console.error(`sendWalkerAssignmentDigests: ${walkerId} failed: ${result.error}`);
    }
  }
  console.log(`sendWalkerAssignmentDigests ${todayStr}${seeding ? ' (seeded, no emails)' : ''}: sent ${sent}, quiet ${quiet}, failed ${failed}`);
});

// ─────────────────────────────────────────────────────────────────────────
// 3d-backfill. One-time cutover helper for the rolling two-month window
// above: generates NEXT month for every currently active, subscribed
// member, using the exact same selection/generation logic
// generateMonthlyWalks uses every month — not a special-cased alternate
// path, just that same logic invoked once, by hand, ahead of its next
// scheduled run. Safe to run more than once: generateWalksForMember's doc
// IDs are deterministic (memberId_date) and it creates with .create(),
// which throws ALREADY_EXISTS (caught, counted as skipped, never
// overwrites) for anything already there — the same guarantee every other
// caller (generateMonthlyWalks, generateInitialWalks, chargeCurrentMonthWalks,
// updateWalkSchedule) already relies on.
//
// dryRun:true computes and returns what WOULD be created/skipped/blocked
// without writing anything — mirrors generateWalksForMember's own decision
// logic (has a defaultTimeSlot? which dates match defaultWalkDays?) plus an
// existence check per candidate date, but never calls .create().
// ─────────────────────────────────────────────────────────────────────────
exports.backfillNextMonthWalks = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const dryRun = !!(request.data && request.data.dryRun);

  const { year: todayYear, monthIndex: todayMonthIndex } = easternTodayParts();
  const nextMonthIndex = todayMonthIndex === 11 ? 0 : todayMonthIndex + 1;
  const nextYear = todayMonthIndex === 11 ? todayYear + 1 : todayYear;

  const membersSnap = await db.collection('members').where('status', '==', 'active').get();

  const perMember = [];
  let totalCreated = 0, totalSkipped = 0, totalFailed = 0, totalBlocked = 0;

  for (const memberDoc of membersSnap.docs) {
    const member = memberDoc.data();
    if (!member.hasActiveSubscription) continue; // Travel-tier / one-time clients — same filter generateMonthlyWalks uses

    const fromDay = firstBilledMonthFromDay(member.membershipStartDate, nextYear, nextMonthIndex);

    if (dryRun) {
      if (!member.defaultTimeSlot) {
        perMember.push({ memberId: memberDoc.id, wouldCreate: 0, alreadyExists: 0, blocked: 'no-time-slot' });
        totalBlocked++;
        continue;
      }
      const days = datesMatchingWeekdaysInMonth(member.defaultWalkDays, nextYear, nextMonthIndex, fromDay);
      let wouldCreate = 0, alreadyExists = 0;
      for (const day of days) {
        const dateStr = `${nextYear}-${String(nextMonthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const exists = (await db.collection('walks').doc(`${memberDoc.id}_${dateStr}`).get()).exists;
        if (exists) alreadyExists++; else wouldCreate++;
      }
      perMember.push({ memberId: memberDoc.id, wouldCreate, alreadyExists, blocked: null });
      totalCreated += wouldCreate;
      totalSkipped += alreadyExists;
    } else {
      const result = await generateWalksForMember(memberDoc.id, member, nextYear, nextMonthIndex, fromDay);
      perMember.push({ memberId: memberDoc.id, created: result.created, skipped: result.skipped, failed: result.failed, blocked: result.blocked });
      totalCreated += result.created;
      totalSkipped += result.skipped;
      totalFailed += result.failed;
      if (result.blocked) totalBlocked++;
    }
  }

  return {
    success: true,
    dryRun,
    targetMonth: `${nextYear}-${String(nextMonthIndex + 1).padStart(2, '0')}`,
    memberCount: perMember.length,
    totals: { created: totalCreated, skipped: totalSkipped, failed: totalFailed, blocked: totalBlocked },
    perMember,
  };
});

// ─────────────────────────────────────────────────────────────────────────
// 3e. Resume memberships whose pause window has ended. Runs daily — doesn't
//    need to be precise-to-the-minute — at midnight ET, 5 minutes before
//    the monthly jobs above, so a hold ending on the 1st is reactivated in
//    time to be picked up by that same morning's run. Backfills the rest
//    of the resume month directly (generateMonthlyWalks already covers
//    next month and beyond from its normal run).
// ─────────────────────────────────────────────────────────────────────────
exports.resumePausedMemberships = onSchedule({
  schedule: '0 0 * * *',
  timeZone: 'America/New_York',
  secrets: [RESEND_API_KEY],
}, async () => {
  const now = new Date();

  // Filtered in JS after a single equality query rather than a Firestore
  // range filter on pauseEndDate, to avoid needing a composite index —
  // same approach syncMonthlyWalkQuantities already uses for its own
  // date-window logic. Trivial at this business's scale.
  const pausedSnap = await db.collection('members').where('status', '==', 'paused').get();

  for (const memberDoc of pausedSnap.docs) {
    const member = memberDoc.data();
    const endDate = member.pauseEndDate?.toDate?.();
    if (!endDate || endDate > now) continue;

    await memberDoc.ref.update({ status: 'active' });

    // Admin push notification — the pause side of a hold at least leaves an
    // unread submissions row (see submitVacationHold's own 'vacation-hold'
    // email); the resume side had NO admin-visible signal at all before this.
    // Both manual-Stripe follow-ups this email prompts (clearing
    // pause_collection, running chargeCurrentMonthWalks) apply whether or not
    // this member has a subscription to resume walks for, so this fires
    // unconditionally, ahead of the hasActiveSubscription check below.
    //
    // endedMidMonth: true whenever the hold's end date isn't the last day of
    // its month, on the business's own America/New_York calendar (not
    // endDate's raw UTC calendar date — see easternDateParts). syncMonthlyWalkQuantities
    // only resyncs quantity on the 1st, so a mid-month resume leaves real,
    // already-walked days this month that no automated job will bill —
    // chargeCurrentMonthWalks is the existing manual tool for exactly that gap.
    const { year: endYear, monthIndex: endMonthIndex, day: endDay } = easternDateParts(endDate);
    const lastDayOfEndMonth = new Date(Date.UTC(endYear, endMonthIndex + 1, 0)).getUTCDate();
    const endedMidMonth = endDay < lastDayOfEndMonth;

    // sendEmail never throws (see functions/lib/email.js) and this runs
    // after the status flip above has already committed, so a failed send
    // has nothing left to roll back — same reasoning as onBillingNeedsReview.
    await sendEmail({
      to: ADMIN_EMAIL,
      template: 'vacation-hold-resumed',
      data: {
        memberName: member.name || '',
        memberId: memberDoc.id,
        startDateStr: member.pauseStartDate?.toDate ? isoDateStr(member.pauseStartDate.toDate()) : null,
        endDateStr: isoDateStr(endDate),
        endedMidMonth,
      },
      idempotencyKey: `vacation-hold-resumed:${memberDoc.id}:${isoDateStr(endDate)}`,
    });

    // Option 1 flag semantics: a paused subscribed member still has
    // hasActiveSubscription === true (pause is expressed by status alone), so
    // this correctly proceeds to regenerate their walks on resume.
    if (!member.hasActiveSubscription) continue; // Travel-tier/no subscription — nothing to generate

    const result = await generateWalksForMember(
      memberDoc.id, { ...member, status: 'active' },
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()
    );
    if (result.blocked) {
      console.error(`resumePausedMemberships: member ${memberDoc.id} has no defaultTimeSlot — skipped supplemental generation`);
    } else if (result.failed > 0) {
      console.error(`resumePausedMemberships: member ${memberDoc.id} had ${result.failed} failed walk(s) in supplemental generation`);
    }
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// VACATION HOLD — self-service, no admin approval gate (per business
// decision, July 2026; no policy-limit enforcement yet either — that's a
// deliberate later addition, not an oversight here). First member-facing
// (non-admin) callable in this app, and the first code in this file that
// issues a Stripe refund.
// ═══════════════════════════════════════════════════════════════════════════

// Called by portal-pause-membership.html instead of writing to Firestore
// directly — the old direct-write version silently corrupted pauseEndDate
// on bad input (see investigation notes) and never cleaned up already-
// generated walks in the hold window. This does both in one place:
//   1. Validates real dates, end after start.
//   2. Pauses the member and deletes already-generated walk docs inside
//      the hold window, atomically (one batch — never leaves the member
//      paused with stale walks still sitting there, or vice versa).
//   3. If any of those deleted walks were in the CURRENT, already-billed
//      calendar month, flags a suggested refund for admin review — never
//      auto-refunds.
exports.submitVacationHold = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }
  const memberId = request.auth.uid;

  const { pauseStartDate, pauseEndDate } = request.data || {};
  const startDate = parseIsoDateStrict(pauseStartDate);
  const endDate = parseIsoDateStrict(pauseEndDate);
  if (!startDate || !endDate) {
    throw new HttpsError('invalid-argument', 'pauseStartDate and pauseEndDate must be valid dates in YYYY-MM-DD format.');
  }
  if (endDate <= startDate) {
    throw new HttpsError('invalid-argument', 'pauseEndDate must be after pauseStartDate.');
  }

  const memberRef = db.collection('members').doc(memberId);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists) {
    throw new HttpsError('not-found', 'Member record not found.');
  }
  const member = memberSnap.data();
  // Billing fields (for the refund suggestion below) now live in the subdoc.
  // Pause does NOT touch hasActiveSubscription — status:'paused' alone expresses
  // the hold (Option 1 flag semantics), so the flag stays accurate for resume.
  const billingData = (await billingRef(memberId).get()).data() || {};

  // Single equality query on memberId (auto-indexed, no composite index
  // needed) rather than looking up specific deterministic IDs — the old
  // approach (walkDocIdsInRange, computing ${memberId}_${dateStr} from
  // defaultWalkDays) only ever found walks generateWalksForMember created,
  // silently missing any walk added manually via the admin "Add Walk"
  // modal (random addDoc IDs). Querying by memberId and filtering the
  // status/date window in JS — same pattern resumePausedMemberships
  // already uses for the same reason — finds every scheduled walk that
  // actually exists in the window, regardless of how it was created.
  const memberWalksSnap = await db.collection('walks').where('memberId', '==', memberId).get();

  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth();

  const batch = db.batch();
  batch.update(memberRef, {
    status: 'paused',
    pauseStartDate: Timestamp.fromDate(startDate),
    pauseEndDate: Timestamp.fromDate(endDate),
  });

  let cancelledCount = 0;
  let currentPeriodCount = 0;
  const currentPeriodDates = [];

  memberWalksSnap.forEach(snap => {
    const walk = snap.data();
    if (walk.status === 'completed') return; // never touch history
    const walkDate = walk.date?.toDate?.();
    if (!walkDate || walkDate < startDate || walkDate > endDate) return; // outside the hold window
    batch.delete(snap.ref);
    cancelledCount++;
    if (walkDate.getUTCFullYear() === currentYear && walkDate.getUTCMonth() === currentMonth) {
      currentPeriodCount++;
      const dateStr = `${walkDate.getUTCFullYear()}-${String(walkDate.getUTCMonth() + 1).padStart(2, '0')}-${String(walkDate.getUTCDate()).padStart(2, '0')}`;
      currentPeriodDates.push(dateStr);
    }
  });

  await batch.commit();

  // Suggest a refund only if some of the cancelled walks were already part
  // of a month that's been synced/billed to Stripe, and only if this member
  // actually has an active subscription (Travel-tier/no-subscription
  // members have nothing to refund). Never auto-refunds — this only ever
  // creates a submission for admin to review.
  let suggestedRefundAmount = 0;
  if (currentPeriodCount > 0 && billingData.stripeSubscriptionItemId && billingData.stripeSubscriptionId) {
    // Unlike createMembershipSubscription/chargeCurrentMonthWalks, this runs
    // AFTER the pause/cancellation batch above has already committed — a
    // throw here can't be undone and would show a real member a false error
    // on a hold that actually succeeded. So an unresolvable tier is caught
    // rather than propagated: logged loudly, AND left as an admin-visible
    // submissions entry (same visibility goal as the billing.needsReview
    // flags used elsewhere) so it doesn't silently disappear into Cloud
    // Function logs nobody's watching. The hold itself is unaffected either
    // way — only the refund suggestion is skipped.
    let priceId = null;
    try {
      priceId = resolveMemberPriceId(member.tier);
    } catch (e) {
      console.error(`submitVacationHold: ${e.message} (member ${memberId}) — hold succeeded, refund suggestion skipped.`);
      await db.collection('submissions').add({
        type: 'vacation_hold_refund',
        memberId,
        memberName: member.name || '',
        status: 'needs_review',
        read: false,
        needsReviewReason: e.message,
        cancelledWalkCount: currentPeriodCount,
        cancelledWalkDates: currentPeriodDates,
        stripeCustomerId: billingData.stripeCustomerId || '',
        stripeSubscriptionId: billingData.stripeSubscriptionId || '',
        refundPeriodYear: currentYear,
        refundPeriodMonth: currentMonth,
        pauseStartDate: Timestamp.fromDate(startDate),
        pauseEndDate: Timestamp.fromDate(endDate),
        createdAt: FieldValue.serverTimestamp(),
      }).catch(writeErr => {
        console.error(`submitVacationHold: failed to write needs-review submission for ${memberId}:`, writeErr.message);
      });
    }
    if (priceId) {
      const stripe = stripeClient(STRIPE_SECRET_KEY.value());
      const price = await stripe.prices.retrieve(priceId);
      const perWalkRate = (price.unit_amount || 0) / 100;
      suggestedRefundAmount = Math.round(currentPeriodCount * perWalkRate * 100) / 100;

      await db.collection('submissions').add({
        type: 'vacation_hold_refund',
        memberId,
        memberName: member.name || '',
        status: 'pending',
        read: false,
        cancelledWalkCount: currentPeriodCount,
        cancelledWalkDates: currentPeriodDates,
        suggestedRefundAmount,
        stripeCustomerId: billingData.stripeCustomerId || '',
        stripeSubscriptionId: billingData.stripeSubscriptionId || '',
        refundPeriodYear: currentYear,
        refundPeriodMonth: currentMonth,
        pauseStartDate: Timestamp.fromDate(startDate),
        pauseEndDate: Timestamp.fromDate(endDate),
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  }

  // Informational record only — already took effect above, nothing for
  // admin to approve/decline. status: 'applied' (not 'pending') so it
  // doesn't show up looking like it's awaiting action.
  await db.collection('submissions').add({
    type: 'pause_membership',
    memberId,
    memberName: member.name || '',
    pauseStartDate: Timestamp.fromDate(startDate),
    pauseEndDate: Timestamp.fromDate(endDate),
    status: 'applied',
    read: false,
    createdAt: FieldValue.serverTimestamp(),
  });

  // Admin push notification — the pause_membership submission above is
  // status: 'applied' (informational, not actionable) and only ever
  // surfaces as an unread badge in the dashboard's Requests tab, which
  // nobody sees until they happen to open it. This is the actual signal.
  // sendEmail never throws (see functions/lib/email.js) and this runs
  // after the hold has already committed above, so a failed send has
  // nothing left to roll back — same reasoning as onBillingNeedsReview.
  await sendEmail({
    to: ADMIN_EMAIL,
    template: 'vacation-hold',
    data: {
      memberName: member.name || '',
      memberId,
      startDateStr: isoDateStr(startDate),
      endDateStr: isoDateStr(endDate),
    },
    idempotencyKey: `vacation-hold:${memberId}:${isoDateStr(startDate)}`,
  });

  return { success: true, cancelledWalkCount: cancelledCount, suggestedRefundAmount };
});

// Admin-triggered — refunds part of an already-paid invoice for walks
// cancelled by a vacation hold. amountInDollars is always an admin-
// confirmed value (see confirmVacationHoldRefund in admin/dashboard.html),
// never the raw suggestedRefundAmount applied automatically.
//
// Double-refund guard: the status flip from 'pending' to 'processing'
// happens inside a Firestore transaction before any Stripe call. Firestore
// transactions serialize the read+write, so if "Confirm & Refund" is
// clicked twice (double-click, two admin tabs), only one call ever
// observes status === 'pending' — the other's transaction re-reads after
// the first commits and sees 'processing', so it throws instead of
// refunding twice. If the Stripe call itself fails after the claim
// succeeds, the status is reverted to 'pending' so admin can retry rather
// than the submission getting stuck forever.
exports.issueRefund = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);

  const { submissionId, amountInDollars, description } = request.data || {};
  if (!submissionId || !(amountInDollars > 0)) {
    throw new HttpsError('invalid-argument', 'submissionId and a positive amountInDollars are required.');
  }

  const subRef = db.collection('submissions').doc(submissionId);

  let sub;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(subRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Submission not found.');
    sub = snap.data();
    if (sub.status !== 'pending') {
      throw new HttpsError('failed-precondition', 'This refund has already been processed or declined.');
    }
    tx.update(subRef, { status: 'processing' });
  });

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());

  try {
    if (!sub.stripeSubscriptionId || sub.refundPeriodYear == null || sub.refundPeriodMonth == null) {
      throw new HttpsError('failed-precondition', 'This submission is missing subscription/period data needed to locate a charge.');
    }

    // Match the invoice by its billing period, not by recency — "most
    // recent paid invoice" would silently grab the WRONG invoice if admin
    // doesn't confirm this until after the next month's invoice has fired.
    // If nothing matches the stored period, this throws rather than
    // falling back to any other invoice.
    const periodStart = Math.floor(Date.UTC(sub.refundPeriodYear, sub.refundPeriodMonth, 1) / 1000);
    const periodEnd = Math.floor(Date.UTC(sub.refundPeriodYear, sub.refundPeriodMonth + 1, 1) / 1000);

    const invoices = await stripe.invoices.list({ subscription: sub.stripeSubscriptionId, status: 'paid', limit: 100 });
    const invoice = invoices.data.find(inv => inv.period_start >= periodStart && inv.period_start < periodEnd);

    if (!invoice) {
      throw new HttpsError(
        'failed-precondition',
        `No paid invoice found for this member's ${sub.refundPeriodMonth + 1}/${sub.refundPeriodYear} billing period on subscription ${sub.stripeSubscriptionId} — cannot determine which charge to refund. Refund manually in Stripe if the charge exists under a different period.`
      );
    }

    const chargeRef = invoice.payment_intent
      ? { payment_intent: typeof invoice.payment_intent === 'string' ? invoice.payment_intent : invoice.payment_intent.id }
      : invoice.charge
        ? { charge: typeof invoice.charge === 'string' ? invoice.charge : invoice.charge.id }
        : null;
    if (!chargeRef) {
      throw new HttpsError('failed-precondition', 'Matched invoice has no associated charge or payment intent to refund.');
    }

    const refund = await stripe.refunds.create({
      ...chargeRef,
      amount: Math.round(amountInDollars * 100),
      reason: 'requested_by_customer',
      metadata: { submissionId, description: description || 'Vacation hold refund' },
    });

    await subRef.update({
      status: 'confirmed',
      refundId: refund.id,
      refundedAmount: amountInDollars,
      refundedAt: FieldValue.serverTimestamp(),
    });

    return { success: true, refundId: refund.id };
  } catch (e) {
    await subRef.update({ status: 'pending' }).catch(() => {});
    if (e instanceof HttpsError) throw e;
    throw new HttpsError('internal', e.message);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 3f. Stripe webhook — the ONLY place this system reacts to something Stripe
//    does on its own clock (automatic subscription renewal billing), rather
//    than in direct response to one of the onCall functions above. Scope is
//    deliberately minimal: exactly three events.
//      - invoice.payment_failed: FLAG only (billingStatus: 'past_due', plus
//        needsReview so onBillingNeedsReview actually emails admin — see that
//        trigger and functions/templates/billing-needs-review.js) — does NOT
//        stop walk generation. Both monthly crons run once a month, so the
//        exposure window is already bounded by that cadence; Stripe's own
//        retry schedule is what actually decides whether a decline resolves
//        itself, and re-implementing that logic here would be redundant at
//        best. This just gives admin visibility to act sooner than Stripe's
//        own timeline if they choose to.
//      - customer.subscription.deleted: Stripe's definitive final word
//        (fires only after retries are exhausted, or a manual cancel) — THIS
//        is what flips hasActiveSubscription: false, which both monthly
//        crons already gate walk generation on (see 3c/3d above).
//      - invoice.paid: triggers runFirstPaymentReferralCredit — see that
//        function. Usually a membership member's SECOND real payment, not
//        their first: their subscription's first Invoice isn't until the
//        1st of the month after signup, and chargeCurrentMonthWalks' one-off
//        charge for the remainder of their signup month (which now resolves
//        and applies the new member's own referral discount pre-charge —
//        see resolveNewMemberReferralDiscount) is what usually lands first
//        and claims that member's referralCreditChecked flag. This handler
//        is the fallback for the one case chargeCurrentMonthWalks can't
//        cover: a member who signs up with zero remaining walk days this
//        month skips that charge entirely, so THIS invoice really is their
//        first payment — and since Stripe has already finalized and paid it
//        by the time this fires, there's no pre-charge hook available, so
//        that member's credit still arrives as a balance credit rather than
//        an upfront discount — capped at 50% of that invoice's amount_paid,
//        same rule the pre-charge paths apply to their own first charge.
//        referralCreditChecked (not which event delivered it) is what
//        actually decides "first" either way.
//    Everything else — payment_succeeded logging, disputes, a real
//    cancellation flow, subscription.updated — is explicitly out of scope.
//
//    ⚠ DEPLOYMENT NOTE: as of the invoice.paid addition, confirm in the
//    Stripe Dashboard (Developers → Webhooks → this endpoint) that
//    invoice.paid is actually selected. It was NOT needed — and, per prior
//    setup notes, deliberately not enabled — for the original two-event
//    scope above. This code can't add it for you; nothing fires until the
//    Dashboard's event selection is updated to match.
// ─────────────────────────────────────────────────────────────────────────

// Resolves a Stripe customer ID back to a Firestore memberId. Firestore is
// checked FIRST: billing.stripeCustomerId is the original source of truth,
// written by createAuthenticatedSetupIntent when a member adds a card in
// the portal, well before any subscription exists, so querying it directly
// avoids a Stripe round-trip on every webhook delivery and doesn't depend
// on customer metadata being set. Falls
// back to Stripe customer metadata.memberId (set by createMembershipSubscription)
// only if the Firestore lookup comes up empty — covers the collection-group
// index not existing/still building, or a customer created before that
// metadata tagging existed.
async function findMemberIdByStripeCustomerId(stripe, customerId) {
  const snap = await db.collectionGroup('private')
    .where('stripeCustomerId', '==', customerId)
    .limit(1)
    .get();
  if (!snap.empty) {
    // Doc path is members/{memberId}/private/billing — memberId is two
    // segments up from the matched 'billing' doc.
    return snap.docs[0].ref.parent.parent.id;
  }

  try {
    const customer = await stripe.customers.retrieve(customerId);
    return (customer && customer.metadata && customer.metadata.memberId) || null;
  } catch (e) {
    console.error(`findMemberIdByStripeCustomerId: Stripe lookup failed for ${customerId}:`, e.message);
    return null;
  }
}

// A single Stripe customer-balance credit — negative amount reduces what
// the customer owes, applied automatically to their next invoice with no
// separate "redeem" step on their end. Shared by issueReferralCredit below
// and updateWalkSchedule's extension-credit path, so there's one place that
// knows how a credit actually gets issued.
async function issueStripeBalanceCredit(stripe, stripeCustomerId, amountCents, description) {
  return stripe.customers.createBalanceTransaction(stripeCustomerId, {
    amount: -amountCents,
    currency: 'usd',
    description,
  });
}

// ── Referral credit issuance ────────────────────────────────────────────
// amountCents issued to a single member, via whichever mechanism matches
// their OWN tier — never the tier of whoever they were credited in relation
// to. A membership-tier referrer still gets their credit as a Stripe balance
// credit even when the new member they referred is Travel-tier, and vice
// versa. amountCents is REQUIRED — every caller now passes the actual code's
// entitlement (see resolveNewMemberReferralDiscount) explicitly rather than
// relying on an implicit $50 default, so a code with a different amount
// (e.g. the $20 email-capture offer) can never silently issue $50.
// Throws on failure (never swallows) — the caller (runFirstPaymentReferralCredit
// for the invoice.paid fallback's own capped credit and its referrer credit,
// finalizeNewMemberReferralDiscount for the pre-charge path's referrer
// credit) is what decides how a failure here affects creditIssued/redemption
// status.
async function issueReferralCredit(stripe, memberId, memberData, amountCents) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error(`issueReferralCredit: amountCents must be a positive integer, got ${amountCents} for member ${memberId}.`);
  }
  const isMembershipTier = memberData.tier === 'Member';
  if (isMembershipTier) {
    const billingSnap = await billingRef(memberId).get();
    const stripeCustomerId = billingSnap.data()?.stripeCustomerId;
    if (!stripeCustomerId) {
      throw new Error(`Membership-tier member ${memberId} has no stripeCustomerId on file — cannot issue a Stripe balance credit.`);
    }
    await issueStripeBalanceCredit(stripe, stripeCustomerId, amountCents, `Port City Leash Club referral credit ($${(amountCents / 100).toFixed(2)})`);
  } else {
    // Travel-tier: no ongoing subscription for a Stripe balance credit to
    // apply against, so it accrues here instead and is applied as a
    // discount the next time chargeSavedCard charges this member (see
    // there for the apply/decrement logic). pendingReferralCredit is stored
    // in DOLLARS, not cents — same unit chargeSavedCard reads it back in.
    await billingRef(memberId).set({
      pendingReferralCredit: FieldValue.increment(amountCents / 100),
    }, { merge: true });
  }
}

// Shared expiry check for a referralCodes doc — the ONE place this logic
// lives, called identically from validateReferralCode (signup-time,
// client-facing pre-check) and resolveNewMemberReferralDiscount (charge-time
// resolution). "Expires" means book by, not use by: signup checks the code
// against now, while charge time checks it against when the code was put on
// the request (referralCodeEnteredAtMs), so a January booking for a March trip
// keeps a code that ended January 31.
// codeData.expiresAt is optional — existing $50 partner/member-referral
// codes never set it and so never expire; only codes that set it (e.g. the
// $20 email-capture offer, at 90 days) are subject to this check at all.
function isReferralCodeExpired(codeData, asOfMs = Date.now()) {
  if (!codeData.expiresAt) return false;
  // expiresAt is only ever written by this codebase as a Firestore
  // Timestamp (Timestamp.fromMillis in runGenerateEmailCaptureCode) — but a
  // hand-edit via the console (a raw date/time picker, a pasted string) can
  // land something else entirely. This runs inside the charge path
  // (resolveNewMemberReferralDiscount) — a TypeError here would crash the
  // charge itself, not just skip the discount, so a malformed value must
  // degrade to "not expired" and get logged, never throw.
  if (typeof codeData.expiresAt.toMillis !== 'function') {
    console.warn(`isReferralCodeExpired: expiresAt is not a Firestore Timestamp (got ${typeof codeData.expiresAt}) — treating as not expired.`, codeData.expiresAt);
    return false;
  }
  return codeData.expiresAt.toMillis() < asOfMs;
}

// When a code was put on the request it came in with: the moment admin added
// it, or else when the request itself was saved (Firestore's own createTime,
// not the client-written createdAt). Falls back to now if there's no request
// to check, which leaves the expiry judged the strict way.
async function referralCodeEnteredAtMs(submissionId, code) {
  if (!submissionId) return Date.now();
  const snap = await db.collection('submissions').doc(submissionId).get();
  if (!snap.exists || snap.data().referredByCode !== code) return Date.now();
  const addedAt = snap.data().referralCodeAddedAt;
  return typeof addedAt?.toMillis === 'function' ? addedAt.toMillis() : snap.createTime.toMillis();
}

// Pure read: decides whether memberId's referral code entitles them to the
// new-member $50 discount, WITHOUT committing anything (no writes anywhere).
// Safe to call on every retry of a not-yet-charged attempt — the "this
// member's first-payment outcome is now decided" state is only ever
// committed afterward, by finalizeNewMemberReferralDiscount (the pre-charge
// callers, chargeCurrentMonthWalks/chargeSavedCard) or inline below in
// runFirstPaymentReferralCredit (stripeWebhook's invoice.paid, which has no
// pre-charge hook to use — see that function's own comment). Both paths
// share this exact lookup rather than each re-implementing it, so a
// self-referral or duplicate-partner-code case is judged identically no
// matter which path a given member's first payment happens to take.
//
// billingData/memberData are passed in rather than fetched here since every
// caller already has them in hand from its own dual-read.
async function resolveNewMemberReferralDiscount(memberId, billingData, memberData) {
  const referredByCode = billingData.referredByCode || null;
  const NONE = { referredByCode, decision: 'none', flagReason: null, discountCents: 0, isMemberReferral: false, referrerId: null };
  if (!referredByCode) return NONE;

  const codeSnap = await db.collection('referralCodes').doc(referredByCode).get();
  if (!codeSnap.exists || codeSnap.data().status !== 'active') {
    console.warn(`resolveNewMemberReferralDiscount: referredByCode ${referredByCode} not found or inactive for member ${memberId} — no discount.`);
    return NONE;
  }
  const codeData = codeSnap.data();
  if (isReferralCodeExpired(codeData)
      && isReferralCodeExpired(codeData, await referralCodeEnteredAtMs(billingData.referralSubmissionId, referredByCode))) {
    console.warn(`resolveNewMemberReferralDiscount: referredByCode ${referredByCode} expired before it was used on a request for member ${memberId} — no discount.`);
    return NONE;
  }
  // Friends & Family codes don't participate in this decision at all — they
  // grant an ONGOING per-service percentage set once at signup (see
  // claimFriendsFamilyRedemption), not a one-time charge-time discount, and
  // must never stack with the $50 new-member discount or trigger a referrer
  // credit. Without this early return, a friends_family code would fall
  // through to the 'approved' path below and grant codeData.amountCents ??
  // 5000 (a flat $50) — friends_family docs never set amountCents, so that
  // fallback would silently apply. This single branch is what excludes
  // every issueReferralCredit/$50-discount trigger point at once
  // (chargeCustomerCard, runChargeCurrentMonthWalks, runFirstPaymentReferralCredit,
  // finalizeNewMemberReferralDiscount) — they all decide off this function's
  // return value, so there's no separate exclusion needed at each site.
  if (codeData.source === 'friends_family') {
    return NONE;
  }
  const isMemberReferral = codeData.source === 'member_referral' && !!codeData.referrerId;
  // Single-redemption codes: apartment/agent partner codes AND email_capture
  // codes are each generated for ONE specific lead/signup (partner:
  // runGenerateReferralCode; email_capture: runGenerateEmailCaptureCode) —
  // unlike a member's own evergreen code, which is designed to be shared
  // with and redeemed by many different friends. Grouped under one flag
  // since all three non-member_referral sources share this exact
  // reuse-prevention behavior; only member_referral is the deliberate
  // exception.
  const isSingleUseCode = codeData.source === 'apartment' || codeData.source === 'agent'
    || codeData.source === 'email_capture' || codeData.source === 'waitlist_accept';

  // redeemedByMemberId is set once a single-use code's first successful
  // discount/credit lands; a SECOND, different member reaching this point
  // with the same code (photographed/shared physical card, a forwarded
  // email-capture code, genuine duplicate entry, etc.) gets flagged instead
  // of silently benefiting a second time.
  if (isSingleUseCode && codeData.creditIssued && codeData.redeemedByMemberId
      && codeData.redeemedByMemberId !== memberId) {
    console.warn(`resolveNewMemberReferralDiscount: single-use code ${referredByCode} (source: ${codeData.source}) was already redeemed by member ${codeData.redeemedByMemberId} — member ${memberId} flagged, no discount.`);
    return { referredByCode, decision: 'flagged', flagReason: 'single_use_code_already_redeemed', discountCents: 0, isMemberReferral, referrerId: null };
  }

  // Event codes (admin-named, e.g. a code printed on a postcard handed out
  // at Puppies & Pilates) are shared by design — many people, but one
  // redemption per PERSON, not just per account. The first-payment rule
  // (referralCreditChecked) already stops one account using it twice; this
  // stops the same phone number or email getting it again on a second
  // account. eventClaims docs are only written once a redemption actually
  // lands (recordEventCodeClaims), so a member whose own first charge failed
  // and is retried finds only their own claims, or none.
  let eventClaimKeys = null;
  if (codeData.source === 'event') {
    eventClaimKeys = eventCodeClaimKeys(memberData);
    const claimsRef = db.collection('referralCodes').doc(referredByCode).collection('eventClaims');
    const claimSnaps = await Promise.all(eventClaimKeys.map((k) => claimsRef.doc(k).get()));
    const takenBy = claimSnaps.find((s) => s.exists && s.data().memberId !== memberId);
    if (takenBy) {
      console.warn(`resolveNewMemberReferralDiscount: event code ${referredByCode} was already redeemed by member ${takenBy.data().memberId} with the same phone or email — member ${memberId} flagged, no discount.`);
      return { referredByCode, decision: 'flagged', flagReason: 'event_code_already_redeemed', discountCents: 0, isMemberReferral: false, referrerId: null };
    }
  }

  // Self-referral check: only meaningful for member_referral codes, which
  // have an actual referring member (referrerId) with their own phone
  // number to compare against. Partner (apartment/agent) codes have no
  // referrer, so there's nothing to self-refer.
  if (isMemberReferral) {
    const referrerSnap = await db.collection('members').doc(codeData.referrerId).get();
    const referrerData = referrerSnap.data();
    if (referrerData) {
      const newPhone = memberData.phoneDigits || normalizePhoneDigits(memberData.phone);
      const referrerPhone = referrerData.phoneDigits || normalizePhoneDigits(referrerData.phone);
      if (newPhone && referrerPhone && newPhone === referrerPhone) {
        console.warn(`resolveNewMemberReferralDiscount: possible self-referral — member ${memberId} and referrer ${codeData.referrerId} share phone digits ${newPhone}. Flagged, no discount.`);
        return { referredByCode, decision: 'flagged', flagReason: 'possible_self_referral', discountCents: 0, isMemberReferral, referrerId: codeData.referrerId };
      }
    }
  }

  return {
    referredByCode, decision: 'approved', flagReason: null,
    // codeData.amountCents is the code's own entitlement (e.g. 2000 for the
    // $20 email-capture offer). Existing partner/member-referral codes never
    // wrote this field, so they fall back to the original flat $50 — no
    // backfill needed, no source-to-amount branch here. Callers cap this
    // against their own charge amount (currently: never more than 50% of
    // that one charge).
    discountCents: codeData.amountCents ?? 5000,
    isMemberReferral, referrerId: isMemberReferral ? codeData.referrerId : null,
    // Non-null only for event codes — tells both commit paths
    // (finalizeNewMemberReferralDiscount, runFirstPaymentReferralCredit)
    // to record this person's claim once the redemption lands.
    eventClaimKeys,
  };
}

// The per-person identities an event-code redemption is recorded under:
// the member's phone digits and lowercased email, each hashed so the
// eventClaims doc ids carry no raw contact details. Either one matching a
// claim held by a different member blocks the discount.
function eventCodeClaimKeys(memberData) {
  const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
  const phone = memberData?.phoneDigits || normalizePhoneDigits(memberData?.phone);
  const email = memberData?.emailNormalized || (typeof memberData?.email === 'string' ? memberData.email.trim().toLowerCase() : '');
  const keys = [];
  if (phone) keys.push(`phone_${hash(phone)}`);
  if (email) keys.push(`email_${hash(email)}`);
  return keys;
}

// Records an event-code redemption that just landed: one eventClaims doc per
// identity key (what resolveNewMemberReferralDiscount checks against), plus
// the code's own redemptionCount for the admin Referral Codes table. Both
// callers only reach this once per member — referralCreditChecked is claimed
// first — so the increment can't double-count a retry.
async function recordEventCodeClaims(code, memberId, claimKeys) {
  const codeRef = db.collection('referralCodes').doc(code);
  const batch = db.batch();
  claimKeys.forEach((k) => {
    batch.set(codeRef.collection('eventClaims').doc(k), { memberId, claimedAt: FieldValue.serverTimestamp() });
  });
  batch.set(codeRef, { redemptionCount: FieldValue.increment(1) }, { merge: true });
  await batch.commit();
}

// Post-charge commit for the pre-charge discount path (chargeCurrentMonthWalks,
// chargeSavedCard). The discount itself was already decided by
// resolveNewMemberReferralDiscount and subtracted from the charge BEFORE this
// runs — nothing here can undo that — so this only ever records what already
// happened and issues the referrer's own credit (member_referral codes only;
// the new member's own discount was already realized as the charge-time
// reduction, not a separate issuance here). The claim transaction below
// mirrors runFirstPaymentReferralCredit's, but happens here, post-charge,
// rather than pre-decision — the discount decision itself has to stay a
// repeatable, non-committing read (see resolveNewMemberReferralDiscount),
// since claiming it before a charge that might then fail would permanently
// strand a legitimate retry with no discount and no way to reclaim it.
//
// referralSubmissionId may be null (a discount decision with no code, or no
// submission on file) — every write below is skipped in that case, same as
// the 'none' decision.
//
// appliedDiscountCents is whatever the 50%-of-charge cap actually let
// through on this one charge — recorded for the redemption doc, nothing
// more. Any gap between the code's full entitlement and appliedDiscountCents
// is forfeited, not carried forward or credited later: the code's face
// value was always an upper bound on THIS charge, never a guarantee of the
// full amount eventually landing. There is deliberately no code here that
// issues the difference.
async function finalizeNewMemberReferralDiscount(stripe, memberId, referralSubmissionId, discount, appliedDiscountCents) {
  const billing = billingRef(memberId);
  let claimed;
  try {
    claimed = await db.runTransaction(async (tx) => {
      const snap = await tx.get(billing);
      if (snap.data()?.referralCreditChecked) return false;
      tx.set(billing, { referralCreditChecked: true }, { merge: true });
      return true;
    });
  } catch (e) {
    console.error(`finalizeNewMemberReferralDiscount: claim transaction failed for member ${memberId}:`, e.message);
    return;
  }
  if (!claimed) {
    // Extremely narrow race: some other path (stripeWebhook's invoice.paid,
    // in practice — chargeCurrentMonthWalks never produces an invoice.paid
    // event of its own, so this is not a realistic concern between the two
    // pre-charge callers) already recorded this member's first-payment
    // outcome between our pre-charge read and now. The discount already
    // applied to THIS charge can't be undone — logged for admin visibility,
    // not thrown, since the charge itself already succeeded correctly.
    console.warn(`finalizeNewMemberReferralDiscount: referral outcome for member ${memberId} was already recorded elsewhere — the $${(appliedDiscountCents / 100).toFixed(2)} discount already applied to this charge is not re-recorded.`);
    return;
  }

  if (discount.decision === 'none') return; // no code entered — nothing to record

  if (discount.decision === 'flagged') {
    if (referralSubmissionId) {
      await db.collection('referralCodes').doc(discount.referredByCode)
        .collection('redemptions').doc(referralSubmissionId)
        .set({ status: 'flagged_review', needsReview: true }, { merge: true });
    }
    // Also mirrored onto the new member's own billing doc, purely so the
    // admin Members table (which already subscribes to every member's
    // billing doc for the existing billing-status badge) can surface this
    // without a new query — see renderBillingBadge in admin/dashboard.html.
    await billing.set({ needsReview: true, needsReviewReason: discount.flagReason }, { merge: true });
    return;
  }

  let stage = 'code-bookkeeping';
  try {
    // redeemedByMemberId is written for every source, not just partner
    // codes — harmless bookkeeping for member_referral (never read back for
    // gating, since reuse is intended there), and it's what the
    // single-redemption check in resolveNewMemberReferralDiscount compares
    // against for apartment/agent.
    await db.collection('referralCodes').doc(discount.referredByCode)
      .set({ creditIssued: true, redeemedByMemberId: memberId }, { merge: true });
    if (referralSubmissionId) {
      await db.collection('referralCodes').doc(discount.referredByCode)
        .collection('redemptions').doc(referralSubmissionId)
        .set({ status: 'credit_applied', creditIssued: true, discountAppliedCents: appliedDiscountCents }, { merge: true });
    }
    if (discount.eventClaimKeys) {
      await recordEventCodeClaims(discount.referredByCode, memberId, discount.eventClaimKeys);
    }

    if (discount.isMemberReferral && discount.referrerId) {
      stage = 'referrer-credit';
      const referrerSnap = await db.collection('members').doc(discount.referrerId).get();
      const referrerData = referrerSnap.data();
      if (!referrerData) {
        // The new member's discount is already baked into the charge that
        // already succeeded — this throw deliberately stops short of
        // marking anything further done: a missing referrer is exactly the
        // "stuck case" an admin needs to see and resolve manually.
        throw new Error(`Referrer member ${discount.referrerId} not found — cannot issue their credit (new member ${memberId}'s discount was already applied at charge time).`);
      }
      // The referrer gets the same flat entitlement the new member's own
      // discount was resolved from (discount.discountCents) — not
      // appliedDiscountCents, which is only the portion the 50% cap let
      // through on this one charge.
      await issueReferralCredit(stripe, discount.referrerId, referrerData, discount.discountCents);
      await recordReferralCreditNotice(discount.referredByCode, discount.referrerId, referrerData, memberId, discount.discountCents);
    }
  } catch (e) {
    console.error(`finalizeNewMemberReferralDiscount: failed at stage '${stage}' for member ${memberId} (code ${discount.referredByCode}):`, e.message);
    await billing.set({
      creditIssuanceError: `[${stage}] ${e.message}`,
      creditIssuanceFailedAt: FieldValue.serverTimestamp(),
    }, { merge: true }).catch((writeErr) => {
      console.error(`finalizeNewMemberReferralDiscount: failed to record creditIssuanceError for member ${memberId}:`, writeErr.message);
    });
  }
}

// Runs once per member, on whichever payment genuinely lands first for
// them via stripeWebhook's invoice.paid — the ONLY remaining caller of this
// function. chargeCurrentMonthWalks and chargeSavedCard used to call this
// too, but now resolve+apply the new member's own discount pre-charge (see
// resolveNewMemberReferralDiscount / finalizeNewMemberReferralDiscount) and
// no longer need it. This function keeps the old post-charge-credit
// behavior intact for the one case that still needs it: a membership member
// whose signup lands with zero remaining walk days this month (no prorated
// remainder for chargeCurrentMonthWalks to charge at all — it skips
// entirely), so their real first payment is their subscription's own
// Stripe-generated invoice. Stripe has already finalized and paid that
// invoice by the time this webhook fires — there's no "before the charge"
// point available the way there is in the other two functions — so this
// member's credit arrives as a Stripe balance credit (or pendingReferralCredit
// for Travel-tier) applied toward their NEXT invoice, rather than a
// reduction of the invoice that triggered this call. invoiceAmountPaidCents
// (the Stripe invoice's own amount_paid, threaded from stripeWebhook) exists
// specifically so this path applies the SAME Math.floor(amount / 2) cap the
// other two pre-charge paths apply to their own first charge — capped
// against the invoice that made this their first payment, one rule
// everywhere, not an uncapped exception just because this path has no
// PaymentIntent of its own to reduce. Same forfeiture rule too: whatever the
// cap leaves unclaimed is gone, not carried to a later payment.
//
// The member's own private/billing.referralCreditChecked flag is BOTH the
// "is this genuinely the first payment" check and the idempotency guard
// against re-running this for a later payment (or a retried/duplicate
// delivery of whichever event triggered this call) — deliberately one
// mechanism, not two, and the SAME flag finalizeNewMemberReferralDiscount
// claims for the other two functions' pre-charge path — whichever path gets
// there first for a given member locks the other out. It's flipped true
// INSIDE the transaction that reads it, before any credit is actually
// issued, so a failure partway through issuance never causes an automatic
// retry on the member's next payment — that's intentional: this pass
// surfaces a stuck case clearly (console.error + a creditIssuanceError
// breadcrumb on the billing doc) for an admin to resolve manually, rather
// than risking a double-credit via automatic retry logic.
//
// For a Member-tier (membership) signup specifically, this is now the SOLE
// claimant of referralCreditChecked, not a fallback for the narrow
// zero-walk-days-remaining edge case it originally was. runChargeCurrentMonthWalks
// deliberately never resolves or applies the new-member discount at all
// (see that function's own comment) — the prorated remainder-of-month
// charge it makes can be too small for the 50% cap to preserve a full $50
// credit. So for every membership signup, not just the edge case, this
// function's invoice.paid-triggered pass against the subscription's first
// FULL-MONTH invoice is the only place that credit is ever decided and
// applied.
//
// Never throws — the caller runs this after its own success and must
// never have a referral-credit bug make that success look like a failure.
async function runFirstPaymentReferralCredit(stripe, memberId, invoiceAmountPaidCents) {
  const billing = billingRef(memberId);
  let proceed, billingData;
  try {
    ({ proceed, billingData } = await db.runTransaction(async (tx) => {
      const snap = await tx.get(billing);
      const data = snap.data() || {};
      if (data.referralCreditChecked) {
        return { proceed: false };
      }
      tx.set(billing, { referralCreditChecked: true }, { merge: true });
      return { proceed: true, billingData: data };
    }));
  } catch (e) {
    console.error(`runFirstPaymentReferralCredit: first-payment flag transaction failed for member ${memberId}:`, e.message);
    return;
  }

  // Not the first payment (flag was already set), or the first payment but
  // no referral code was ever entered — either way, nothing more to do.
  if (!proceed || !billingData.referredByCode) return;
  const referralSubmissionId = billingData.referralSubmissionId || null;

  let stage = 'lookup';
  try {
    const memberSnap = await db.collection('members').doc(memberId).get();
    const memberData = memberSnap.data();
    if (!memberData) {
      console.error(`runFirstPaymentReferralCredit: member ${memberId} not found — no credit issued.`);
      return;
    }

    const discount = await resolveNewMemberReferralDiscount(memberId, billingData, memberData);

    if (discount.decision === 'flagged') {
      stage = 'flagged';
      if (referralSubmissionId) {
        await db.collection('referralCodes').doc(discount.referredByCode)
          .collection('redemptions').doc(referralSubmissionId)
          .set({ status: 'flagged_review', needsReview: true }, { merge: true });
      }
      // Also mirrored onto the new member's own billing doc, purely so the
      // admin Members table (which already subscribes to every member's
      // billing doc for the existing billing-status badge) can surface this
      // without a new query — see renderBillingBadge in admin/dashboard.html.
      await billing.set({ needsReview: true, needsReviewReason: discount.flagReason }, { merge: true });
      return;
    }
    if (discount.decision !== 'approved') return; // 'none' — no valid code, nothing more to do

    // Same Math.floor(amount / 2) cap chargeCustomerCard/runChargeCurrentMonthWalks
    // apply to their own first charge, applied here against the invoice that
    // made this the member's first payment — one formula, no path-specific
    // exception. Anything the cap leaves unclaimed is forfeited, same as the
    // other two paths; skip the issuance entirely rather than call
    // issueReferralCredit with a $0 amount (it throws on that) if the cap
    // happens to zero it out.
    stage = 'new-member-credit';
    // invoiceAmountPaidCents comes from the invoice.paid webhook event —
    // trust nothing about its shape. An undefined/missing amount_paid would
    // otherwise propagate as Math.floor(undefined / 2) === NaN,
    // Math.min(x, NaN) === NaN, and NaN > 0 === false — silently skipping
    // the issuance while referralCreditChecked (already set above, by the
    // claim transaction) makes this member look fully handled forever.
    // Handled as its own early return, NOT a throw into the shared catch
    // below — that catch also covers the referrer-not-found and
    // issueReferralCredit-failure cases below, which stay Cloud-Functions-
    // log-only same as before. This specific failure is the one that gets
    // needsReview:true (see NEEDS_REVIEW_LABELS.credit_issuance_failed in
    // admin/dashboard.html) so it surfaces as a dashboard badge, not just a
    // log line — referralCreditChecked is already true by this point (see
    // above) and nothing else has been written yet (no Stripe call, no
    // referralCodes doc touch), so clearing it is the full, sufficient
    // manual recovery.
    if (!Number.isInteger(invoiceAmountPaidCents) || invoiceAmountPaidCents <= 0) {
      const msg = `invoiceAmountPaidCents must be a positive integer, got ${invoiceAmountPaidCents} for member ${memberId} — cannot compute the referral discount cap.`;
      console.error(`runFirstPaymentReferralCredit: ${msg}`);
      await billing.set({
        needsReview: true, needsReviewReason: 'credit_issuance_failed',
        creditIssuanceError: `[${stage}] ${msg}`,
        creditIssuanceFailedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return;
    }
    const cappedDiscountCents = Math.min(discount.discountCents, Math.floor(invoiceAmountPaidCents / 2));
    if (cappedDiscountCents > 0) {
      await issueReferralCredit(stripe, memberId, memberData, cappedDiscountCents);
    } else {
      // A legitimate $0 cap (an extremely small invoice) is NOT an error —
      // it's the rule working as designed — but it must be visibly
      // distinguishable from a normal successful issuance, not just a
      // silently-skipped call that looks identical to one in the logs.
      console.warn(`runFirstPaymentReferralCredit: cap zeroed out the discount for member ${memberId} — discount.discountCents=${discount.discountCents}, invoiceAmountPaidCents=${invoiceAmountPaidCents}. No credit issued; code still marked redeemed below.`);
    }

    if (discount.isMemberReferral && discount.referrerId) {
      stage = 'referrer-credit';
      const referrerSnap = await db.collection('members').doc(discount.referrerId).get();
      const referrerData = referrerSnap.data();
      if (!referrerData) {
        // The new member has already been credited above — this throw
        // deliberately stops short of marking creditIssued/credit_applied
        // (Step 6): half a payout going out is exactly the "stuck case" an
        // admin needs to see and resolve manually, not silently call done.
        throw new Error(`Referrer member ${discount.referrerId} not found — cannot issue their credit (new member ${memberId} was already credited).`);
      }
      await issueReferralCredit(stripe, discount.referrerId, referrerData, discount.discountCents);
      await recordReferralCreditNotice(discount.referredByCode, discount.referrerId, referrerData, memberId, discount.discountCents);
    }

    stage = 'bookkeeping';
    await db.collection('referralCodes').doc(discount.referredByCode).set({ creditIssued: true, redeemedByMemberId: memberId }, { merge: true });
    if (referralSubmissionId) {
      await db.collection('referralCodes').doc(discount.referredByCode)
        .collection('redemptions').doc(referralSubmissionId)
        .set({ status: 'credit_applied', creditIssued: true }, { merge: true });
    }
    if (discount.eventClaimKeys) {
      await recordEventCodeClaims(discount.referredByCode, memberId, discount.eventClaimKeys);
    }
  } catch (e) {
    // Deliberately does NOT set creditIssued/credit_applied — see the
    // function comment. The 'stage' value distinguishes "nothing happened
    // yet" from "the money already moved and only the bookkeeping failed"
    // — the latter needs an admin to reconcile Stripe/Firestore state by
    // hand, not re-run this (which would issue a second $50).
    console.error(`runFirstPaymentReferralCredit: failed at stage '${stage}' for member ${memberId}:`, e.message);
    await billing.set({
      creditIssuanceError: `[${stage}] ${e.message}`,
      creditIssuanceFailedAt: FieldValue.serverTimestamp(),
    }, { merge: true }).catch((writeErr) => {
      console.error(`runFirstPaymentReferralCredit: failed to record creditIssuanceError for member ${memberId}:`, writeErr.message);
    });
  }
}
// Exposed directly, same reasoning as runGenerateReferralCode/runGenerateWalkerPayout
// above — testable without needing a real, signed Stripe webhook delivery
// (stripeWebhook itself is the only other caller, gated behind
// stripe.webhooks.constructEvent's signature check, which can't be forged
// from a test script). Note this still makes a REAL Stripe API call
// (issueStripeBalanceCredit) if invoked with a live-mode stripeCustomerId —
// test against a disposable customer, not a real member's.
exports.runFirstPaymentReferralCredit = runFirstPaymentReferralCredit;

exports.stripeWebhook = onRequest({ secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RESEND_API_KEY] }, async (req, res) => {
  const stripe = stripeClient(STRIPE_SECRET_KEY.value());

  // Signature verification is the ONLY case that returns non-200 here — an
  // unverified request is rejected outright. Everything past this point
  // always returns 200: Stripe retries indefinitely (and eventually disables
  // the endpoint) on a non-2xx response, so a no-op — duplicate delivery,
  // an unresolvable customer, an internal error on a genuinely broken event
  // — must still look like success to Stripe. Retrying a no-op wouldn't fix
  // it anyway; it would just repeat the same outcome forever.
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.rawBody, req.get('stripe-signature'), STRIPE_WEBHOOK_SECRET.value());
  } catch (err) {
    console.error('stripeWebhook: signature verification failed:', err.message);
    res.status(400).send(`Webhook signature verification failed: ${err.message}`);
    return;
  }

  // Idempotency: Stripe redelivers events (its own retries, or plain
  // duplicate sends). create() throws if this event id was already
  // recorded, so a redelivery lands here and exits as a safe no-op.
  const eventRef = db.collection('stripe_webhook_events').doc(event.id);
  try {
    await eventRef.create({ type: event.type, receivedAt: FieldValue.serverTimestamp() });
  } catch (e) {
    res.status(200).send('Already processed');
    return;
  }

  try {
    if (event.type === 'invoice.payment_failed') {
      const invoice = event.data.object;
      const memberId = await findMemberIdByStripeCustomerId(stripe, invoice.customer);
      if (!memberId) {
        console.warn(`stripeWebhook: invoice.payment_failed for unresolvable customer ${invoice.customer} (event ${event.id})`);
      } else {
        // needsReview (not just billingStatus) is what onBillingNeedsReview
        // actually watches — without it this flag was invisible to admin
        // outside of manually opening the member's row in the dashboard.
        await billingRef(memberId).set({
          billingStatus: 'past_due',
          needsReview: true,
          needsReviewReason: 'renewal_payment_failed',
        }, { merge: true });
      }
    } else if (event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object;
      const memberId = await findMemberIdByStripeCustomerId(stripe, subscription.customer);
      if (!memberId) {
        console.warn(`stripeWebhook: customer.subscription.deleted for unresolvable customer ${subscription.customer} (event ${event.id})`);
      } else {
        const batch = db.batch();
        batch.set(db.collection('members').doc(memberId), { hasActiveSubscription: false }, { merge: true });
        batch.set(billingRef(memberId), { billingStatus: 'canceled' }, { merge: true });
        await batch.commit();
      }
    } else if (event.type === 'invoice.paid') {
      const invoice = event.data.object;
      const memberId = await findMemberIdByStripeCustomerId(stripe, invoice.customer);
      if (!memberId) {
        console.warn(`stripeWebhook: invoice.paid for unresolvable customer ${invoice.customer} (event ${event.id})`);
      } else {
        // Never throws — see runFirstPaymentReferralCredit. A referral-credit
        // bug must never turn a real, successful payment event into a
        // non-200 response (Stripe would just retry it forever).
        // amount_paid, not total/subtotal — the actual amount this invoice
        // charged, which is what the 50%-of-first-charge cap has to apply
        // against for this to match the other two paths' rule exactly.
        await runFirstPaymentReferralCredit(stripe, memberId, invoice.amount_paid);
      }
    } else if (event.type === 'payment_intent.succeeded') {
      // Only gift packages act on this event. It's what still delivers a gift
      // when the buyer closes the tab right after paying, before
      // confirmGiftPackage runs. Every other PaymentIntent is ignored.
      //
      // ⚠ DEPLOYMENT NOTE: this event has to be selected on the Stripe
      // Dashboard's webhook endpoint (Developers → Webhooks).
      const paymentIntent = event.data.object;
      const giftPackageId = paymentIntent.metadata?.giftPackageId;
      if (giftPackageId) await fulfillGiftPackage(giftPackageId, paymentIntent);
    }
    // Any other event type: the Stripe Dashboard endpoint is only configured
    // to send these four (see setup notes above), but ignore anything else
    // defensively rather than erroring.
  } catch (e) {
    // A genuine bug processing an already-recorded event. Logged for
    // investigation, but still 200 — see the comment above on why.
    console.error(`stripeWebhook: failed processing ${event.type} (${event.id}):`, e.message);
  }

  res.status(200).send('ok');
});

// ═══════════════════════════════════════════════════════════════════════════
// MESSAGING SYSTEM — unified member communication, July 2026
//
// Design (per business decision):
//   - Members never see any of this in the member portal — no in-app inbox.
//     They just get real emails and real texts, like they would from any
//     small business.
//   - Email: sent AND received through Alison's actual Google Workspace
//     inbox (not a separate transactional email service). The admin portal
//     reads/writes via the Gmail API, so replying in the portal sends from
//     her real address and shows up in her own Gmail normally too.
//   - SMS/MMS: one Twilio phone number, two jobs —
//       1. Automated walk-completion texts (photo + note), fully hands-off.
//       2. Two-way texting with members, visible in the admin portal.
//   - Everything — regardless of channel — lands in ONE unified thread per
//     member (`conversations/{memberId}/messages`), so admin has a single
//     place to see the whole relationship. This mirrors how purpose-built
//     boutique pet-sitting software (Time To Pet, Pet Sitter Plus) handles
//     client communication — not a custom invention.
//
// SETUP REQUIRED before any of this actually sends/receives anything —
// see TODO.md for the full checklist. Until secrets are configured, the
// functions below degrade gracefully: manual sends throw a clear error,
// and the automated walk-completion text logs what *would* have been sent
// (status: 'pending_credentials') instead of silently doing nothing.
// ═══════════════════════════════════════════════════════════════════════════

const { onDocumentUpdated, onDocumentCreated, onDocumentWritten } = require('firebase-functions/v2/firestore');

// Admin phone notifications for anything that happens on a submission (see
// "Admin phone notifications" above): a new client request, a meet & greet
// booked, moved, or canceled, and a booking charge that failed. One place for
// every way those can happen: the public forms, the portal, and each admin
// button. Named for the first of these; renaming a deployed trigger means
// deleting it and creating another.
exports.onMeetGreetChanged = onDocumentWritten('submissions/{id}', async (event) => {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  if (!after) return;

  let change = changeMessage(before, after, parseMeetGreetDateTime);
  if (change) {
    // Past meet & greets are skipped, so tidying up old requests stays quiet.
    const startsAt = meetGreetStartsAt(change.meetGreet.dateStr, change.meetGreet.slot);
    if (!startsAt || startsAt.getTime() <= Date.now()) change = null;
  }
  const isNew = !before && requestMessage(after, '', change);
  const paymentProblem = submissionPaymentMessage(before, after, '');
  if (!change && !isNew && !paymentProblem) return;

  // Portal requests can carry only the member's id.
  const memberId = after.memberId || after.clientId; // clientId: walker incident reports
  const name = after.ownerName || after.name || after.memberName
    || (memberId ? (await db.collection('members').doc(memberId).get()).data()?.name : '') || '';
  const send = (kind, { title, body }, view) => notifyAdminDevices(`${kind}:${event.id}`, {
    title, body, tag: `${kind}-${event.params.id}`, url: `/admin/dashboard#${view}`,
  }, 24 * 60 * 60);

  if (isNew) await send('request', requestMessage(after, name, change), 'requests');
  else if (change) await send('change', change, 'availability');
  if (paymentProblem) await send('payment', submissionPaymentMessage(before, after, name), 'requests');
});

// Set via:
//   firebase functions:secrets:set TWILIO_ACCOUNT_SID
//   firebase functions:secrets:set TWILIO_AUTH_TOKEN
//   firebase functions:secrets:set TWILIO_PHONE_NUMBER
const TWILIO_ACCOUNT_SID = defineSecret('TWILIO_ACCOUNT_SID');
const TWILIO_AUTH_TOKEN = defineSecret('TWILIO_AUTH_TOKEN');
const TWILIO_PHONE_NUMBER = defineSecret('TWILIO_PHONE_NUMBER');

// Set via:
//   firebase functions:secrets:set GOOGLE_CLIENT_ID
//   firebase functions:secrets:set GOOGLE_CLIENT_SECRET
// These come from the OAuth Client you create in Google Cloud Console
// (Internal user type, since this is Workspace-only — see TODO.md).
const GOOGLE_CLIENT_ID = defineSecret('GOOGLE_CLIENT_ID');
const GOOGLE_CLIENT_SECRET = defineSecret('GOOGLE_CLIENT_SECRET');

// Update the project region/ID here if either ever changes — these two
// URLs have to match EXACTLY what's configured in the Twilio phone number
// settings and the Google OAuth Client's "Authorized redirect URIs".
const FUNCTIONS_BASE_URL = 'https://us-central1-port-city-leash-club-827ab.cloudfunctions.net';
const GMAIL_REDIRECT_URI = `${FUNCTIONS_BASE_URL}/gmailAuthCallback`;
const TWILIO_WEBHOOK_URL = `${FUNCTIONS_BASE_URL}/twilioInboundWebhook`;

// The address members will see mail arrive from. Update if the real
// Workspace address ends up being something other than hello@.
const BUSINESS_EMAIL_ADDRESS = 'hello@portcityleashclub.com';
const BUSINESS_EMAIL_DISPLAY = `Port City Leash Club <${BUSINESS_EMAIL_ADDRESS}>`;
const BUSINESS_EMAIL_DOMAIN = 'portcityleashclub.com';

// ── Matching helpers ────────────────────────────────────────────────────
// Full-collection scans are intentional here, not an oversight — at
// dozens of members this costs nothing and needs no maintenance. If the
// business grows into the hundreds of members, switch these to indexed
// queries on `emailNormalized` / `phoneDigits` instead.

function normalizeEmail(email) {
  return (email || '').toLowerCase().trim();
}
function normalizePhoneDigits(phone) {
  return (phone || '').replace(/\D/g, '').replace(/^1/, '');
}
// Pulls the display name out of a raw "From" header, e.g. 'Jane Doe
// <jane@example.com>' -> 'Jane Doe'. Returns null for headers with no name
// portion (just a bare address). This is attacker-controlled input (it's
// whatever a stranger's email client put in From) — never render it
// unescaped.
function parseFromDisplayName(fromHeader) {
  const match = (fromHeader || '').match(/^"?([^"<]+)"?\s*<[^>]+>$/);
  return match ? match[1].trim() : null;
}
// Firestore doc IDs can't contain '/' and have to be non-empty — this
// gives every unrecognized email sender a stable, collision-safe pseudo-ID
// in the same `conversations` collection real members use, mirroring the
// unmatched_<digits> pattern twilioInboundWebhook already uses for texts.
function pseudoIdForEmail(email) {
  return `unmatched_${(email || 'unknown').toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
}

async function findMemberByEmail(email) {
  const target = normalizeEmail(email);
  if (!target) return null;
  const snap = await db.collection('members').get();
  const match = snap.docs.find(d => {
    const data = d.data();
    return (data.emailNormalized || normalizeEmail(data.email)) === target;
  });
  return match ? { id: match.id, ...match.data() } : null;
}

async function findMemberByPhone(phone) {
  const target = normalizePhoneDigits(phone);
  if (!target) return null;
  const snap = await db.collection('members').get();
  const match = snap.docs.find(d => {
    const data = d.data();
    return (data.phoneDigits || normalizePhoneDigits(data.phone)) === target;
  });
  return match ? { id: match.id, ...match.data() } : null;
}

// ── Unified conversation log ────────────────────────────────────────────
// `conversations/{memberId}` — one doc per member, holds the summary used
//   by the admin inbox list (last message preview, unread flag, etc).
// `conversations/{memberId}/messages/{messageId}` — every individual
//   message, either channel, either direction.
async function logConversationMessage(memberId, msg, displayOverride) {
  const memberSnap = await db.collection('members').doc(memberId).get();
  const member = memberSnap.exists ? memberSnap.data() : (displayOverride || {});

  const convoRef = db.collection('conversations').doc(memberId);
  const msgRef = convoRef.collection('messages').doc();

  await msgRef.set({
    channel: msg.channel,               // 'email' | 'sms'
    direction: msg.direction,           // 'inbound' | 'outbound'
    body: msg.body || '',
    subject: msg.subject || null,       // email only
    mediaUrl: msg.mediaUrl || null,     // sms/mms photo, or a walk photo
    sentBy: msg.sentBy || 'system',     // admin uid, 'system', 'member', or a raw phone/email for unmatched senders
    status: msg.status || 'sent',       // 'sent' | 'received' | 'failed' | 'pending_credentials' | 'unmatched'
    externalId: msg.externalId || null, // Gmail message id / Twilio SID — used to dedupe
    automated: !!msg.automated,
    createdAt: FieldValue.serverTimestamp(),
  });

  const convoUpdate = {
    memberId,
    memberName: member.name || null,
    memberEmail: member.email || null,
    memberPhone: member.phone || null,
    // True whenever `memberId` isn't a real members/{id} doc — covers both
    // the SMS unknown-number path and the email unmatched-sender path.
    // Self-correcting on every write, so linking (which deletes this doc
    // entirely) or a real member's own messages never need this touched
    // manually.
    unlinked: !memberSnap.exists,
    lastMessageAt: FieldValue.serverTimestamp(),
    lastMessagePreview: (msg.body || (msg.mediaUrl ? '📷 Photo' : '')).slice(0, 140),
    lastMessageChannel: msg.channel,
  };
  // A real inbound message needs attention; an outbound one from a human
  // (not the automated walk-update system) means admin has already seen
  // the thread. Leave the flag untouched for automated system sends.
  if (msg.direction === 'inbound') convoUpdate.unreadByAdmin = true;
  else if (msg.sentBy && msg.sentBy !== 'system') convoUpdate.unreadByAdmin = false;

  await convoRef.set(convoUpdate, { merge: true });
  return msgRef.id;
}

// ── Twilio (SMS/MMS) ─────────────────────────────────────────────────────
function twilioConfigured() {
  const sid = TWILIO_ACCOUNT_SID.value();
  return !!(sid && sid.startsWith('AC')); // real Twilio Account SIDs always start with AC
}
function twilioClient() {
  return require('twilio')(TWILIO_ACCOUNT_SID.value(), TWILIO_AUTH_TOKEN.value());
}

// A pet's name is free text (member/admin-entered) with no length limit
// enforced anywhere upstream — truncated defensively wherever it's
// interpolated into an SMS body next to a portal link, so an unusually
// long name can never push the message past the 160-character single-
// segment limit. Twilio silently bills a second segment for anything past
// that, on every send, forever — this is cheap insurance against that, not
// a cosmetic nicety.
function truncateForSms(name, maxLen) {
  if (!name || name.length <= maxLen) return name;
  return name.slice(0, maxLen - 1) + '…';
}

// ── Gmail (email) ────────────────────────────────────────────────────────
function gmailOAuthClient() {
  const { google } = require('googleapis');
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID.value(), GOOGLE_CLIENT_SECRET.value(), GMAIL_REDIRECT_URI);
}

async function getGmailClient() {
  const authDoc = await db.collection('system').doc('gmailAuth').get();
  if (!authDoc.exists || !authDoc.data().refreshToken) return null;
  const { google } = require('googleapis');
  const oauth2Client = gmailOAuthClient();
  oauth2Client.setCredentials({ refresh_token: authDoc.data().refreshToken });
  return google.gmail({ version: 'v1', auth: oauth2Client });
}

function extractPlainTextBody(message) {
  function walk(part) {
    if (!part) return null;
    if (part.mimeType === 'text/plain' && part.body?.data) {
      return Buffer.from(part.body.data, 'base64').toString('utf-8');
    }
    if (part.parts) {
      for (const p of part.parts) {
        const found = walk(p);
        if (found) return found;
      }
    }
    return null;
  }
  return walk(message.payload);
}

// RFC 2047 encoded-words for a header value.
//
// `Content-Type: charset="UTF-8"` below declares the encoding of the BODY
// only — RFC 5322 headers must be pure ASCII. Non-ASCII characters written
// straight into a header go out as raw UTF-8 bytes, which mail clients then
// read as Latin-1: an em dash arrives as "Ã¢Â€Â". Anything outside printable
// ASCII therefore has to be encoded here.
//
// Split into multiple encoded-words so no single one exceeds RFC 2047's
// 75-character limit, chunking by code point so a multi-byte character is
// never cut in half.
function encodeEmailHeader(value) {
  const v = String(value == null ? '' : value);
  if (/^[\x20-\x7E]*$/.test(v)) return v; // already safe, leave it readable
  const words = [];
  let buf = '';
  for (const ch of Array.from(v)) {
    const next = buf + ch;
    if (Buffer.from(next, 'utf8').toString('base64').length > 45 && buf) {
      words.push(buf);
      buf = ch;
    } else {
      buf = next;
    }
  }
  if (buf) words.push(buf);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

async function sendGmailMessage({ to, subject, body, threadId, inReplyTo, references, from, replyTo }) {
  const gmail = await getGmailClient();
  if (!gmail) {
    throw new HttpsError('failed-precondition', 'Gmail isn\'t connected yet — connect it from the admin portal first.');
  }
  const headers = [
    `To: ${to}`,
    // From is deliberately NOT passed through encodeEmailHeader: it carries an
    // address, and only the display-name part may be encoded. Both values used
    // today (BUSINESS_EMAIL_DISPLAY and the connected Gmail address) are ASCII.
    `From: ${from || BUSINESS_EMAIL_DISPLAY}`,
    `Subject: ${encodeEmailHeader(subject || '(no subject)')}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'MIME-Version: 1.0',
  ];
  // Callers must pass a bare, already-validated address (see
  // isPlainEmailAddress) — this goes straight into a raw header, so a CR/LF
  // from an untrusted form field would otherwise be header injection.
  if (replyTo) headers.push(`Reply-To: ${replyTo}`);
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);

  const rawMessage = headers.join('\r\n') + '\r\n\r\n' + body;
  const encoded = Buffer.from(rawMessage).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const result = await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw: encoded, threadId: threadId || undefined },
  });
  return result.data;
}

// ─────────────────────────────────────────────────────────────────────────
// 4. Generate the Google OAuth consent URL for connecting Gmail. Called
//    from the admin portal's "Connect Gmail" button.
// ─────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────
// deactivateWalker — offboarding (admin Walker Details → Deactivate).
// Disables the walker's Auth account and revokes their refresh tokens so
// they can't sign in again (an already-issued ID token still lives out its
// ≤1h), then marks both walker docs (friendly walkerId + Auth UID copy, see
// DATABASE_SCHEMA.md §walkers) status 'inactive'. Nothing is deleted: past
// walks, Care History, and payouts all key off the friendly doc, and
// generateWalkerPayout still works for any unpaid completed work.
// ─────────────────────────────────────────────────────────────────────────
exports.deactivateWalker = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const { walkerId } = request.data || {};
  if (!walkerId || typeof walkerId !== 'string') {
    throw new HttpsError('invalid-argument', 'walkerId is required.');
  }
  const ref = db.collection('walkers').doc(walkerId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Walker not found.');
  const uid = snap.data().uid || null;

  if (uid) {
    const { getAuth } = require('firebase-admin/auth');
    try {
      await getAuth().updateUser(uid, { disabled: true });
      await getAuth().revokeRefreshTokens(uid);
    } catch (e) {
      // No Auth user means there's no login to block; still mark inactive.
      if (e.code !== 'auth/user-not-found') throw e;
    }
  }

  const update = { status: 'inactive', deactivatedAt: FieldValue.serverTimestamp() };
  const batch = db.batch();
  batch.update(ref, update);
  if (uid && uid !== walkerId) {
    const uidRef = db.collection('walkers').doc(uid);
    if ((await uidRef.get()).exists) batch.update(uidRef, update);
  }
  await batch.commit();
  return { walkerId, authDisabled: !!uid };
});

// ─────────────────────────────────────────────────────────────────────────
// Onboarding email. Fires after a member is created (saveMember) or a
// one-time service is confirmed for a new customer (confirmServiceRequest).
// It welcomes them, confirms what they signed up for, and carries a
// set-password link so they can reach the portal — no temp password is ever
// relayed. Since 2026-11-15 the link is our own 7-day set-password link
// (createPasswordSetupLink) on portal-password-reset.html, which signs a
// member in afterward or sends a walker on to the walker sign-in.
//
// Defined here, after GOOGLE_CLIENT_ID/SECRET and BUSINESS_EMAIL_ADDRESS: the
// secrets array in the options object is read at module load, not call time,
// so this must sit below those definitions.
//
// Callers treat a failure here as a warning, never a rollback — a member or a
// paid booking must not be undone because an email didn't send.
// ─────────────────────────────────────────────────────────────────────────
const BUSINESS_PORTAL_ORIGIN = 'https://www.portcityleashclub.com';

// kind:'service' used to live here too (a plain-text Gmail send for a new
// one-time customer) — retired now that confirmServiceRequest calls
// sendBookingConfirmedEmail (below) for every confirmation, new account or
// not, via the portal-service-confirmed/walk-confirmed Resend templates.
exports.sendOnboardingEmail = onCall({
  secrets: [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, RESEND_API_KEY],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId, walkerUid, kind } = request.data || {};
  if (!['member', 'walker'].includes(kind)) {
    throw new HttpsError('invalid-argument', "kind must be 'member' or 'walker'.");
  }

  if (kind === 'walker') {
    if (!walkerUid) throw new HttpsError('invalid-argument', 'walkerUid is required for a walker email.');
    const wSnap = await db.collection('walkers').doc(walkerUid).get();
    const walker = wSnap.data();
    if (!walker) throw new HttpsError('not-found', 'Walker record not found.');
    const email = walker.email;
    if (!email) throw new HttpsError('failed-precondition', 'This recipient has no email on file.');
    const firstName = (walker.name || '').trim().split(/\s+/)[0] || 'there';
    const portalUrl = `${BUSINESS_PORTAL_ORIGIN}/walker`;

    // generatePasswordResetLink generates the link without sending it, so
    // the welcome text is ours (via Gmail) rather than Firebase's default
    // template. Walker onboarding stays on this Gmail path for now — see
    // the Phase 1 Resend build notes for why.
    //
    // ?welcome=1 rides along as part of continueUrl (Firebase forwards the
    // whole `url` value verbatim) so portal-password-reset.html — the
    // page every emailed action link lands on, Action URL being
    // project-wide — can tell a first-time link from a genuine reset and
    // show "set your password" copy instead of "reset password" copy.
    //
    // Since 2026-11-15 the link is our own 7-day one (createPasswordSetupLink)
    // instead of Firebase's hour-long link; the page sends walkers on to the
    // walker sign-in afterward.
    const link = await createPasswordSetupLink(walkerUid, { purpose: 'welcome', role: 'walker' });

    const subject = `Welcome to the team, ${firstName}`;
    const lines = [
      `Hi ${firstName},`, '',
      `Welcome to the Port City Leash Club team. Your walker account is all set up, and we're glad to have you.`, '',
      `Your account is ready in the walker portal. Log in to find:`, '',
      `  - Your upcoming walks`,
      `  - Your weekly schedule`,
      `  - Your earnings`, '',
      `Set your password to get in:`, '',
      link, '',
      `Link expired? Head to ${portalUrl} and choose "Forgot password?" for a new one.`, '',
      `Questions? Just reply to this email or reach us at ${BUSINESS_EMAIL_ADDRESS}.`, '',
      `The Port City Leash Club team`,
    ];
    await sendGmailMessage({ to: email, subject, body: lines.join('\n') });
    return { success: true, sentTo: email };
  }

  // kind === 'member'
  if (!memberId) throw new HttpsError('invalid-argument', 'memberId is required.');
  const memberSnap = await db.collection('members').doc(memberId).get();
  const member = memberSnap.data();
  if (!member) throw new HttpsError('not-found', 'Member record not found.');
  const email = member.email;
  if (!email) throw new HttpsError('failed-precondition', 'This recipient has no email on file.');

  const firstName = (member.name || '').trim().split(/\s+/)[0] || 'there';
  const dogNames = (Array.isArray(member.dogs) ? member.dogs.map((d) => d && d.name).filter(Boolean) : []);

  // Same weekday order updateWalkSchedule already canonicalizes
  // defaultWalkDays into — sorted again here defensively rather than
  // trusted, since this reads whatever the Convert-to-Member form wrote.
  const orderedDays = VALID_WALK_DAYS.filter((d) => (member.defaultWalkDays || []).includes(d));
  const frequency = orderedDays.length
    ? orderedDays.map((d) => d[0].toUpperCase() + d.slice(1)).join(', ')
    : null;

  // Earliest scheduled walk, if any exist yet. Single equality query +
  // in-memory min, same pattern as updateWalkSchedule/submitVacationHold —
  // deliberately not an orderBy() query, which would need a composite index
  // this collection doesn't have.
  let firstWalkDateStr = null;
  try {
    const walksSnap = await db.collection('walks').where('memberId', '==', memberId).get();
    let earliest = null;
    walksSnap.forEach((snap) => {
      const d = snap.data().date?.toDate?.();
      if (d && (!earliest || d < earliest)) earliest = d;
    });
    if (earliest) firstWalkDateStr = isoDateStr(earliest);
  } catch (e) {
    console.error(`sendOnboardingEmail: failed to look up first walk date for member ${memberId}:`, e.message);
  }

  // Our own 7-day link (createPasswordSetupLink); signs them in to the dashboard.
  const portalSetupLink = await createPasswordSetupLink(memberId, { purpose: 'welcome' });

  const result = await sendEmail({
    to: email,
    template: 'member-welcome',
    data: {
      firstName,
      dogNames,
      tier: member.tier || null,
      frequency,
      firstWalkDateStr,
      portalSetupLink,
    },
    idempotencyKey: `member-welcome:${memberId}`,
  });
  if (!result.ok) {
    throw new HttpsError('internal', `Welcome email failed to send: ${result.error}`);
  }
  return { success: true, sentTo: email };
});

// ─────────────────────────────────────────────────────────────────────────
// Meet & greet gate + account creation, server-enforced. Replaces the
// account-creation portions of saveMember() (admin/dashboard.html, for
// membership_request) and of confirmServiceRequest()'s new-account branch
// (for a net-new, public-form service_request) — the only two submission
// types that can still be missing a memberId at this point:
//
//   - overnight_request is rejected outright. There is no public form for
//     it; every overnight_request is created by an already-authenticated
//     existing member (portal-request-extras.html sets memberId at create
//     time), so there is never an account to create for one.
//   - A service_request that already carries a memberId (same reason: the
//     authenticated portal path sets it at create time) is rejected too —
//     that submitter already has an account and portal access.
//
// meetGreetCompleted is a required boolean, not an assumption — the same
// affirmative gate the old client-side checkbox provided, now checked here
// instead of only in the admin's browser. Combined with members/{id}'s
// create rule denying direct client writes (firestore.rules), this
// function becomes the ONLY path that can create a member account, and it
// refuses to run it without that flag. meetGreetCompletedAt is stamped in
// this same call, not read back from an earlier write — there is no
// separate "mark meet & greet complete" step for these two types.
//
// Deliberately does nothing beyond account creation: no Stripe
// subscription, no walk generation, no charge. Those now wait for a card
// on file, added later in the portal — see the payment model note at the
// top of this file, due for a rewrite once that lands.
//
// status: 'account_created' is a new, earlier state than 'confirmed' —
// 'confirmed' now means "card on file AND dates confirmed", set by the
// still-to-build finalize step, not by this function. Dashboard queries
// that currently treat "no memberId and not declined" as the unresolved
// queue will need a matching update when that lands; not done here.
// ─────────────────────────────────────────────────────────────────────────
exports.completeMeetGreetAndCreateAccount = onCall({
  // STRIPE_SECRET_KEY: this calls finalizeSubmissionIfReady, which can reach
  // Stripe. Unreachable today (a brand-new account never has a card, so
  // finalize stops at no_card_on_file), bound anyway so it can't become the
  // same silent missing-secret failure confirmCardOnFile had.
  secrets: [RESEND_API_KEY, STRIPE_SECRET_KEY],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId, meetGreetCompleted, overrides } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');
  if (meetGreetCompleted !== true) {
    throw new HttpsError('failed-precondition', 'Confirm the meet & greet happened before creating the account.');
  }

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  if (sub.type === 'overnight_request') {
    throw new HttpsError('failed-precondition', 'overnight_request only ever comes from an existing member — there is no account to create.');
  }
  if (!['membership_request', 'service_request'].includes(sub.type)) {
    throw new HttpsError('failed-precondition', `Meet & greet account creation doesn't apply to type "${sub.type}".`);
  }
  if (sub.memberId) {
    throw new HttpsError('failed-precondition', 'This submission already has an account.');
  }
  if (sub.status === 'declined') {
    throw new HttpsError('failed-precondition', 'This request was declined.');
  }
  if (!sub.email) {
    throw new HttpsError('failed-precondition', 'This submission has no email on file.');
  }

  const isMembership = sub.type === 'membership_request';
  const ov = overrides || {};
  if (isMembership && !ov.tier) {
    throw new HttpsError('invalid-argument', 'overrides.tier is required for a membership account.');
  }

  const { getAuth } = require('firebase-admin/auth');
  const authAdmin = getAuth();

  // Never shown or typed anywhere — the portal-access email below is the
  // only way in, via a set-password link. Same posture as saveMember()'s
  // randomAccountPassword() and confirmServiceRequest's randomPw.
  let uid;
  try {
    const userRecord = await authAdmin.createUser({
      email: sub.email,
      emailVerified: false,
      password: 'PCLC-' + crypto.randomUUID(),
    });
    uid = userRecord.uid;
  } catch (e) {
    if (e.code === 'auth/email-already-exists') {
      throw new HttpsError('already-exists', 'An account with this email already exists.');
    }
    throw new HttpsError('internal', `Couldn't create the account: ${e.message}`);
  }

  const emailNormalized = sub.email.toLowerCase();
  const phoneDigits = (ov.phone || sub.phone || '').replace(/\D/g, '').replace(/^1/, '');

  // Membership: admin-editable at this step, same fields saveMember()'s
  // modal collects today (tier/zone/walker/schedule aren't on the
  // submission at all — the public form never asks for them). Service:
  // pass-through from the submission, same as confirmServiceRequest's
  // new-account branch — Travel tier, no recurring schedule.
  const memberDoc = isMembership
    ? {
        name: ov.name || sub.ownerName || '',
        email: sub.email,
        phone: ov.phone || sub.phone || '',
        tier: ov.tier,
        address: ov.address || sub.address || '',
        accessNotes: ov.accessNotes || '',
        zone: ov.zone || '',
        defaultWalkDays: Array.isArray(ov.defaultWalkDays) ? ov.defaultWalkDays.map((d) => String(d).toLowerCase()) : [],
        defaultTimeSlot: ov.defaultTimeSlot || null,
        dogs: ov.dogs || sub.dogs || [],
        assignedWalkerId: ov.assignedWalkerId || '',
        walksThisMonth: 0,
        status: 'active',
        attribution: sub.attribution || null,
        // ownerNotes: membership-request.html has no general free-text field
        // (unlike service-request.html's Care Notes), so there's nothing to
        // seed here — stays blank until the member or admin writes one.
        // internalNotes: always starts blank; staff-authored only, never
        // seeded from anything the customer submitted.
        ownerNotes: '',
        internalNotes: '',
      }
    : {
        name: sub.ownerName || '',
        email: sub.email,
        phone: sub.phone || '',
        tier: 'Travel',
        address: sub.address || '',
        dogs: sub.dogs || [],
        walksThisMonth: 0,
        status: 'active',
        attribution: sub.attribution || null,
        // The general Care Notes box on service-request.html — account-level,
        // deliberately separate from each dog's own per-pet notes field
        // (dogs[].notes, already carried through via sub.dogs above and
        // never touched here). Seeded once at creation, editable afterward
        // by the member or admin — not a frozen copy of the submission.
        ownerNotes: sub.notes || '',
        internalNotes: '',
      };

  await db.collection('members').doc(uid).set({
    ...memberDoc,
    uid,
    emailNormalized,
    phoneDigits,
    createdAt: FieldValue.serverTimestamp(),
  });

  // Referral intake — the half of linkServiceRequestBilling's job that
  // isn't stripeCustomerId (that field no longer lives on submissions once
  // card capture moves to the portal, and this function never reads it).
  // merge:true so this never clobbers a billing doc that
  // createMembershipSubscription or issueReferralCredit populate later.
  // One code per member, structurally: uid was just created above, so this
  // read is almost always empty in practice, but the guard is here rather
  // than assumed so a second code can never silently overwrite a first.
  //
  // friends_family is the one source type that can't use this simple
  // unconditional attach — see claimFriendsFamilyRedemption. This is the
  // actual redemption moment (the account now exists; validateReferralCode's
  // earlier check at signup was only ever advisory, since it can't reserve a
  // slot), so it's the one place that atomically enforces maxRedemptions.
  let friendsFamilyRedemption = null;
  if (sub.referredByCode) {
    const codeSnapForType = await db.collection('referralCodes').doc(sub.referredByCode).get();
    if (codeSnapForType.exists && codeSnapForType.data().source === 'friends_family') {
      friendsFamilyRedemption = await claimFriendsFamilyRedemption(sub.referredByCode, uid, { redeemedVia: 'self_service', submissionId });
    } else if (!codeSnapForType.exists && await findGiftPackageByCode(sub.referredByCode)) {
      // A gift code from the promo/referral box: put the gift on the new
      // account. Never fatal, since the account itself is the point here, and
      // admin can still apply the code from the member record.
      await redeemGiftPackageForMember(sub.referredByCode, uid).catch((e) => {
        console.error(`completeMeetGreetAndCreateAccount: couldn't apply gift code for ${uid}:`, e.message);
      });
    } else {
      const billingSnapForReferral = await billingRef(uid).get();
      if (!billingSnapForReferral.data()?.referredByCode) {
        await billingRef(uid).set({
          referredByCode: sub.referredByCode,
          referralSubmissionId: submissionId,
        }, { merge: true });
      }
    }
  }

  await subRef.set({
    memberId: uid,
    status: 'account_created',
    read: true,
    meetGreetCompletedAt: FieldValue.serverTimestamp(),
    accountCreatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  // Portal-access email — memberships only. A membership has no dates step,
  // so this is the moment its owner learns how to get in and add a card. A
  // thrown failure here is a real problem (the account exists with no way
  // for its owner to discover it yet) but never unwinds the account itself
  // — same "warn, don't roll back" contract as sendOnboardingEmail.
  //
  // A walk or pet sitting request sends nothing here (since 2026-11-13).
  // Admin usually confirms its dates right after, and two emails seconds
  // apart, each with its own card button, confused new clients. Their one
  // email is the booking confirmation, which carries the set-password link
  // for anyone who hasn't signed in yet (portalSetupForMember).
  let emailResult = { ok: true, error: null };
  if (isMembership) {
    // Our own 7-day link (see createPasswordSetupLink). After setting a
    // password they're signed in and land on Add Card.
    const portalSetupLink = await createPasswordSetupLink(uid, { purpose: 'welcome', next: '/portal-account?addCard=1' });
    const petNames = (memberDoc.dogs || []).map((d) => d && d.name).filter(Boolean);
    const firstName = (memberDoc.name || '').trim().split(/\s+/)[0] || 'there';
    const orderedDays = VALID_WALK_DAYS.filter((d) => memberDoc.defaultWalkDays.includes(d));
    emailResult = await sendEmail({
      to: sub.email,
      template: 'portal-access',
      data: {
        firstName,
        petNames,
        kind: 'membership',
        tier: memberDoc.tier,
        frequency: orderedDays.length ? orderedDays.map((d) => d[0].toUpperCase() + d.slice(1)).join(', ') : null,
        portalSetupLink,
      },
      idempotencyKey: `portal-access:${uid}`,
    });
  }

  // A brand-new membership account never has a card yet, so this can't
  // actually start billing here — but it's what flags admin about the
  // wait instead of leaving it silent until the member happens to add one
  // (see finalizeSubmissionIfReady's isMembership branch, which is the
  // only place that write happens). service_request skips this: it has no
  // dates yet (datesConfirmedAt is only set later, at markDatesConfirmed),
  // so finalizeSubmissionIfReady would just no-op for it here.
  if (isMembership) {
    await finalizeSubmissionIfReady(submissionId);
  }

  return {
    success: true,
    memberId: uid,
    emailSent: emailResult.ok,
    emailError: emailResult.error || null,
    // false for a walk or pet sitting request: its welcome goes out with
    // the booking confirmation instead (dashboard toast wording).
    welcomeEmailSentNow: isMembership,
    ...(friendsFamilyRedemption ? { friendsFamilyRedemption } : {}),
  };
});

// Atomic "reject, not flag" redemption gate for a friends_family code — the
// one code type where going over the admin-set cap must never silently
// grant the discount anyway (contrast resolveNewMemberReferralDiscount's
// single-use-code handling, which lets the signup proceed and just flags it
// for review — every OTHER code type still gets that treatment; this one
// deliberately doesn't).
//
// A Firestore transaction, not a bare FieldValue.increment: incrementing
// unconditionally would apply the +1 even at/past the cap — only a
// read-then-conditionally-write can actually ENFORCE maxRedemptions as a
// real ceiling rather than just a display number that drifts past its own
// limit. Same reasoning as every other "claim once" transaction already in
// this file (getOrCreateMemberReferralCode, finalizeNewMemberReferralDiscount,
// runFirstPaymentReferralCredit).
//
// Never throws — called from completeMeetGreetAndCreateAccount AFTER the
// Auth user already exists, so a hard failure here can't unwind account
// creation without leaving an orphaned Auth user with no member doc (the
// exact class of stuck state runDeclineRequestOrphanCleanup exists to avoid
// elsewhere). validateReferralCode's earlier signup-time check already
// rejects an exhausted code in the common case; this transaction exists for
// the narrow remaining race — the code was still under cap when the visitor
// submitted, but ran out before admin got to this meet & greet, hours or
// days later. In that rare case the member is still created normally, just
// without the Friends & Family rate — logged clearly and returned to the
// caller (not silently dropped, but also not a needsReview flag, since
// there is nothing here for an admin to reconcile: no discount was ever
// granted, so there's nothing to undo).
// meta.redeemedVia distinguishes a self-service claim (signup-time, via
// completeMeetGreetAndCreateAccount) from an admin-applied one
// (applyReferralCodeToMember) in the redemptions subcollection below —
// nothing about the validation/atomicity above changes based on which
// caller this is; it's purely a record-keeping tag for whoever reads the
// redemption doc later. submissionId is only ever set on the self-service
// path (there's no submission behind an admin-applied redemption);
// adminUid is only ever set on the admin path.
async function claimFriendsFamilyRedemption(codeId, memberId, meta = {}) {
  const { redeemedVia = 'self_service', submissionId = null, adminUid = null } = meta;
  const codeRef = db.collection('referralCodes').doc(codeId);
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(codeRef);
      const data = snap.data();
      if (!data || data.status !== 'active' || isReferralCodeExpired(data)) {
        return { claimed: false, reason: 'code_inactive' };
      }
      const max = Number.isInteger(data.maxRedemptions) ? data.maxRedemptions : 0;
      const count = Number.isInteger(data.redemptionCount) ? data.redemptionCount : 0;
      if (count >= max) {
        return { claimed: false, reason: 'redemption_limit_reached' };
      }
      tx.set(codeRef, { redemptionCount: count + 1 }, { merge: true });
      tx.set(billingRef(memberId), {
        referredByCode: codeId,
        referralSubmissionId: submissionId,
        travelDiscountPercent: data.discountPercent,
        // Explicit on-switch at claim time — see chargeCustomerCard's guard
        // for why this can't be left implicit: every read site treats a
        // missing travelDiscountActive as OFF, so a freshly claimed code
        // must set it to true here or the discount would never apply to
        // anyone. setFriendsFamilyDiscountActive is the only other writer.
        travelDiscountActive: true,
      }, { merge: true });
      // One redemption doc per member (keyed by memberId, not an auto-id) —
      // matches the "one code per person" model this code type already
      // enforces via maxRedemptions; a member can't redeem the same code
      // twice anyway, so there's nothing a second doc would ever need to
      // capture.
      tx.set(codeRef.collection('redemptions').doc(memberId), {
        memberId, redeemedVia, submissionId, adminUid,
        redeemedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { claimed: true, discountPercent: data.discountPercent };
    });
  } catch (e) {
    console.error(`claimFriendsFamilyRedemption: transaction failed for code ${codeId}, member ${memberId}:`, e.message);
    return { claimed: false, reason: 'error' };
  }
}

// Admin-side counterpart to the self-service claim above — for a member who
// qualifies for a Friends & Family (or, later, a member/partner referral)
// discount but never entered a code at signup. Currently only handles
// friends_family; any other code source is refused with a clear message
// rather than silently mis-applying claimFriendsFamilyRedemption's
// friends_family-shaped write to a code that isn't one (a member_referral/
// apartment/agent code has no discountPercent, so that write would silently
// set travelDiscountPercent: undefined).
//
// The double-redemption guard below is deliberately checked here, before
// ever reaching claimFriendsFamilyRedemption — that function only guards
// the CODE side (maxRedemptions); it has no concept of "this member already
// has a different discount/credit on file" since its only other caller
// (completeMeetGreetAndCreateAccount) always runs against a brand-new
// member with an empty billing doc.
exports.applyReferralCodeToMember = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId, code } = request.data || {};
  if (!memberId || typeof code !== 'string' || !code.trim()) {
    throw new HttpsError('invalid-argument', 'memberId and code are required.');
  }
  const codeId = code.trim();

  const memberSnap = await db.collection('members').doc(memberId).get();
  if (!memberSnap.exists) throw new HttpsError('not-found', 'Member not found.');

  const billingSnap = await billingRef(memberId).get();
  const billingData = billingSnap.data() || {};
  if (billingData.travelDiscountPercent > 0) {
    throw new HttpsError('failed-precondition', 'This member already has a Friends & Family discount on file — refusing to stack a second one.');
  }
  if (billingData.pendingReferralCredit > 0) {
    throw new HttpsError('failed-precondition', 'This member already has an unconsumed referral credit on file — refusing to stack a second one.');
  }

  const codeSnap = await db.collection('referralCodes').doc(codeId).get();
  if (!codeSnap.exists || codeSnap.data().status !== 'active') {
    throw new HttpsError('failed-precondition', 'This code is not active.');
  }
  const codeData = codeSnap.data();
  if (isReferralCodeExpired(codeData)) {
    throw new HttpsError('failed-precondition', 'This code has expired.');
  }
  if (codeData.source !== 'friends_family') {
    throw new HttpsError('failed-precondition', `Applying a "${codeData.source}" code isn't supported by this tool yet — only Friends & Family codes can be admin-applied right now.`);
  }

  const result = await claimFriendsFamilyRedemption(codeId, memberId, { redeemedVia: 'admin', adminUid: request.auth.uid });
  if (!result.claimed) {
    throw new HttpsError('failed-precondition', `Couldn't apply this code: ${result.reason}.`);
  }
  return { success: true, discountPercent: result.discountPercent };
});

// Admin-side fix for a request whose customer has a referral code but didn't
// enter it on the form (a membership, service, or overnight request). Writes
// the code onto the submission, the same field the public form would have
// set, so everything downstream treats it identically:
//  - no account yet: completeMeetGreetAndCreateAccount copies it onto the
//    new member's billing doc (and claims a Friends & Family slot).
//  - account already exists: it's copied onto billing here, the same way,
//    as long as the member has no code yet and hasn't made a first payment
//    (referralCreditChecked) — after that the one-time discount is already
//    decided and adding a code would do nothing.
// The discount itself is still applied at charge time (computeChargeCredits).
exports.applyReferralCodeToRequest = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId, code } = request.data || {};
  if (!submissionId || typeof code !== 'string' || !code.trim()) {
    throw new HttpsError('invalid-argument', 'submissionId and code are required.');
  }
  const codeId = code.trim().toUpperCase();

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  if (!subSnap.exists) throw new HttpsError('not-found', 'Request not found.');
  const sub = subSnap.data();
  if (!['membership_request', 'service_request', 'overnight_request'].includes(sub.type)) {
    throw new HttpsError('failed-precondition', 'Referral codes only apply to membership and pet sitting requests.');
  }
  if (sub.status === 'declined') {
    throw new HttpsError('failed-precondition', 'This request was declined.');
  }
  if (sub.referredByCode) {
    throw new HttpsError('failed-precondition', `This request already has code ${sub.referredByCode}.`);
  }

  const codeSnap = await db.collection('referralCodes').doc(codeId).get();
  if (!codeSnap.exists) throw new HttpsError('not-found', `No code "${codeId}" found.`);
  const codeData = codeSnap.data();
  if (codeData.status !== 'active') throw new HttpsError('failed-precondition', 'This code is not active.');
  if (isReferralCodeExpired(codeData)) throw new HttpsError('failed-precondition', 'This code has expired.');
  const isFriendsFamily = codeData.source === 'friends_family';
  if (isFriendsFamily) {
    const max = Number.isInteger(codeData.maxRedemptions) ? codeData.maxRedemptions : 0;
    const count = Number.isInteger(codeData.redemptionCount) ? codeData.redemptionCount : 0;
    if (count >= max) throw new HttpsError('failed-precondition', 'This code has already reached its redemption limit.');
  }

  // Account already exists: attach to billing now, since the account-
  // creation step that would normally copy it has already run.
  const memberId = sub.memberId || null;
  if (memberId) {
    const billingData = (await billingRef(memberId).get()).data() || {};
    if (billingData.referredByCode) {
      throw new HttpsError('failed-precondition', `This member already has code ${billingData.referredByCode} on their account.`);
    }
    if (isFriendsFamily) {
      if (billingData.travelDiscountPercent > 0 || billingData.pendingReferralCredit > 0) {
        throw new HttpsError('failed-precondition', 'This member already has a discount or credit on file — refusing to stack a second one.');
      }
      const result = await claimFriendsFamilyRedemption(codeId, memberId, { redeemedVia: 'admin', submissionId, adminUid: request.auth.uid });
      if (!result.claimed) throw new HttpsError('failed-precondition', `Couldn't apply this code: ${result.reason}.`);
    } else {
      if (billingData.referralCreditChecked) {
        throw new HttpsError('failed-precondition', "This member has already made their first payment, so a new-client code can't apply anymore.");
      }
      await billingRef(memberId).set({ referredByCode: codeId, referralSubmissionId: submissionId }, { merge: true });
    }
  }

  await subRef.set({
    referredByCode: codeId,
    referralCodeAddedByAdmin: true,
    referralCodeAddedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  // Friends & Family writes its own redemption doc (keyed by member) when
  // the slot is claimed; every other code gets the same tracking row a
  // form-entered code gets.
  if (!isFriendsFamily) await recordSubmissionReferralRedemption(codeId, submissionId, sub);

  return {
    success: true,
    code: codeId,
    attachedToAccount: !!memberId,
    source: codeData.source || null,
    amountCents: isFriendsFamily ? null : (codeData.amountCents ?? 5000),
    discountPercent: isFriendsFamily ? (codeData.discountPercent || null) : null,
  };
});

// ─────────────────────────────────────────────────────────────────────────
// SECTION 1 — structure only. runServiceOrOvernightBookingDoc and
// runServiceOrOvernightCharge implement the four charge branches ported
// from confirmServiceRequest/confirmOvernight (admin/dashboard.html):
//   (a) service_request, walk            -> walks/{id} doc, charged immediately
//   (b) service_request, drop-in-visit   -> overnights/{id} doc, charge deferred 24h (cron)
//   (c) service_request, overnight-stay  -> overnights/{id} doc, charge deferred 24h (cron)
//       (the public form's overnight stay. It used to get NO doc at all —
//       fixed 2026-09-22 — and was charged immediately until 2026-09-27,
//       which failed for every new client without a card yet and was
//       never retried once they added one. See the comment inside
//       runServiceOrOvernightBookingDoc.)
//   (d) overnight_request (any service)  -> overnights/{id} doc, charge deferred 24h (cron)
// Pricing itself is NOT re-derived here — amountInDollars/visitSchedule
// arrive via `reviewed`, already computed client-side by the admin's
// review UI (calculateServiceTotal/computeDropInVisitTotal in pricing.js),
// exactly as confirmServiceRequest/confirmOvernight already trust today.
// This is the same trust boundary chargeSavedCard already has (admin-
// supplied amountInDollars), not a new one.
// ─────────────────────────────────────────────────────────────────────────

// Server port of admin/dashboard.html's serviceChargeDescription — same
// receipt-text logic (display name + dog name(s) when known), needed here
// because the immediate-charge branches below build the Stripe description
// themselves now, instead of the client doing it before calling
// chargeSavedCard.
function serviceChargeDescription(serviceKeyRaw, sub, servicePrices, resolveKey) {
  const info = servicePrices[resolveKey(serviceKeyRaw)];
  const label = info ? info.name : 'Service';
  const dogs = (Array.isArray(sub?.dogs) ? sub.dogs.map((d) => d && d.name).filter(Boolean) : [])
    .concat(sub?.dogName ? [sub.dogName] : [])
    .filter((n, i, a) => a.indexOf(n) === i);
  const who = dogs.length ? ` (${dogs.join(', ')})` : '';
  return `Port City Leash Club - ${label}${who}`;
}

// Builds the per-visit tracking array written onto a new overnights doc —
// one entry per individually-completable visit, so a 3-day/3-visit
// reservation produces 9 trackable entries instead of one reservation-wide
// completion. `id` is a real Firestore auto-ID (minted via .doc().id, never
// written) rather than an array index, since index-based identity breaks
// the moment any visit is ever removed/reordered and a read-modify-write
// (see completeVisit in walker/dashboard.html) needs a stable key to find
// the right entry again.
//
// Deliberately does NOT touch payout: this array is walker-facing
// scheduling/completion state, entirely separate from
// calculateOvernightPayout (walker-pricing.js), which keeps reading
// visitSchedule's `visits` counts and the reservation-level `payout` stamp
// exactly as it always has. See isCheckin's own comment above for why
// visitSchedule itself now reaches this function for BOTH submission types.
function generateOvernightVisits(reviewed, isCheckin) {
  const mintVisitId = () => db.collection('overnights').doc().id;

  if (isCheckin) {
    const schedule = Array.isArray(reviewed.visitSchedule) ? reviewed.visitSchedule : [];
    return schedule.flatMap((day) => {
      const count = day.visits || 0;
      // slots always arrives with length === visits from the admin editor
      // (updateVisitScheduleCount keeps them in lockstep) — this fallback is
      // defense against a malformed/missing slots array only, not an
      // expected path.
      const slots = Array.isArray(day.slots) && day.slots.length === count
        ? day.slots
        : Array(count).fill('midday');
      return slots.map((slot) => ({
        id: mintVisitId(),
        date: day.date,
        slot,
        status: 'expected',
        completedAt: null,
        note: '',
        photoUrls: [],
        walkerId: '',
        walkerName: '',
      }));
    });
  }

  // True overnight stay — flat $140/night to the member, $85/night to the
  // walker (a composite that already bakes in a mid-day check-in — see
  // WALKER_RATES.overnight's own comment in walker-pricing.js). Visits here
  // are OPERATIONAL TRACKING ONLY: they never feed calculateServiceTotal
  // (member price) or calculateOvernightPayout (walker pay), which is why
  // this branch reads reviewed.overnightVisitPlan — separate from
  // reviewed.visitSchedule, the field isCheckin's branch above uses and
  // that payout actually keys off. Writing that field here, even just to
  // reuse it, would flip this reservation's payout to per-visit — exactly
  // the thing this separate field name exists to prevent.
  //
  // Prefers the admin's edited per-night plan (built by the Visit Schedule
  // grid in renderOvernightReview, admin/dashboard.html) when present —
  // that's where a walker's "the member gets back at 2pm, add a morning
  // visit on the return day" case gets captured. Falls back to one visit
  // per NIGHT (fixed at 'midday', the composite's baked-in check-in) only
  // if no plan was supplied at all (e.g. older/malformed data) — nights are
  // EXCLUSIVE of the return date, matching getDaysBetween's own convention:
  // a Friday-to-Monday stay is 3 nights (Fri, Sat, Sun), not 4.
  if (Array.isArray(reviewed.overnightVisitPlan) && reviewed.overnightVisitPlan.length) {
    return reviewed.overnightVisitPlan.flatMap((day) => {
      const slots = Array.isArray(day.slots) ? day.slots : [];
      return slots.map((slot) => ({
        id: mintVisitId(),
        date: day.date,
        slot,
        status: 'expected',
        completedAt: null,
        note: '',
        photoUrls: [],
        walkerId: '',
        walkerName: '',
      }));
    });
  }

  if (!reviewed.startDate || !reviewed.endDate) return [];
  const dates = [];
  const cursor = new Date(reviewed.startDate.toDate());
  const end = new Date(reviewed.endDate.toDate());
  while (cursor < end) { // exclusive of the return date — nights only
    dates.push(isoDateStr(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return dates.map((date) => ({
    id: mintVisitId(),
    date,
    slot: 'midday',
    status: 'expected',
    completedAt: null,
    note: '',
    photoUrls: [],
    walkerId: '',
    walkerName: '',
  }));
}

// Tracking entries for an overnight stay's paid add-on drop-ins — same
// shape as generateOvernightVisits' entries, flagged addOn: true.
function generateAddOnDropInVisits(addOnDropIns) {
  return (addOnDropIns || []).flatMap((day) => day.slots.map((slot) => ({
    id: db.collection('overnights').doc().id,
    date: day.date,
    slot,
    status: 'expected',
    completedAt: null,
    note: '',
    photoUrls: [],
    walkerId: '',
    walkerName: '',
    addOn: true,
  })));
}

// Walkers lined up on the request before its dates were confirmed (admin
// dashboard: submissions/{id}.tentativeWalkers — see isTentativePetSitting in
// admin/dashboard.html) carried onto the new reservation. The default becomes
// the stay's walkerId; a day's cover goes on every visit that day; a night's
// cover goes on that night. A walker who's since been deactivated (or deleted)
// is dropped, and a cover for a date the review moved out of the stay simply
// matches nothing. Returns the fields to add to the overnights doc, with
// `visits` always included (unchanged when nothing carries over).
async function carryOverTentativeWalkers(tentative, visits, { serviceType, startDate, endDate }) {
  if (!tentative || typeof tentative !== 'object') return { visits };
  const entries = [tentative, ...Object.values(tentative.days || {}), ...Object.values(tentative.nights || {})];
  const ids = [...new Set(entries.map((e) => (e?.walkerId || '').trim()).filter(Boolean))];
  if (!ids.length) return { visits };
  const active = {};
  await Promise.all(ids.map(async (id) => {
    const snap = await db.collection('walkers').doc(id).get();
    if (snap.exists && (snap.data().status || 'active') === 'active') active[id] = snap.data().name || '';
  }));
  const pick = (e) => {
    const id = (e?.walkerId || '').trim();
    return id && Object.prototype.hasOwnProperty.call(active, id) ? id : '';
  };

  const { stayNightDates } = await import('./visit-slots.js');
  const { overnightWalkerIds } = await import('./walker-pricing.js');
  const def = pick(tentative);
  const out = {
    visits: visits.map((v) => {
      const id = pick(tentative.days?.[v.date]);
      return id && id !== def ? { ...v, walkerId: id, walkerName: active[id] } : v;
    }),
  };
  if (def) {
    out.walkerId = def;
    out.walkerName = active[def];
  }
  const nights = {};
  stayNightDates({ serviceType, startDate, endDate }).forEach((date) => {
    const id = pick(tentative.nights?.[date]);
    if (id && id !== def) nights[date] = { walkerId: id, walkerName: active[id] };
  });
  if (Object.keys(nights).length) out.nights = nights;
  const walkerIds = overnightWalkerIds({ walkerId: def, visits: out.visits, nights: out.nights });
  if (walkerIds.length) out.walkerIds = walkerIds;
  return out;
}

// Day-by-day plan for an overnight stay's confirmation email, built from the
// visits actually booked on its overnights doc (included + extra) rather than
// any rule about which day a night's drop-in lands on — admin places those
// per trip. One entry per day, start through return day inclusive.
function buildStayPlan(overnight) {
  if (!overnight?.startDate?.toDate || !overnight?.endDate?.toDate) return null;
  const startStr = isoDateStr(overnight.startDate.toDate());
  const endStr = isoDateStr(overnight.endDate.toDate());
  const slotOrder = ['morning', 'midday', 'afternoon', 'evening', 'last-out'];
  const visits = Array.isArray(overnight.visits) ? overnight.visits : [];
  const plan = [];
  const cursor = new Date(`${startStr}T12:00:00Z`);
  const end = new Date(`${endStr}T12:00:00Z`);
  while (cursor <= end) {
    const date = isoDateStr(cursor);
    plan.push({
      date,
      visits: visits.filter((v) => v.date === date)
        .sort((a, b) => slotOrder.indexOf(a.slot) - slotOrder.indexOf(b.slot))
        .map((v) => ({ slot: v.slot, extra: !!v.addOn })),
      overnight: date < endStr,
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return plan;
}

// An overnight stay's itemized order for the confirmation emails
// (renderOrderHtml, functions/templates/_layout.js): the nights, each
// pet-sitting add-on, any extra drop-ins, then discounts, and a total that
// always equals what's actually charged. Line prices are re-derived from
// pricing.js the same way admin/dashboard.html priced them; if admin
// overrode the total on the review screen, the difference shows as a
// "Price adjustment" line rather than silently not adding up.
// referralDiscountApplied/creditApplied come from chargeCustomerCard, so
// they're only known for a charge that already ran (the public form's
// immediate charge) — a scheduled charge lists the confirmed total.
async function buildStayOrder({
  startDate, endDate, extraPet, medication, addOnDropIns, totalDollars, holidayRate = null, requestedAt = null, ratesLocked = false,
  travelDiscountPercent = 0, referralDiscountApplied = 0, creditApplied = 0, totalLabel = 'Total',
}) {
  const {
    servicePriceAt, LOCKED_PRICE_DATE_MS, EXTRA_PET_FEE, MEDICATION_FEE, calculateServiceTotal, calculateAddOnDropInTotal, applyTravelDiscount,
  } = await import('./pricing.js');
  if (ratesLocked) requestedAt = LOCKED_PRICE_DATE_MS;
  const start = startDate?.toDate ? startDate.toDate() : null;
  const end = endDate?.toDate ? endDate.toDate() : null;
  if (!start || !end) return null;
  const round = (n) => Math.round(n * 100) / 100;
  const stay = calculateServiceTotal({ serviceKey: 'overnight-stay', startDate: start, endDate: end, extraPet, medication, requestedAt });
  const nights = stay.days;
  const perNight = (fee) => `${nights} ${nights === 1 ? 'night' : 'nights'} \u00d7 $${fee}`;
  const monthDay = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  const lines = [{
    label: 'Overnight stay',
    detail: `${monthDay(start)} to ${monthDay(end)} \u00b7 ${perNight(servicePriceAt('overnight-stay', requestedAt))}`,
    amount: stay.breakdown[0].amount,
  }];
  const petLine = stay.breakdown.find((b) => b.label === 'Multiple pets');
  const medLine = stay.breakdown.find((b) => b.label === 'Medication admin');
  if (petLine) lines.push({ label: 'Multiple pets', detail: perNight(EXTRA_PET_FEE), amount: petLine.amount });
  if (medLine) lines.push({ label: 'Medication administration', detail: perNight(MEDICATION_FEE), amount: medLine.amount });
  const addOn = calculateAddOnDropInTotal({ addOnDropIns, requestedAt });
  if (addOn.total) {
    lines.push({
      label: 'Extra drop-in visits',
      detail: `${addOn.totalVisits} ${addOn.totalVisits === 1 ? 'visit' : 'visits'} \u00d7 $${servicePriceAt('drop-in-visit', requestedAt)}`,
      amount: addOn.total,
    });
  }
  let expected = stay.total + addOn.total;
  if (travelDiscountPercent > 0) {
    const d = applyTravelDiscount(expected, [], travelDiscountPercent);
    lines.push({ label: `Friends and family discount (${travelDiscountPercent}%)`, amount: -d.discountAmount });
    expected = d.total;
  }
  // Holiday rate — after the discount, which never applies to it.
  if (holidayRate?.amount > 0) {
    const parts = [
      ...(holidayRate.nights ? [`${holidayRate.nights} ${holidayRate.nights === 1 ? 'night' : 'nights'}`] : []),
      ...(holidayRate.visits ? [`${holidayRate.visits} ${holidayRate.visits === 1 ? 'visit' : 'visits'}`] : []),
    ];
    lines.push({ label: 'Holiday rate', detail: `+${holidayRate.percent}% on ${parts.join(' and ')}`, amount: holidayRate.amount });
    expected = round(expected + holidayRate.amount);
  }
  const confirmed = typeof totalDollars === 'number' ? totalDollars : expected;
  if (Math.abs(confirmed - expected) >= 0.005) lines.push({ label: 'Price adjustment', amount: round(confirmed - expected) });
  if (referralDiscountApplied > 0) lines.push({ label: 'Referral credit', amount: -referralDiscountApplied });
  if (creditApplied > 0) lines.push({ label: 'Account credit', amount: -creditApplied });
  return { lines, total: round(confirmed - referralDiscountApplied - creditApplied), totalLabel };
}

// Clients whose pet sitting is charged 48 hours before it starts rather than
// 24 hours after it's confirmed — matched on the live member doc's email.
// Alex West asked for this 2026-10-18.
const CHARGE_48H_BEFORE_START_EMAILS = [
  'alexcwest@yahoo.com',
];

// 9am ET two calendar days before the start date — reservations carry a
// start date but no start time, so the morning of "two days before" stands
// in for 48 hours. Every reservation date is a UTC-midnight calendar date
// (isoDateStr reads it back with the UTC getters).
function chargeBeforeStartDate(startDate) {
  const d = startDate?.toDate ? startDate.toDate() : null;
  if (!d) return null;
  return easternTimeToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 2, 9, 0);
}

async function runServiceOrOvernightBookingDoc(sub, submissionId, memberId, reviewed) {
  const { SERVICE_PRICES, resolveServiceKey } = await import('./pricing.js');
  const isOvernightRequest = sub.type === 'overnight_request';
  const serviceKey = resolveServiceKey(reviewed.service);
  const serviceInfo = SERVICE_PRICES[serviceKey];
  const isWalk = !isOvernightRequest && serviceInfo?.unit === 'walk';
  // Keyed on serviceKey alone, NOT also gated on !isOvernightRequest — a
  // check-in visit booked through the overnight_request form (member picks
  // "Drop-In Visit" in portal-request-extras.html) is exactly as much a
  // per-visit-schedule booking as one booked through service_request. The
  // old `!isOvernightRequest &&` guard here meant that path never got a
  // visitSchedule at all and was always priced as a flat estimate — see
  // renderOvernightReview/reviewRecalcOvernight in admin/dashboard.html for
  // the review-UI half of this fix.
  const isCheckin = serviceKey === 'drop-in-visit';

  // Live member doc, not the submission's own ownerName/memberName snapshot
  // — same reasoning confirmOvernight's comment already gives ("the
  // submission's own memberName/dogName are a snapshot from whenever the
  // member submitted the request, which can already be stale by
  // confirmation time"). confirmServiceRequest instead preferred
  // item.ownerName first, but only because ITS memberId could have been
  // created in the very same client call, before the client's own cached
  // member list included it — a client-side caching artifact that doesn't
  // exist here, since this always reads memberId's doc fresh from
  // Firestore. Preferring the live doc uniformly is a deliberate, small
  // behavior change: more correct, not a regression.
  const memberSnap = await db.collection('members').doc(memberId).get();
  const member = memberSnap.data();
  const memberName = member?.name || sub.ownerName || sub.memberName || '';
  const dogs = sub.dogs || [];
  const dogName = dogs[0]?.name || sub.dogName || '';

  if (isWalk) {
    if (!reviewed.startDate) {
      throw new HttpsError('invalid-argument', 'A start date is required to schedule a walk.');
    }
    // Same deterministic ${memberId}_${dateStr} key and instant-construction
    // convention as generateWalksForMember, so a walk written from either
    // call site for the same member/date is the same doc, never a duplicate.
    const startStr = isoDateStr(reviewed.startDate.toDate());
    const walkRef = db.collection('walks').doc(`${memberId}_${startStr}`);
    try {
      await db.runTransaction(async (tx) => {
        const walkSnap = await tx.get(walkRef);
        if (walkSnap.exists) {
          const err = new Error('Walk already exists');
          err.code = walkSnap.data().submissionId === submissionId ? 'already-exists' : 'date-taken';
          throw err;
        }
        tx.set(walkRef, {
          memberId,
          date: reviewed.startDate,
          timeSlot: reviewed.timeSlot,
          walkerId: null,
          notes: '',
          status: 'scheduled',
          createdAt: FieldValue.serverTimestamp(),
          // Marks this walk as created by THIS submission, so a retry can
          // tell its own earlier write apart from a walk that was already
          // on that date for some other reason (see date-taken below).
          submissionId,
          ...(serviceInfo.minutes === 45 ? {
            extended: true, extendedStatus: 'confirmed', duration: '45-minute walk',
          } : {}),
        });
      });
    } catch (e) {
      // Hitting a doc this same submission already wrote IS success (a
      // retry of an already-created walk).
      if (e.code === 'already-exists') return { docType: 'walk', docId: walkRef.id };
      // Any OTHER walk on that date (typically a member's recurring walk)
      // used to be treated as success too, which meant a member booking an
      // extra walk on a day they already had one was charged for a walk
      // that was never added. Walks are one doc per member per day, so
      // there's no second slot to write it into: fail BEFORE any charge
      // (markDatesConfirmed runs this ahead of finalize) so admin can pick
      // another date or decline. portal-request-extras.html blocks these
      // dates up front; this is the backstop for a walk added after submit.
      if (e.code === 'date-taken') {
        throw new HttpsError('failed-precondition', `This member already has a walk on ${startStr}. Pick a different date, or decline and suggest extending that walk instead.`);
      }
      throw new HttpsError('internal', `The walk wasn't added to the schedule: ${e.message}`);
    }
    return { docType: 'walk', docId: walkRef.id };
  }

  // Every non-walk booking gets an overnights doc, including an overnight
  // stay booked through the PUBLIC service_request form. That one case used
  // to fall through to a bare `docType: 'none'` with no doc written
  // anywhere — faithfully matching confirmServiceRequest's old behavior,
  // but the consequence was that confirming such a booking made it LESS
  // visible, not more: it vanished from the admin calendar (which reads
  // only walks + overnights), never reached a walker's dashboard, and
  // generated no payout. Writing the doc puts it on the same footing as the
  // identical stay booked through the member portal.
  //
  // Guarded on unit === 'night' (plus isOvernightRequest unconditionally,
  // whose reviewed.service can legitimately be absent — see the serviceType
  // line below, which already falls back for exactly that case) rather than
  // a bare !isWalk. An unrecognized service key resolves to no serviceInfo
  // at all, and that shape must keep returning docType 'none' exactly as it
  // does today: silently writing it a reservation doc would put it on the
  // calendar as an overnight and pay a walker the overnight rate for a
  // service nobody priced.
  if (isOvernightRequest || serviceInfo?.unit === 'night') {
    // Every reservation this branch writes is charged by the cron
    // (chargeScheduledReservations) 24 hours after confirming: the member
    // gets a window to change plans before their card is touched, and a
    // member who hasn't added a card yet is retried automatically (backoff
    // over about a week) instead of failing once at confirm with nothing
    // retrying it after they add one. The public form's overnight stay was
    // charged immediately until 2026-09-27; it moved to the cron for exactly
    // that no-card-yet case (a new client can't add a card until after the
    // meet and greet). runServiceOrOvernightCharge only records
    // paymentStatus: 'scheduled' for all of these, so nothing charges them
    // twice.
    const isCronCharged = true;
    // A few clients are charged 48 hours before the stay starts instead
    // (chargeBeforeStartDate) — confirmed inside that window, the charge is
    // due now and the next sweep takes it. chargeTiming tells the
    // confirmation email to say so; it's left off a short-notice booking,
    // whose charge date is just today. A single reservation added from the
    // admin New Reservation modal can opt in too (sub.chargeBeforeStart).
    const beforeStart = (sub.adminCreated && sub.chargeBeforeStart)
      || CHARGE_48H_BEFORE_START_EMAILS.includes((member?.email || '').trim().toLowerCase())
      ? chargeBeforeStartDate(reviewed.startDate)
      : null;
    const chargeTiming = beforeStart && beforeStart.getTime() > Date.now() ? '48h_before_start' : null;
    const chargeScheduledFor = !isCronCharged ? null
      : beforeStart ? Timestamp.fromDate(chargeTiming ? beforeStart : new Date())
      : Timestamp.fromDate(new Date(Date.now() + 24 * 60 * 60 * 1000));

    // markDatesConfirmed writes datesConfirmedAt only AFTER this function
    // returns, so a failure in between leaves the door open for a retry to
    // reach here a second time and .add() a duplicate reservation — which
    // would double the walker's payout and put two chips on one calendar
    // day. The walk branch above is immune (deterministic ${memberId}_${date}
    // doc ID); a reservation has no natural key, so this checks submissionId
    // instead. One submission is always at most one reservation, so finding
    // an existing doc means this already ran — return it rather than adding
    // another. Single equality filter, no composite index needed, same as
    // runServiceOrOvernightCharge's own read-back of this field.
    const existingSnap = await db.collection('overnights')
      .where('submissionId', '==', submissionId)
      .limit(1)
      .get();
    if (!existingSnap.empty) {
      const existing = existingSnap.docs[0];
      return {
        docType: 'overnight',
        docId: existing.id,
        chargeScheduledFor: existing.data().chargeScheduledFor || null,
      };
    }

    const serviceType = isOvernightRequest ? (reviewed.service || sub.serviceType || 'overnight') : serviceKey;
    // Per-visit tracking — see generateOvernightVisits' own comment for
    // why this is safe to write in the same create call rather than a
    // follow-up update (no payout/pricing field above depends on it).
    // Add-on drop-ins get their own entries (addOn: true) alongside the
    // stay's regular visits so the walker sees and completes them the
    // same way.
    const visits = [
      ...generateOvernightVisits(reviewed, isCheckin),
      ...generateAddOnDropInVisits(reviewed.addOnDropIns),
    ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    // Walkers lined up while the request was tentative: walkerId, the
    // visits' and nights' covers, and walkerIds (who can see the stay).
    const lineup = await carryOverTentativeWalkers(sub.tentativeWalkers, visits, {
      serviceType, startDate: reviewed.startDate, endDate: reviewed.endDate,
    });

    const overnightRef = await db.collection('overnights').add({
      memberId,
      memberName,
      dogName,
      startDate: reviewed.startDate,
      endDate: reviewed.endDate,
      serviceType,
      notes: sub.notes || '',
      status: 'confirmed',
      confirmedAt: FieldValue.serverTimestamp(),
      submissionId,
      // When the client asked, which decides the price they were quoted and
      // the walker rate that goes with it (walkerRatesFor).
      requestedAt: sub.createdAt || FieldValue.serverTimestamp(),
      ...(reviewed.ratesLocked ? { ratesLocked: true } : {}),
      walkerId: '',
      extraPet: reviewed.extraPet,
      medication: reviewed.medication,
      // visitSchedule for any check-in visit booking, whichever form it was
      // submitted through (service_request or overnight_request) — a true
      // overnight-stay keeps the exclusive-nights model and never sets this.
      ...(isCheckin ? { visitSchedule: reviewed.visitSchedule } : {}),
      // Paid add-on drop-ins (overnight stay only — markDatesConfirmed
      // rejects them for anything else). Unlike overnightVisitPlan, this IS
      // persisted: calculateOvernightPayout pays the walker for these.
      ...(reviewed.addOnDropIns ? { addOnDropIns: reviewed.addOnDropIns } : {}),
      // Holiday rate stamp (markDatesConfirmed) — calculateOvernightPayout
      // pays the walker's holiday percent off these dates.
      ...(reviewed.holidayRate ? { holidayRate: reviewed.holidayRate } : {}),
      // visits, plus walkerId/walkerName/nights/walkerIds when walkers were
      // lined up on the request (carryOverTentativeWalkers). Spread after
      // walkerId: '' above so a carried-over default replaces it.
      ...lineup,
      confirmedTotalCents: Math.round(reviewed.amountInDollars * 100),
      // See markDatesConfirmed — chargeCustomerCard's Friends & Family guard
      // reads this off whichever doc it's handed, and chargeScheduledReservations
      // hands it this overnights doc, not the submission `reviewed` came from.
      travelDiscountApplied: !!reviewed.travelDiscountApplied,
      chargeScheduledFor,
      ...(chargeTiming ? { chargeTiming } : {}),
      chargePending: isCronCharged,
    });
    return { docType: 'overnight', docId: overnightRef.id, chargeScheduledFor };
  }

  // A service_request whose service key resolves to neither a 'walk' nor a
  // 'night' unit — i.e. nothing SERVICE_PRICES knows about. No booking doc,
  // charged immediately below, same as today. This is now the ONLY case
  // that reaches here: the overnight stay that used to land in this branch
  // gets a real reservation doc above.
  return { docType: 'none' };
}

async function runServiceOrOvernightCharge(sub, submissionId, memberId, reviewed) {
  const { SERVICE_PRICES, resolveServiceKey } = await import('./pricing.js');
  const isOvernightRequest = sub.type === 'overnight_request';
  const serviceKey = resolveServiceKey(reviewed.service);
  const isCheckin = serviceKey === 'drop-in-visit';
  const subRef = db.collection('submissions').doc(submissionId);

  // Every pet-sitting reservation (anything with an overnights doc — see
  // runServiceOrOvernightBookingDoc) is charged by the cron, never here.
  if (isCheckin || isOvernightRequest || SERVICE_PRICES[serviceKey]?.unit === 'night') {
    await subRef.set({ paymentStatus: 'scheduled' }, { merge: true });
    // The real chargeScheduledFor was already computed and persisted onto
    // the overnights doc by runServiceOrOvernightBookingDoc, which runs
    // before this — read it back rather than hardcoding null, so
    // sendServiceOrOvernightConfirmationEmail's "Your card will be charged
    // on <date>" line isn't blank. Same submissionId-lookup pattern as
    // reservationAlreadyDeclinedFor above.
    let chargeScheduledFor = null, chargeTiming = null;
    try {
      const overnightSnap = await db.collection('overnights')
        .where('submissionId', '==', submissionId)
        .limit(1)
        .get();
      if (!overnightSnap.empty) {
        const overnightDoc = overnightSnap.docs[0];
        const o = overnightDoc.data();
        chargeScheduledFor = o.chargeScheduledFor || null;
        chargeTiming = o.chargeTiming || null;
        // A public-form overnight confirmed before 2026-09-27 was charged at
        // confirm, so its reservation was written with chargePending: false
        // and no charge date. If that charge failed, admin's Retry lands
        // here now, and without this nothing would ever charge it. Put it
        // on the cron (due now, so the next run within 15 minutes charges
        // it), but only when neither the submission nor the reservation
        // was ever charged.
        const everCharged = sub.paymentStatus === 'charged' || sub.lastChargeAttempt?.status === 'charged'
          || o.chargeAttempt?.status === 'charged';
        if (!o.chargePending && !chargeScheduledFor && !everCharged && (o.confirmedTotalCents || 0) > 0) {
          chargeScheduledFor = Timestamp.now();
          await overnightDoc.ref.set({ chargePending: true, chargeScheduledFor }, { merge: true });
        }
      }
    } catch (e) {
      console.error(`runServiceOrOvernightCharge: failed to read back chargeScheduledFor for ${submissionId}:`, e.message);
    }
    return { paymentStatus: 'scheduled', chargeScheduledFor, chargeTiming };
  }

  // A one-time walk is charged by the same scheduled sweep as pet sitting
  // (chargeScheduledReservations), 24 hours after confirming — the same grace
  // period, the same automatic retries, and a member with no card yet is
  // simply waited on instead of failing once at confirm with nothing
  // retrying it after they add one. Until 2026-11 walks charged right here.
  // The charge is scheduled on this submission (the doc a walk's charge has
  // always been recorded on), keyed by submissionId as before.
  const isWalk = !isOvernightRequest && SERVICE_PRICES[serviceKey]?.unit === 'walk';
  if (isWalk) {
    // A re-run (finalize retry after a failed email) keeps the schedule
    // already written rather than pushing the charge date back.
    if (sub.lastChargeAttempt?.status === 'charged' || sub.paymentStatus === 'charged') {
      return { paymentStatus: 'charged', chargeScheduledFor: null };
    }
    if (!(reviewed.amountInDollars > 0)) {
      await subRef.set({ paymentStatus: 'skipped', chargePending: false }, { merge: true });
      return { paymentStatus: 'skipped', chargeScheduledFor: null };
    }
    if (sub.chargePending && sub.chargeScheduledFor) {
      return { paymentStatus: 'scheduled', chargeScheduledFor: sub.chargeScheduledFor };
    }
    // A walk whose charge-at-confirm already failed before this change (an
    // admin Retry lands here) is due now, not another 24 hours out.
    const chargeScheduledFor = (sub.lastChargeAttempt?.status === 'failed' || sub.paymentStatus === 'failed')
      ? Timestamp.now()
      : Timestamp.fromDate(new Date(Date.now() + 24 * 60 * 60 * 1000));
    await subRef.set({
      paymentStatus: 'scheduled',
      chargePending: true,
      chargeScheduledFor,
      confirmedTotalCents: Math.round(reviewed.amountInDollars * 100),
    }, { merge: true });
    return { paymentStatus: 'scheduled', chargeScheduledFor };
  }

  // Immediate charge — only a service key SERVICE_PRICES doesn't know
  // (neither a walk nor a night), which no current form produces.
  // amountInDollars <= 0 means nothing to charge (no card, or admin zeroed
  // it out) — chargeAndTrackPayment's exact contract, preserved here.
  let paymentStatus, chargeError = null, creditApplied = 0, referralDiscountApplied = 0;
  if (reviewed.amountInDollars > 0) {
    const stripe = stripeClient(STRIPE_SECRET_KEY.value());
    const description = serviceChargeDescription(reviewed.service, sub, SERVICE_PRICES, resolveServiceKey);
    try {
      const charge = await chargeCustomerCard(stripe, subRef, sub, {
        chargeKey: submissionId,
        amountInDollars: reviewed.amountInDollars,
        description,
        giftBooking: { serviceKey, visits: Math.max(reviewed.unitCount || 1, 1), travelDiscountApplied: false },
      });
      paymentStatus = 'charged';
      // Passed on so the confirmation email's itemized order shows the
      // credit the charge actually took (buildStayOrder).
      creditApplied = (charge?.creditApplied || 0) + (charge?.giftPackageApplied || 0);
      referralDiscountApplied = charge?.referralDiscountApplied || 0;
    } catch (e) {
      paymentStatus = 'failed';
      chargeError = e.message;
      console.error(`runServiceOrOvernightCharge: charge failed for ${submissionId}:`, e.message);
    }
  } else {
    paymentStatus = 'skipped';
  }
  await subRef.set({ paymentStatus }, { merge: true });
  // chargeError is returned, not just logged, so finalizeSubmissionIfReady
  // can surface it through recordFinalizeFailure — this catch never
  // rethrows (a failed charge must never block confirming the booking,
  // matching confirmServiceRequest/confirmOvernight's original posture),
  // so without returning it here, this failure mode would only ever show
  // via the older paymentStatus badge, never reach Needs Attention.
  return { paymentStatus, chargeScheduledFor: null, chargeError, creditApplied, referralDiscountApplied };
}

// Dispatches to whichever of the three existing sendBookingConfirmedEmail
// templates matches this booking — same selection logic confirmService-
// Request/confirmOvernight use today (isCheckin/overnight_request ->
// portal-reservation-confirmed, isWalk -> walk-confirmed, else ->
// portal-service-confirmed). Calls sendEmail directly rather than going
// through the sendBookingConfirmedEmail onCall export — that export's only
// real job beyond resolving the member's email is the isNewAccount portal-
// link branch, and isNewAccount is always false from this call site (see
// below), so there's nothing left worth wrapping. sendBookingConfirmedEmail
// itself is untouched, still used by confirmWalkExtension (unrelated to
// this migration) and by the still-live old confirmServiceRequest/
// confirmOvernight during this build.
// For a booking confirmation: a client who has never signed in to the portal
// gets a fresh set-password link (isNewAccount/portalSetupLink, which the
// confirmation templates turn into one "Set Up Your Portal" button). After
// setting a password they sign in and land on Add Card when there's no card
// yet. Anyone who has signed in before gets the plain email. Best effort: a
// failed lookup sends the plain email rather than blocking the confirmation.
async function portalSetupForMember(memberId, email, needsCard) {
  const plain = { isNewAccount: false, portalSetupLink: null };
  if (!memberId || !email) return plain;
  try {
    const { getAuth } = require('firebase-admin/auth');
    const user = await getAuth().getUser(memberId);
    // "Never signed in": no token refresh yet, and no sign-in time other than
    // the account's own creation (the Auth emulator stamps lastSignInTime at
    // creation; a real sign-in also sets lastRefreshTime).
    const md = user.metadata || {};
    const neverSignedIn = !md.lastRefreshTime && (!md.lastSignInTime || md.lastSignInTime === md.creationTime);
    if (!neverSignedIn) return plain;
    const next = needsCard ? '/portal-account?addCard=1' : '/portal-dashboard';
    // Our own 7-day link, not Firebase's hour-long one (see createPasswordSetupLink).
    const portalSetupLink = await createPasswordSetupLink(memberId, { purpose: 'welcome', next });
    return { isNewAccount: true, portalSetupLink };
  } catch (e) {
    console.error(`portalSetupForMember: couldn't check portal sign-in for ${memberId}:`, e.message);
    return plain;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Our own set-password links (2026-11-15). Firebase's generatePasswordReset-
// Link expires in about an hour, so a new client who opened their welcome
// email the next day hit "expired" and had to ask for a second email. And
// Firebase locked its reset-email template for this project (2026-11-13),
// so the "Send Link" email could no longer carry our wording or reply-to.
//
// A link is a random 32-byte token. Only its SHA-256 hash is stored, as the
// doc id in passwordSetupTokens/ (Admin SDK only; firestore.rules has no
// match for it, so every client read and write is denied). Each token is
// single use, and setting a password with one retires every other unused
// token for that account. Welcome links last 7 days; a self-requested link
// from "Send Link" lasts 24 hours.
//
// The rendered email (link included) is kept in emailLog, which only admin
// can read. That's the same exposure the Firebase links always had there.
// ─────────────────────────────────────────────────────────────────────────
const PASSWORD_SETUP_TTL_MS = {
  welcome: 7 * 24 * 60 * 60 * 1000,
  reset: 24 * 60 * 60 * 1000,
};

function hashPasswordSetupToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// role: 'member' (signs in on the page, then goes to `next`), 'walker'
// (goes to the walker sign-in) or 'admin' (goes to the admin sign-in).
// next: a /portal-… path, member only.
async function createPasswordSetupLink(uid, { purpose, role = 'member', next = '/portal-dashboard' }) {
  if (!PASSWORD_SETUP_TTL_MS[purpose]) throw new Error(`createPasswordSetupLink: unknown purpose ${purpose}`);
  const token = crypto.randomBytes(32).toString('base64url');
  await db.collection('passwordSetupTokens').doc(hashPasswordSetupToken(token)).set({
    uid,
    purpose,
    role,
    next: role === 'member' ? next : null,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + PASSWORD_SETUP_TTL_MS[purpose]),
    usedAt: null,
  });
  return `${BUSINESS_PORTAL_ORIGIN}/portal-password-reset?setup=${token}`;
}

// Hourly per-caller limit, keyed by a hash of the caller (IP or email).
async function assertHourlyRateLimit(collection, caller, max) {
  if (!caller) return;
  const ref = db.collection(collection).doc(crypto.createHash('sha256').update(caller).digest('hex'));
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const windowStartMs = snap.exists ? snap.data().windowStartMs : 0;
    const count = snap.exists ? snap.data().count : 0;
    if (now - windowStartMs >= 60 * 60 * 1000) {
      tx.set(ref, { windowStartMs: now, count: 1 });
      return;
    }
    if (count >= max) {
      throw new HttpsError('resource-exhausted', 'Too many attempts. Please try again in an hour, or email hello@portcityleashclub.com.');
    }
    tx.set(ref, { windowStartMs, count: count + 1 });
  });
}

// Reads a token without using it. Returns the doc data when usable, else null.
async function readUsablePasswordSetupToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const snap = await db.collection('passwordSetupTokens').doc(hashPasswordSetupToken(token)).get();
  if (!snap.exists) return null;
  const t = snap.data();
  if (t.usedAt || !t.expiresAt || t.expiresAt.toMillis() <= Date.now()) return null;
  return t;
}

// The page always says "check your inbox" (so it never reveals who has an
// account), so a failed send would otherwise go unnoticed. Emails hello@
// through Gmail rather than Resend, since Resend failing is the likely
// cause. At most one alert an hour (passwordEmailAlerts/, Admin SDK only),
// so a Resend outage doesn't flood the inbox. Never throws.
async function alertPasswordEmailFailed(toEmail, error) {
  try {
    const hourKey = new Date().toISOString().slice(0, 13);
    try {
      await db.collection('passwordEmailAlerts').doc(hourKey).create({
        to: toEmail, error: String(error || '').slice(0, 500), createdAt: FieldValue.serverTimestamp(),
      });
    } catch (e) {
      if (e.code === 6 || /already exists/i.test(e.message)) return; // already alerted this hour
      throw e;
    }
    await sendGmailMessage({
      to: BUSINESS_EMAIL_ADDRESS,
      subject: 'A password email did not send',
      body: [
        `Someone asked for a password link for ${toEmail}, and the email did not send. The page told them to check their inbox, so they may be waiting.`,
        '',
        `Error: ${String(error || 'unknown').slice(0, 500)}`,
        '',
        `If it keeps happening, check Resend. You can send them a link yourself from the Forgot password page once it's working again.`,
        '',
        `You'll get at most one of these an hour.`,
      ].join('\n'),
    });
  } catch (e) {
    console.error(`alertPasswordEmailFailed: couldn't send the alert for ${toEmail}:`, e.message);
  }
}

// Public. Lets the page show "expired" before anyone types a password, and
// pick welcome vs reset wording. Same answer for unknown, used and expired.
exports.checkPasswordSetupLink = onCall(async (request) => {
  await assertHourlyRateLimit('passwordSetupThrottle', request.rawRequest?.ip ? `check:${request.rawRequest.ip}` : null, 60);
  const t = await readUsablePasswordSetupToken(request.data?.token);
  if (!t) return { valid: false };
  return { valid: true, welcome: t.purpose === 'welcome' };
});

// Public. Sets the password for the token's account and uses up the token.
// Returns the account email so the page can sign the member straight in.
exports.completePasswordSetup = onCall(async (request) => {
  await assertHourlyRateLimit('passwordSetupThrottle', request.rawRequest?.ip ? `complete:${request.rawRequest.ip}` : null, 20);
  const { token, password } = request.data || {};
  if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
    throw new HttpsError('invalid-argument', 'Password must be at least 6 characters.');
  }
  const expired = new HttpsError('failed-precondition', 'This link is invalid or has expired.');
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw expired;

  // Claim the token in a transaction so two submits can't both use it.
  const ref = db.collection('passwordSetupTokens').doc(hashPasswordSetupToken(token));
  const t = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data();
    if (data.usedAt || !data.expiresAt || data.expiresAt.toMillis() <= Date.now()) return null;
    tx.update(ref, { usedAt: FieldValue.serverTimestamp() });
    return data;
  });
  if (!t) throw expired;

  const { getAuth } = require('firebase-admin/auth');
  let user;
  try {
    // Opening the emailed link proves they own the inbox, same as Firebase's own reset.
    user = await getAuth().updateUser(t.uid, { password, emailVerified: true });
  } catch (e) {
    // Give the token back so they can try again with a different password.
    await ref.update({ usedAt: null }).catch(() => {});
    if (e.code === 'auth/invalid-password') {
      throw new HttpsError('invalid-argument', 'Password must be at least 6 characters.');
    }
    console.error(`completePasswordSetup: updateUser failed for ${t.uid}:`, e.message);
    if (e.code === 'auth/user-not-found') throw expired;
    throw new HttpsError('internal', 'Something went wrong. Please try again.');
  }

  // Sign the account out everywhere else, the way Firebase's own reset did.
  // The page signs the member back in right after with the new password.
  try {
    await getAuth().revokeRefreshTokens(t.uid);
  } catch (e) {
    console.error(`completePasswordSetup: couldn't sign out other sessions for ${t.uid}:`, e.message);
  }

  // Retire this account's other unused links (an older welcome, a second Send Link).
  try {
    const others = await db.collection('passwordSetupTokens')
      .where('uid', '==', t.uid).where('usedAt', '==', null).get();
    const batch = db.batch();
    others.forEach((d) => batch.update(d.ref, { usedAt: FieldValue.serverTimestamp(), retired: true }));
    if (!others.empty) await batch.commit();
  } catch (e) {
    console.error(`completePasswordSetup: couldn't retire other links for ${t.uid}:`, e.message);
  }

  return { email: user.email, role: t.role || 'member', next: t.next || null, welcome: t.purpose === 'welcome' };
});

// Public. "Send Link" on portal-password-reset.html. Always answers the
// same way, whether or not the email has an account.
exports.requestPasswordSetupEmail = onCall({
  secrets: [RESEND_API_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET],
}, async (request) => {
  const email = typeof request.data?.email === 'string' ? request.data.email.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError('invalid-argument', 'Please enter a valid email address.');
  }
  await assertHourlyRateLimit('passwordSetupThrottle', request.rawRequest?.ip ? `send:${request.rawRequest.ip}` : null, 10);
  await assertHourlyRateLimit('passwordSetupThrottle', `send-email:${email}`, 3);

  const { getAuth } = require('firebase-admin/auth');
  let user;
  try {
    user = await getAuth().getUserByEmail(email);
  } catch (e) {
    if (e.code !== 'auth/user-not-found') console.error('requestPasswordSetupEmail: lookup failed:', e.message);
    return { ok: true };
  }
  if (user.disabled) return { ok: true };

  // Which sign-in they go back to comes from the account itself, never from
  // the page that asked: admin first, then member, then walker. Since
  // 2026-11-16 the walker and admin Forgot password pages call this too.
  let firstName = null;
  let role = 'member';
  try {
    const [memberSnap, walkerSnap, adminSnap] = await Promise.all([
      db.collection('members').doc(user.uid).get(),
      db.collection('walkers').doc(user.uid).get(),
      db.collection('admins').doc(user.uid).get(),
    ]);
    const name = (memberSnap.exists && memberSnap.data().name) || (walkerSnap.exists && walkerSnap.data().name) || '';
    firstName = name.trim().split(/\s+/)[0] || null;
    if (adminSnap.exists) role = 'admin';
    else if (!memberSnap.exists && walkerSnap.exists) role = 'walker';
  } catch (e) {
    console.error(`requestPasswordSetupEmail: profile lookup failed for ${user.uid}:`, e.message);
  }

  const link = await createPasswordSetupLink(user.uid, { purpose: 'reset', role });
  const result = await sendEmail({
    to: user.email,
    template: 'password-setup',
    data: { firstName, link, validForText: '24 hours', role },
  });
  if (!result.ok) {
    console.error(`requestPasswordSetupEmail: send failed for ${user.uid}: ${result.error}`);
    await alertPasswordEmailFailed(user.email, result.error);
  }
  return { ok: true };
});

async function sendServiceOrOvernightConfirmationEmail(sub, submissionId, memberId, reviewed, chargeResult, cardOnFile = true) {
  const { SERVICE_PRICES, resolveServiceKey } = await import('./pricing.js');
  const isOvernightRequest = sub.type === 'overnight_request';
  const serviceKey = resolveServiceKey(reviewed.service);
  const serviceInfo = SERVICE_PRICES[serviceKey];
  const isWalk = !isOvernightRequest && serviceInfo?.unit === 'walk';
  const isCheckin = serviceKey === 'drop-in-visit';

  const memberSnap = await db.collection('members').doc(memberId).get();
  const member = memberSnap.data();
  if (!member || !member.email) {
    console.error(`sendServiceOrOvernightConfirmationEmail: member ${memberId} has no email on file.`);
    return { ok: false, error: 'no-email' };
  }
  const firstName = (member.name || sub.ownerName || '').trim().split(/\s+/)[0] || 'there';
  const petNames = (sub.dogs && sub.dogs.length ? sub.dogs : (member.dogs || [])).map((d) => d && d.name).filter(Boolean);
  const startDateStr = reviewed.startDate?.toDate ? isoDateStr(reviewed.startDate.toDate()) : null;
  const endDateStr = reviewed.endDate?.toDate ? isoDateStr(reviewed.endDate.toDate()) : null;
  // Confirming no longer waits on a card (finalizeSubmissionIfReady) — every
  // template below needs to say so instead of stating a charge date/amount
  // that isn't actually scheduled yet. addCardUrl always points at the same
  // portal-account.html flag portal-dashboard.html's own no-card banner
  // already uses to jump straight into "Update Payment Method".
  const needsCard = !cardOnFile;
  const addCardUrl = `${BUSINESS_PORTAL_ORIGIN}/portal-account?addCard=1`;

  // Overnight stays get a day-by-day plan from the booked visits — the
  // overnights doc already exists by now (runServiceOrOvernightBookingDoc
  // runs in markDatesConfirmed, before finalize sends this). Best-effort:
  // a failed read just omits the plan, never blocks the email.
  // Credits the charge takes: known exactly for a charge that already ran;
  // for a scheduled one (every pet-sitting reservation), previewed from the
  // member's billing doc with the same math the charge will use.
  const isScheduledCharge = chargeResult.paymentStatus === 'scheduled';
  // A walk has no overnights doc to read its gift package booking from; use
  // the same booking its scheduled charge passes (scheduledChargeParams).
  const walkGiftBooking = isWalk
    ? { serviceKey, visits: Math.max(reviewed.unitCount || 1, 1), travelDiscountApplied: false }
    : null;
  const credits = isScheduledCharge
    ? await previewChargeCredits(memberId, reviewed.amountInDollars, walkGiftBooking || await giftBookingForSubmission(submissionId))
    : { creditApplied: chargeResult.creditApplied || 0, referralDiscountApplied: chargeResult.referralDiscountApplied || 0 };
  const hasCredits = credits.creditApplied > 0 || credits.referralDiscountApplied > 0;

  let stayPlan = null;
  let order = null;
  if (serviceKey === 'overnight-stay') {
    try {
      const snap = await db.collection('overnights').where('submissionId', '==', submissionId).limit(1).get();
      if (!snap.empty) stayPlan = buildStayPlan(snap.docs[0].data());
    } catch (e) {
      console.error(`sendServiceOrOvernightConfirmationEmail: couldn't build stay plan for ${submissionId}:`, e.message);
    }
    // Same best-effort posture: a failure falls back to the plain rows.
    try {
      order = await buildStayOrder({
        startDate: reviewed.startDate, endDate: reviewed.endDate,
        extraPet: !!(reviewed.extraPet ?? reviewed.addonExtraPet),
        medication: !!(reviewed.medication ?? reviewed.addonMedication),
        addOnDropIns: reviewed.addOnDropIns,
        holidayRate: reviewed.holidayRate || null,
        requestedAt: reviewed.createdAt || null,
        ratesLocked: reviewed.ratesLocked === true,
        totalDollars: reviewed.amountInDollars,
        travelDiscountPercent: reviewed.travelDiscountApplied ? (reviewed.travelDiscountPercent || 0) : 0,
        referralDiscountApplied: credits.referralDiscountApplied,
        creditApplied: credits.creditApplied,
        totalLabel: chargeResult.paymentStatus === 'charged' ? 'Total charged' : hasCredits ? 'Total to be charged' : 'Total',
      });
    } catch (e) {
      console.error(`sendServiceOrOvernightConfirmationEmail: couldn't build order for ${submissionId}:`, e.message);
    }
  }

  let template, data;
  if (isOvernightRequest || isCheckin || serviceKey === 'overnight-stay') {
    template = 'portal-reservation-confirmed';
    data = {
      firstName, petNames,
      serviceLabel: serviceInfo?.name || reviewed.service,
      startDateStr, endDateStr,
      totalDollars: reviewed.amountInDollars,
      creditApplied: credits.creditApplied,
      referralDiscountApplied: credits.referralDiscountApplied,
      chargeDateStr: chargeResult.chargeScheduledFor?.toDate ? isoDateStr(chargeResult.chargeScheduledFor.toDate()) : null,
      chargeBeforeStart: chargeResult.chargeTiming === '48h_before_start',
      visitSchedule: isCheckin ? reviewed.visitSchedule : null,
      addOnDropIns: reviewed.addOnDropIns || null,
      stayPlan,
      order,
      needsCard, addCardUrl,
    };
  } else if (isWalk) {
    template = 'walk-confirmed';
    data = {
      firstName, dogNames: petNames,
      walkTypeLabel: serviceInfo?.name || 'Walk',
      durationMinutes: serviceInfo?.minutes || 30,
      walks: [{ dateStr: startDateStr, slot: reviewed.timeSlot }],
      // When the scheduled charge runs (chargeScheduledReservations) and
      // what it takes after credits — the same preview pet sitting shows.
      chargeDateStr: isScheduledCharge && chargeResult.chargeScheduledFor?.toDate
        ? isoDateStr(chargeResult.chargeScheduledFor.toDate()) : null,
      chargeAmountDollars: Math.max(0, Math.round(((reviewed.amountInDollars || 0) - credits.creditApplied - credits.referralDiscountApplied) * 100) / 100),
      needsCard, addCardUrl,
    };
  } else {
    // No longer reached by any known service: the public form's overnight
    // stay moved to portal-reservation-confirmed above when it moved to the
    // scheduled charge (2026-09-27). Kept for an unrecognized night service.
    template = 'portal-service-confirmed';
    data = {
      firstName, petNames,
      serviceLabel: serviceInfo?.name || reviewed.service,
      startDateStr, endDateStr,
      unitCount: Math.max(reviewed.unitCount || 1, 1),
      unitNoun: 'night',
      addOnDropIns: reviewed.addOnDropIns || null,
      stayPlan,
      order,
      needsCard, addCardUrl,
    };
  }

  // A client who has never signed in gets their set-password link here: a
  // walk or pet sitting request's account is created with no email of its
  // own (completeMeetGreetAndCreateAccount, since 2026-11-13), so this
  // confirmation is their welcome too.
  return sendEmail({
    to: member.email,
    template,
    data: { ...data, ...(await portalSetupForMember(memberId, member.email, needsCard)) },
    idempotencyKey: `booking-confirmed:${submissionId}`,
  });
}

// portal-membership-confirmed: new template. Membership has no equivalent of sendBookingConfirmedEmail's
// three templates — nothing today announces "your membership is starting"
// as its own moment. member-welcome used to fire here, before it was
// retargeted to portal-access (account creation, before any card exists)
// earlier in this build; this is the other half of what member-welcome
// used to say in one email, now said once billing has actually started —
// by this point createMembershipSubscription and generateInitialWalks have
// already run, so, unlike portal-access, this can reliably say the walks
// are on the calendar rather than "to be confirmed."
async function sendMembershipConfirmationEmail(memberId, submissionId) {
  const memberSnap = await db.collection('members').doc(memberId).get();
  const member = memberSnap.data();
  if (!member || !member.email) {
    console.error(`sendMembershipConfirmationEmail: member ${memberId} has no email on file.`);
    return { ok: false, error: 'no-email' };
  }
  const firstName = (member.name || '').trim().split(/\s+/)[0] || 'there';
  const dogNames = (Array.isArray(member.dogs) ? member.dogs.map((d) => d && d.name).filter(Boolean) : []);
  const orderedDays = VALID_WALK_DAYS.filter((d) => (member.defaultWalkDays || []).includes(d));
  const frequency = orderedDays.length ? orderedDays.map((d) => d[0].toUpperCase() + d.slice(1)).join(', ') : null;

  // Earliest scheduled walk, same lookup the old member-welcome trigger
  // used (functions/index.js's retired sendOnboardingEmail kind:'member'
  // branch) — reliable now, since generateInitialWalks already ran in
  // finalizeSubmissionIfReady before this is called.
  let firstWalkDateStr = null;
  try {
    const walksSnap = await db.collection('walks').where('memberId', '==', memberId).get();
    let earliest = null;
    walksSnap.forEach((snap) => {
      const d = snap.data().date?.toDate?.();
      if (d && (!earliest || d < earliest)) earliest = d;
    });
    if (earliest) firstWalkDateStr = isoDateStr(earliest);
  } catch (e) {
    console.error(`sendMembershipConfirmationEmail: failed to look up first walk date for member ${memberId}:`, e.message);
  }

  return sendEmail({
    to: member.email,
    template: 'portal-membership-confirmed',
    data: { firstName, dogNames, tier: member.tier || null, frequency, firstWalkDateStr },
    idempotencyKey: `portal-membership-confirmed:${memberId}`,
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Shared finalize step. Fires once a submission is billable: for
// membership_request that's cardOnFile alone (no per-booking dates to
// confirm — a recurring schedule, not a date range, per the decision not
// to invent a dates-confirmed step for it); for service_request/
// overnight_request that's cardOnFile AND datesConfirmedAt, whichever
// completes second. Two trigger points call this: confirmCardOnFile (after
// a card is confirmed — member-scoped, so it must check every one of that
// member's pending submissions, not just one) and markDatesConfirmed
// (below, submission-scoped).
//
// The idempotency flag (billingFinalized) lives on the SUBMISSION, not
// billing — a member can have multiple submissions over time, each needing
// its own independent claim, unlike referralCreditChecked (a true
// once-per-member flag). Same transaction-claim shape as
// finalizeNewMemberReferralDiscount otherwise: the flag is flipped INSIDE
// the transaction that reads it, before any side effect runs, so a
// mid-flight failure after the claim can't cause an automatic retry to
// double-charge — it's a durably recorded, manually-resolved problem
// instead (see the try/catch below), same posture as that existing pattern.
// ─────────────────────────────────────────────────────────────────────────
async function finalizeSubmissionIfReady(submissionId, { viaExplicitRetry = false } = {}) {
  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub || !sub.memberId) return { ready: false };
  // Explicit type check, not incidental status-vocabulary safety. Once the
  // gate below also accepts 'pending' — a status value plenty of OTHER
  // submission types use for their own unrelated purposes — status alone
  // no longer implies "this is a request finalize should ever touch."
  if (!['membership_request', 'service_request', 'overnight_request'].includes(sub.type)) {
    return { ready: false };
  }
  // 'account_created' (net-new, went through completeMeetGreetAndCreateAccount)
  // and 'pending' (portal-submitted by an existing member — memberId is
  // already set at creation there, so it never passes through that
  // function, or through any status transition, before reaching here) are
  // both eligible for a normal, not-yet-finalized run.
  //
  // 'confirmed' is ALSO eligible, but only for a retry (retryFinalizeSubmission)
  // where the PRIOR attempt got all the way to confirming and only the
  // notification failed afterward (finalizeErrorKind === 'email_failed'), or
  // the SERVICE/OVERNIGHT immediate charge failed (finalizeErrorKind ===
  // 'charge_failed' AND type isn't membership_request — see
  // runServiceOrOvernightCharge, which never blocks 'confirmed' on a failed
  // charge). Every step below is safely re-runnable on a second pass — the
  // subscription-creation guard, chargeCustomerCard's own alreadyCharged
  // short-circuit (verified safe for the email_failed case: the prior
  // successful charge's lastChargeAttempt.status:'charged' is already
  // durable by the time a fresh invocation re-reads it, so this returns
  // cleanly rather than re-charging), sendEmail's own idempotencyKey — so
  // re-running the WHOLE pipeline is simpler and no less safe than a
  // narrower path would have been.
  //
  // A MEMBERSHIP charge_failed (runChargeCurrentMonthWalks throwing) is
  // different — that exception propagates, not swallowed, so it never
  // reaches 'confirmed' at all; it's already covered by the ordinary
  // 'pending'/'account_created' branch above, same as any other stuck
  // exception. Its finalizeErrorKind is still 'charge_failed' (marked by
  // runChargeCurrentMonthWalks itself, at the one point inside it where a
  // real Stripe charge attempt fails — see that function's own
  // paymentIntents.create catch), which matters to retryFinalizeSubmission's
  // 24-hour check below, just not to this gate.
  //
  // charge_failed's TIMING (as opposed to whether it's eligible at all) is
  // gated by retryFinalizeSubmission itself, not here — this function has
  // no way to distinguish "genuinely eligible" from "the Stripe idempotency
  // key hasn't expired yet" on its own, since that's a property of time
  // elapsed, not of anything in this doc's status. See
  // retryFinalizeSubmission for why: within 24h of the original failure,
  // Stripe's idempotencyKey either replays the cached failure or errors on
  // a parameter mismatch — never a genuine new charge attempt — so
  // retrying that soon would accomplish nothing. After 24h the key has
  // expired and a retry becomes a real new charge attempt against whatever
  // the member's CURRENT default payment method is.
  //
  // viaExplicitRetry gates every charge_failed path here, regardless of
  // status — passed only by retryFinalizeSubmission, after ITS OWN 24h
  // check and the dashboard's confirm() dialog naming the amount. Every
  // OTHER caller (confirmCardOnFile, markDatesConfirmed) omits it, so it
  // defaults to false. This matters specifically for MEMBERSHIP: a
  // membership charge_failed propagates, not swallowed, so it never reaches
  // 'confirmed' — it sits at 'pending'/'account_created', indistinguishable
  // by status alone
  // from a submission that's never been attempted at all. Without this
  // check, confirmCardOnFile's card-on-file trigger — which has no confirm()
  // dialog and no 24h/manual-charge check of its own — would silently
  // re-attempt the SAME charge the instant the member updates their card,
  // with nothing standing between that and a double charge if an admin had
  // already resolved it manually in Stripe and forgotten to Dismiss. A
  // SERVICE/OVERNIGHT charge_failed can't hit this same gap today (it only
  // ever sits at 'confirmed', which confirmCardOnFile's pending/
  // account_created query never returns, and markDatesConfirmed refuses to
  // run twice via its own datesConfirmedAt check) — but gating it here too,
  // not just in the 'confirmed' branch below, keeps this function correct
  // on its own rather than depending on both of those callers' incidental
  // shapes to stay safe.
  const hasUnresolvedChargeFailed = sub.finalizeErrorKind === 'charge_failed';
  const statusEligible =
    (['pending', 'account_created'].includes(sub.status) && (!hasUnresolvedChargeFailed || viaExplicitRetry))
    || (sub.status === 'confirmed' && sub.finalizeErrorKind === 'email_failed')
    || (sub.status === 'confirmed' && hasUnresolvedChargeFailed && viaExplicitRetry);
  if (!statusEligible) return { ready: false };

  const billingSnap = await billingRef(sub.memberId).get();
  const billingData = billingSnap.data() || {};
  const cardOnFile = billingData.cardOnFile === true;
  const isMembership = sub.type === 'membership_request';
  const datesReady = isMembership || !!sub.datesConfirmedAt;
  // Membership genuinely cannot proceed without a card — Stripe subscription
  // creation requires a payment method attached, so this stays a hard wait
  // until the member adds one (portal-account.html's own "waiting on a
  // card" notice covers that case for the member). It's flagged for admin
  // too, same as the service/overnight "no card" case below — without this,
  // a stalled membership request was invisible until someone happened to
  // open the Requests view; there was no email and no badge. Never
  // overwrites an existing, still-unresolved needsReview reason, same
  // posture as every other needsReview write in this file.
  if (isMembership && !cardOnFile) {
    if (!billingData.needsReview) {
      try {
        await billingRef(sub.memberId).set({
          needsReview: true, needsReviewReason: 'no_card_on_file',
        }, { merge: true });
      } catch (e) {
        console.error(`finalizeSubmissionIfReady: failed to flag no_card_on_file for ${sub.memberId}:`, e.message);
      }
    }
    return { ready: false };
  }
  // A one-time service/overnight booking has no such technical requirement:
  // the charge (immediate, via runServiceOrOvernightCharge, or scheduled
  // 24h out) already tolerates failing without undoing the booking. A
  // missing card here used to block the ENTIRE confirmation — no
  // reservation, no email, no way to notice or retry — rather than just the
  // eventual charge. It no longer blocks anything; the missing card is
  // flagged for admin instead (see the needsReview write below), and the
  // confirmation email says a card is still needed.
  if (!datesReady) return { ready: false };

  const claimed = await db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(subRef);
    const fresh = freshSnap.data();
    if (!fresh || fresh.billingFinalized) return false;
    tx.set(subRef, { billingFinalized: true }, { merge: true });
    return true;
  });
  if (!claimed) return { ready: false, alreadyClaimed: true };

  // From here on: run the existing charge logic, then send the
  // confirmation email, then mark 'confirmed'. Errors are recorded, not
  // thrown back to the caller — confirmCardOnFile and markDatesConfirmed
  // must still report success for the write THEY made; a downstream charge
  // failure is a distinct, separately-surfaced problem. Recorded in TWO
  // places, same as every other needsReview-worthy failure in this file
  // (createMembershipSubscription, chargeScheduledReservations): on the
  // submission itself (finalizeError — request-scoped detail, which
  // booking/what failed) AND on the member's billing doc (needsReview —
  // so this ALSO surfaces on the existing Members-table badge, not just
  // wherever the Requests view chooses to show finalizeError).
  try {
    let emailResult;
    // Populated two ways: directly, for the service/overnight branch, on a
    // failed immediate charge (runServiceOrOvernightCharge's own catch
    // never rethrows — a failed charge must never block confirming the
    // booking, matching confirmServiceRequest/confirmOvernight's original
    // posture); or via the outer catch below, for a membership charge
    // failure — runChargeCurrentMonthWalks's own throw DOES still propagate
    // out of this try block (unlike the service/overnight case), so it's
    // this function's outer catch, not this variable, that ends up
    // recording it — see that catch's own comment.
    let chargeFailedMessage = null;
    if (isMembership) {
      const subResult = await runCreateMembershipSubscription(submissionId, sub.memberId);
      if (!subResult.skipped) {
        await runGenerateInitialWalks(submissionId, sub.memberId);
        // Not locally wrapped — runChargeCurrentMonthWalks marks
        // e.isChargeFailure itself now, at the one point inside it where a
        // real Stripe charge attempt fails (see its own paymentIntents.create
        // catch), so whatever it throws already carries the right
        // classification by the time it reaches the outer catch below. A
        // brand-new membership's first charge failing still leaves the
        // WHOLE finalize stuck (subscription + walks + this charge, as one
        // unit, never reaching 'confirmed') rather than letting it through
        // as "confirmed but unpaid" the way service/overnight can — that's
        // a bigger, deliberate-if-wanted behavior change this isn't making,
        // unaffected by where the marker gets set.
        await runChargeCurrentMonthWalks(sub.memberId);
      }
      emailResult = await sendMembershipConfirmationEmail(sub.memberId, submissionId);
    } else {
      // No "No card on file" flag here any more: every walk and pet sitting
      // booking is charged later by chargeScheduledReservations, and that is
      // where a missing card is flagged — when the charge actually comes
      // due, not the moment admin confirms (a new member usually hasn't had
      // the chance to add one yet). The confirmation email still asks them to.
      const chargeResult = await runServiceOrOvernightCharge(sub, submissionId, sub.memberId, sub);
      emailResult = await sendServiceOrOvernightConfirmationEmail(sub, submissionId, sub.memberId, sub, chargeResult, cardOnFile);
      if (chargeResult.paymentStatus === 'failed') {
        chargeFailedMessage = `Charge failed: ${chargeResult.chargeError || 'unknown error'}`;
      }
    }
    // Clears any PRIOR finalizeError/finalizeErrorAt/finalizeErrorKind —
    // this path is also what a successful retry after a fixed failure runs
    // through (see finalizeSubmissionIfReady's status gate below, which
    // specifically allows a 'confirmed' + kind:'email_failed' submission
    // back in here), and a stale error left on an otherwise-resolved
    // request would keep showing in Needs Attention forever with nothing
    // left to actually fix.
    await subRef.set({
      status: 'confirmed', confirmedAt: FieldValue.serverTimestamp(),
      finalizeError: null, finalizeErrorAt: null, finalizeErrorKind: null,
    }, { merge: true });

    // Both checked AFTER the write above, not before — recordFinalizeFailure
    // sets finalizeError, and that write unconditionally clears it (the
    // clear is what lets a successful retry resolve its OWN prior error).
    // Setting it first would just have it wiped out by the very next line.
    // Neither ever blocks 'confirmed' from being set: a failed charge or a
    // failed confirmation email are both real problems worth a human
    // noticing, but neither undoes a booking that otherwise went through —
    // same posture confirmServiceRequest/confirmOvernight always had (an
    // alert(), never a rollback). sendEmail specifically never throws on
    // its own (every caller treats a failed send as a warning — see
    // functions/lib/email.js), so without this check a failed confirmation
    // email would pass through this try block completely silently.
    //
    // kind: charge_failed takes priority over email_failed when (rarely)
    // both happen in the same run — it's the more consequential of the two
    // (real money didn't move, vs. it did and only the notification
    // didn't), and it's the one with the 24-hour retry restriction
    // (retryFinalizeSubmission), so it shouldn't lose out to email_failed
    // (no such restriction) if a caller only checked the stored kind
    // without also checking the message text.
    const finalizeWarnings = [];
    let finalizeErrorKind = null;
    if (chargeFailedMessage) {
      finalizeWarnings.push(chargeFailedMessage);
      finalizeErrorKind = 'charge_failed';
    }
    if (emailResult && emailResult.ok === false) {
      finalizeWarnings.push(`Confirmation email failed to send: ${emailResult.error}`);
      if (!finalizeErrorKind) finalizeErrorKind = 'email_failed';
    }
    if (finalizeWarnings.length) {
      await recordFinalizeFailure(subRef, sub.memberId, finalizeWarnings.join(' '), finalizeErrorKind);
    }
  } catch (e) {
    // e.isChargeFailure is set only inside runChargeCurrentMonthWalks's own
    // paymentIntents.create() catch, at the exact point a real Stripe charge
    // attempt just failed (and currentMonthCharge.amount/failedAt were just
    // written there too, in that same catch — so kind:'charge_failed' below
    // always has both). That function's five PRE-charge throws (no time
    // slot, walk generation failed, no Stripe customer, no payment method,
    // no unit_amount) never reach that catch and carry no marker, so they
    // fall through to 'exception' here same as subscription creation, walk
    // generation, or anything else reaching this catch (the service/
    // overnight branch doesn't reach this catch for a charge failure at
    // all — see runServiceOrOvernightCharge) — none of those ever attempted
    // to move money, so none of them carry the same-key-retry risk a real
    // charge_failed does.
    await recordFinalizeFailure(subRef, sub.memberId, e.message, e.isChargeFailure ? 'charge_failed' : 'exception');
  }

  return { ready: true };
}

// Records a finalize-step failure durably in the two places an admin might
// look: finalizeError on the submission itself (request-scoped — which
// booking, what failed), and needsReview on the member's billing doc (so
// it also surfaces on the existing Members-table badge — renderBillingBadge,
// admin/dashboard.html). Never overwrites an existing, still-unresolved
// needsReview reason — an admin already looking at one flagged problem for
// this member shouldn't have it silently swapped for a different one.
// kind: 'exception' | 'charge_failed' | 'email_failed' — always written in
// the SAME set() call as finalizeError, never as a follow-up write, so a
// doc can never carry an error with no kind (the dashboard branches its
// entire Retry-vs-Dismiss-only treatment on this field). Callers must pass
// one; there is no default.
async function recordFinalizeFailure(subRef, memberId, message, kind) {
  console.error(`finalizeSubmissionIfReady (${kind}): ${message}`);
  await subRef.set({
    finalizeError: message, finalizeErrorAt: FieldValue.serverTimestamp(),
    finalizeErrorKind: kind,
    // Clears the claim so a retry (retryFinalizeSubmission, or the next
    // organic confirmCardOnFile/markDatesConfirmed trigger) can actually
    // run finalizeSubmissionIfReady's body again — see that function's own
    // transaction-claim comment. Safe now that runCreateMembershipSubscription
    // has its own idempotency guard (the one Stripe call in the finalize
    // path that didn't already have one); every other step here
    // (chargeCustomerCard, runChargeCurrentMonthWalks, walk-doc creation,
    // sendEmail) was already retry-safe on its own.
    //
    // Clearing this is harmless even for kind:'charge_failed', which never
    // becomes retryable regardless (see finalizeSubmissionIfReady's status
    // gate and retryFinalizeSubmission's own explicit rejection of that
    // kind) — an unclaimed flag on a submission nothing will re-enter
    // through isn't a hazard, just an unused door.
    billingFinalized: false,
  }, { merge: true }).catch(() => {});
  try {
    const billingSnap = await billingRef(memberId).get();
    if (!billingSnap.data()?.needsReview) {
      await billingRef(memberId).set({
        needsReview: true, needsReviewReason: 'finalize_charge_failed',
      }, { merge: true });
    }
  } catch (writeErr) {
    console.error(`finalizeSubmissionIfReady: failed to write needsReview for ${memberId}:`, writeErr.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Admin-triggered retry for a request stuck with a recorded finalizeError.
// Distinct from dismissing a needsReview/finalizeError flag: dismiss means
// "I fixed this manually, stop flagging it" (a plain field clear, no code
// runs); this means "run finalize again and see if it goes through now."
// Requires an existing finalizeError so it can't be used to force-finalize
// something that was never actually attempted or flagged — same
// precondition-gating posture as every other admin action in this file.
// Gated on STILL having finalizeError rather than just existing, since a
// stale/dismissed one shouldn't be retryable.
//
// kind: 'charge_failed' gets an EXTRA check, HERE, not just left to
// finalizeSubmissionIfReady's own status gate — this function is directly
// callable, so the dashboard's own gating is not a security or correctness
// boundary on its own. Covers TWO distinct Stripe idempotency keys, one per
// type: service/overnight's charge (chargeCustomerCard) uses
// `charge-saved-card:${chargeKey}:${attemptNo}`; membership's monthly charge
// (runChargeCurrentMonthWalks) uses
// `current-month-walks:${memberId}:${periodKey}:${monthAttemptNo}` —
// unrelated to any submissionId, since it bills the member's whole month, not
// one request.
//
// Both keys are now scoped to the ATTEMPT. They used to be constant per
// charge, which meant a retry inside Stripe's 24-hour key lifetime could only
// replay the cached failure (or error on a parameter mismatch if the payment
// method had changed) — so this check used to enforce a full 24-hour wait,
// purely to stop an admin "retrying" into a guaranteed no-op. That reason is
// gone: a retry now genuinely reaches the card. What remains is a short
// pacing rail, MANUAL_CHARGE_RETRY_MIN_MINUTES.
//
// It has never been what prevents a double-charge, and that matters more now
// than it did — this function has no way to know whether the admin already
// charged the booking manually in Stripe in the meantime (that happens
// entirely outside this codebase; nothing here observes it), and the retry
// that used to no-op will now take real money. That protection is the
// dashboard's confirm() dialog, shown before this is ever called, asking
// the admin to actively confirm they haven't already charged manually.
// See chargeCustomerCard's idempotencyKey comment for the underlying
// mechanism this is all working around.
// ─────────────────────────────────────────────────────────────────────────
exports.retryFinalizeSubmission = onCall({
  secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');

  const subSnap = await db.collection('submissions').doc(submissionId).get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  // Also allowed with no recorded finalizeError at all: a request whose
  // dates were confirmed (or, for membership, whose account was created)
  // but that never actually reached 'confirmed' — the silent cardOnFile
  // gate finalizeSubmissionIfReady used to have (before service/overnight
  // bookings could confirm without a card) left exactly this state with
  // NOTHING recorded to retry, on top of the ordinary recorded-failure
  // case below. Scoped narrowly (still-pending/account_created, one of the
  // three types finalize ever handles) so this can't be used to re-run an
  // already-confirmed or declined request.
  const neverFinalized = ['membership_request', 'service_request', 'overnight_request'].includes(sub.type)
    && ['pending', 'account_created'].includes(sub.status);
  if (!sub.finalizeError && !neverFinalized) {
    throw new HttpsError('failed-precondition', 'This request has no recorded finalize failure to retry.');
  }
  if (sub.finalizeErrorKind === 'charge_failed') {
    // Gated on kind alone, not also on status === 'confirmed' — a
    // membership charge failure (runChargeCurrentMonthWalks throwing,
    // caught and re-marked above) never reaches 'confirmed' at all, it
    // stays at 'pending'/'account_created' the same as any other stuck
    // exception. The 24h risk this check exists for doesn't care what
    // status the doc is sitting at; it cares how long ago Stripe actually
    // processed the failed charge attempt.
    //
    // The failure timestamp lives in a different place depending on type:
    // service/overnight's charge (chargeCustomerCard) writes lastChargeAttempt
    // onto the SUBMISSION; membership's (runChargeCurrentMonthWalks) writes
    // currentMonthCharge onto the MEMBER's billing subdoc — that one charges
    // a member's monthly total, not any single submission, so it was never
    // going to live on this doc. No timestamp at all shouldn't happen —
    // finalizeErrorKind only ever becomes 'charge_failed' at the exact spot
    // each side writes its own failedAt in the same breath (chargeCustomerCard,
    // runChargeCurrentMonthWalks's paymentIntents.create catch) — but if it's
    // somehow missing, reject — the risk here is a double-charge, so "can't
    // verify 24h have passed" defaults to the same outcome as "24h haven't
    // passed."
    const isMembership = sub.type === 'membership_request';
    let failedAtRaw = null;
    if (isMembership) {
      const billingSnap = await billingRef(sub.memberId).get();
      failedAtRaw = billingSnap.data()?.currentMonthCharge?.failedAt || null;
    } else {
      failedAtRaw = sub.lastChargeAttempt?.failedAt || null;
    }
    const failedAt = failedAtRaw?.toDate ? failedAtRaw.toDate() : null;
    const minutesSinceFailure = failedAt ? (Date.now() - failedAt.getTime()) / (60 * 1000) : null;
    // A MISSING timestamp now passes, where it used to reject. That reversal
    // is deliberate and follows from the key change: the old block existed
    // because a retry inside 24h could only ever replay Stripe's cached
    // decline, so "can't prove 24h elapsed" had to default to "don't bother."
    // With a per-attempt key there is no replay window to be inside of, and
    // the double-charge protections named on MANUAL_CHARGE_RETRY_MIN_MINUTES
    // never depended on this timestamp. Rejecting on a missing one would now
    // only wedge a legitimate retry for a reason that no longer exists.
    if (minutesSinceFailure !== null && minutesSinceFailure < MANUAL_CHARGE_RETRY_MIN_MINUTES) {
      throw new HttpsError('failed-precondition', `This charge failed less than ${MANUAL_CHARGE_RETRY_MIN_MINUTES} minutes ago. Give it a few minutes before retrying — if the card itself is the problem, it needs fixing first, since an immediate retry will just decline again.`);
    }
  }

  // viaExplicitRetry: true — this IS the explicit-retry path
  // finalizeSubmissionIfReady's own gate requires for a charge_failed doc,
  // on top of (not instead of) the 24h check just above and the dashboard's
  // confirm() dialog before this was ever called.
  const result = await finalizeSubmissionIfReady(submissionId, { viaExplicitRetry: true });
  if (!result.ready) {
    throw new HttpsError('failed-precondition', "This request isn't currently eligible to finalize — card and dates may no longer both be ready, or it may already be finalized.");
  }
  return result;
});

// ─────────────────────────────────────────────────────────────────────────
// Splits "dates confirmed" from "charged" for service_request/
// overnight_request. Previously one client-side action
// (confirmServiceRequest/confirmOvernight) reviewed dates, wrote the
// walk/overnights doc, AND charged, all together. Under the new flow a
// net-new service_request client has no card on file yet at this point —
// so "dates locked in" and "billable" are no longer always the same
// moment. This writes the reviewed values and creates the walk/overnights
// doc (same as before, see runServiceOrOvernightBookingDoc), but the
// charge itself is deferred to finalizeSubmissionIfReady, which only fires
// once a card is confirmed too.
//
// For a RETURNING member (portal-submitted service_request, or any
// overnight_request — both always have an existing card in billing
// already), finalize fires in this same call, so the end result is
// unchanged in practice from today — just routed through the shared
// finalize path instead of charging inline.
//
// `reviewed` values are admin-reviewed and passed in exactly as
// confirmServiceRequest/confirmOvernight's own review UI computes them
// today (rev-service, rev-start, rev-end, rev-total-override, visit-
// schedule review) — this function doesn't re-derive pricing or re-run the
// review logic, it commits what the admin already reviewed. Same division
// of responsibility as completeMeetGreetAndCreateAccount's `overrides`.
//
// DIFFERENCE FROM TODAY: startDate/endDate are built as noon UTC
// (`${dateStr}T12:00:00Z`), not noon in the admin's browser timezone like
// confirmServiceRequest/confirmOvernight's own startDate/endDate fields
// currently are. Same calendar date either way; only the exact stored
// instant changes. This matches the convention the walk-doc write already
// uses elsewhere (generateWalksForMember, and confirmServiceRequest's OWN
// walk-doc block, per its comment: "NOT startDate ... which is noon in the
// admin's OWN browser timezone, not UTC") — a real, deliberate fix to an
// existing inconsistency, not an accidental one.
// ─────────────────────────────────────────────────────────────────────────
exports.markDatesConfirmed = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const {
    submissionId, service, startDate: startDateStr, endDate: endDateStr,
    timeSlot, extraPet, medication, visitSchedule, overnightVisitPlan, amountInDollars, unitCount,
    travelDiscountApplied, travelDiscountPercent, addOnDropIns: rawAddOnDropIns,
  } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');
  if (typeof amountInDollars !== 'number' || amountInDollars < 0) {
    throw new HttpsError('invalid-argument', 'amountInDollars must be a non-negative number.');
  }

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  if (!['service_request', 'overnight_request'].includes(sub.type)) {
    throw new HttpsError('failed-precondition', `markDatesConfirmed doesn't apply to type "${sub.type}".`);
  }
  if (!sub.memberId) {
    throw new HttpsError('failed-precondition', 'This request has no linked account.');
  }
  if (sub.status === 'declined') {
    throw new HttpsError('failed-precondition', 'This request was declined.');
  }
  if (sub.datesConfirmedAt) {
    throw new HttpsError('failed-precondition', 'Dates were already confirmed for this request.');
  }

  const startDate = startDateStr ? Timestamp.fromDate(new Date(`${startDateStr}T12:00:00Z`)) : (sub.startDate || null);
  const endDate = endDateStr ? Timestamp.fromDate(new Date(`${endDateStr}T12:00:00Z`)) : (sub.endDate || null);

  // Paid drop-in visits added onto an overnight stay (see pricing.js's
  // calculateAddOnDropInTotal). The client already priced them into
  // amountInDollars; this only checks the shape, since the same list is
  // what the walker gets scheduled for and paid on. Every day must fall
  // within the stay, start and return day included.
  let addOnDropIns = null;
  if (Array.isArray(rawAddOnDropIns) && rawAddOnDropIns.length) {
    const { resolveServiceKey } = await import('./pricing.js');
    const { VISIT_SLOTS } = await import('./visit-slots.js');
    if (resolveServiceKey(service || sub.service) !== 'overnight-stay') {
      throw new HttpsError('invalid-argument', 'Add-on drop-in visits only apply to an overnight stay.');
    }
    const stayStart = startDate ? isoDateStr(startDate.toDate()) : null;
    const stayEnd = endDate ? isoDateStr(endDate.toDate()) : null;
    addOnDropIns = rawAddOnDropIns.map((d) => {
      const visits = Number(d?.visits);
      if (!Number.isInteger(visits) || visits < 0 || visits > 10) {
        throw new HttpsError('invalid-argument', 'Add-on drop-in visit counts must be whole numbers from 0 to 10.');
      }
      const date = typeof d?.date === 'string' ? d.date : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !stayStart || !stayEnd || date < stayStart || date > stayEnd) {
        throw new HttpsError('invalid-argument', `Add-on drop-in date ${date || '(blank)'} is outside the stay.`);
      }
      const slots = Array.isArray(d.slots) && d.slots.length === visits && d.slots.every((sl) => VISIT_SLOTS.includes(sl))
        ? d.slots
        : Array(visits).fill('midday');
      return { date, visits, slots };
    }).filter((d) => d.visits > 0).sort((a, b) => (a.date < b.date ? -1 : 1));
    if (!addOnDropIns.length) addOnDropIns = null;
  }

  // Holiday rate (pricing.js): which holiday dates this booking touches and
  // what the surcharge came to, for a request submitted after the rate
  // started. Stamped onto the booking so walker pay and the confirmation
  // email read the dates in force at confirmation, never a later edit of
  // HOLIDAY_WINDOWS. Like everything else here it doesn't re-check the
  // client's amountInDollars (which already includes it).
  let holidayRate = null;
  // A founding client's locked rates (ratesLockedThrough on the member doc)
  // are stamped on the booking, so its emails show the price it was sold at.
  let ratesLocked = false;
  {
    const { calculateHolidaySurcharge, isHolidayRateRequest, ratesLockedFor, LOCKED_PRICE_DATE_MS } = await import('./pricing.js');
    const lockSnap = await db.collection('members').doc(sub.memberId).get();
    ratesLocked = ratesLockedFor(lockSnap.data(), sub.createdAt || null);
    const h = calculateHolidaySurcharge({
      serviceKey: service || sub.service,
      startDate: startDate ? isoDateStr(startDate.toDate()) : null,
      endDate: endDate ? isoDateStr(endDate.toDate()) : null,
      dropInSchedule: Array.isArray(visitSchedule) ? visitSchedule : null,
      visitsPerDay: parseInt(sub.visitsPerDay, 10) || 1,
      addOnDropIns,
      eligible: isHolidayRateRequest(sub.createdAt),
      requestedAt: ratesLocked ? LOCKED_PRICE_DATE_MS : sub.createdAt || null,
    });
    if (h.total > 0) holidayRate = { percent: h.percent, dates: h.dates, nights: h.nights, visits: h.visits, amount: h.total };
  }

  const reviewed = {
    service: service || sub.service,
    startDate, endDate,
    timeSlot: timeSlot ?? sub.timeSlot ?? null,
    extraPet: !!extraPet, medication: !!medication,
    visitSchedule: visitSchedule || null,
    // Overnight-stay-only, and NEVER persisted onto the overnights doc
    // itself (see generateOvernightVisits) — a separate field from
    // visitSchedule specifically so it can never be mistaken for the field
    // calculateOvernightPayout keys off. Only used, transiently, to seed
    // that reservation's `visits` array at creation time.
    overnightVisitPlan: overnightVisitPlan || null,
    ratesLocked,
    amountInDollars,
    // Carried through to whichever doc chargeCustomerCard eventually reads
    // (submission, directly via the {...reviewed} merge below, or the
    // overnights doc — see runServiceOrOvernightBookingDoc) — the marker
    // chargeCustomerCard's Friends & Family guard checks. Not re-derived or
    // validated here: the client already decided this when it computed
    // amountInDollars, and this function has never re-derived that number
    // either (see this function's own top-level comment).
    travelDiscountApplied: !!travelDiscountApplied,
    travelDiscountPercent: typeof travelDiscountPercent === 'number' ? travelDiscountPercent : 0,
    // Only meaningful for the "overnight-stay via service_request" charge
    // branch's confirmation email (portal-service-confirmed's unitCount —
    // nights stayed). Passed through from the client's own
    // calculateServiceTotal() call rather than re-derived here: pricing.js's
    // day-counting formula for that template isn't duplicated server-side,
    // so re-deriving it here risks silently disagreeing with the number the
    // client actually priced the charge on. Defaults to 1 wherever it
    // doesn't apply (walk, drop-in, overnight_request all ignore it).
    unitCount: typeof unitCount === 'number' && unitCount > 0 ? unitCount : 1,
    // Persisted onto the submission (via the merge below) as well as the
    // overnights doc, since finalizeSubmissionIfReady rebuilds the
    // confirmation email from the submission, not from this object.
    addOnDropIns,
    holidayRate,
  };

  await runServiceOrOvernightBookingDoc(sub, submissionId, sub.memberId, reviewed);

  await subRef.set({
    ...reviewed,
    // Legacy field-name mirrors, written alongside the canonical ones
    // above — admin/dashboard.html's read-only post-confirmation display
    // (the static field list shown once status is 'confirmed'/'declined',
    // NOT the review UI, which already reads the canonical names) still
    // reads estimatedTotal for both types, and addonExtraPet/addonMedication
    // for overnight_request specifically. Each type's own original public/
    // portal form used a different name for the same value at creation
    // time (service-request.html: extraPet/medication/estimatedTotal;
    // portal-request-extras.html: addonExtraPet/addonMedication/
    // estimatedTotal) — that display code reads whichever name its type
    // originally used and was never updated for what this function
    // introduced. Writing both here is simpler and less error-prone than
    // hunting down and changing every reader; `reviewed` above stays the
    // single internal contract everywhere else (runServiceOrOvernightBookingDoc,
    // runServiceOrOvernightCharge, the confirmation email) — only this
    // Firestore write also mirrors the legacy names.
    estimatedTotal: amountInDollars,
    ...(sub.type === 'overnight_request' ? { addonExtraPet: reviewed.extraPet, addonMedication: reviewed.medication } : {}),
    datesConfirmedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  const finalizeResult = await finalizeSubmissionIfReady(submissionId);
  return { success: true, ...finalizeResult };
});

// ─────────────────────────────────────────────────────────────────────────
// Re-sends a booking confirmation for an ALREADY-confirmed walk or overnight/
// check-in reservation — e.g. the member says they never got it, or admin
// wants to nudge someone who still hasn't added a card. Unlike the original
// send (sendServiceOrOvernightConfirmationEmail), which runs at confirm time
// with the `reviewed` review-screen data already in scope, this rebuilds the
// template data entirely from the persisted walks/{id} or overnights/{id}
// doc — everything either template needs is already stored there, so there's
// nothing for the admin caller to re-supply beyond which record. needsCard
// is read live off billing rather than reused from the original send, so a
// member who's added a card since then correctly stops seeing that button.
// Always a genuinely new send: the idempotencyKey is unique per call (not
// reused from the original booking-confirmed:${submissionId} key), since the
// whole point is to send again, not to hit sendEmail's own dedupe guard.
exports.resendBookingConfirmationEmail = onCall({
  secrets: [RESEND_API_KEY],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { recordType, id } = request.data || {};
  if (recordType !== 'walk' && recordType !== 'overnight') {
    throw new HttpsError('invalid-argument', 'recordType must be "walk" or "overnight".');
  }
  if (!id) throw new HttpsError('invalid-argument', 'id is required.');

  const { SERVICE_PRICES } = await import('./pricing.js');
  const recordRef = db.collection(recordType === 'walk' ? 'walks' : 'overnights').doc(id);
  const recordSnap = await recordRef.get();
  const record = recordSnap.data();
  if (!record) throw new HttpsError('not-found', `${recordType === 'walk' ? 'Walk' : 'Reservation'} not found.`);
  if (!record.memberId) throw new HttpsError('failed-precondition', 'This record has no member attached.');

  const memberSnap = await db.collection('members').doc(record.memberId).get();
  const member = memberSnap.data();
  if (!member || !member.email) {
    throw new HttpsError('failed-precondition', 'This member has no email on file.');
  }
  const firstName = (member.name || '').trim().split(/\s+/)[0] || 'there';
  const petNames = (Array.isArray(member.dogs) ? member.dogs : []).map((d) => d && d.name).filter(Boolean);

  const billingSnap = await billingRef(record.memberId).get();
  const needsCard = !billingSnap.data()?.stripeCustomerId;
  const addCardUrl = `${BUSINESS_PORTAL_ORIGIN}/portal-account?addCard=1`;

  let template, data;
  if (recordType === 'walk') {
    template = 'walk-confirmed';
    data = {
      firstName, dogNames: petNames,
      walkTypeLabel: record.extended ? 'Extended Walk' : 'Standard Walk',
      durationMinutes: record.extended ? 45 : 30,
      walks: [{ dateStr: record.date?.toDate ? isoDateStr(record.date.toDate()) : null, slot: record.timeSlot || null }],
      needsCard, addCardUrl,
    };
  } else {
    // Both overnight-stay and drop-in-visit reservations live in the same
    // overnights collection with the same shape (see the unified booking
    // flow this file's top-of-file comment describes) and both use this one
    // template — see sendServiceOrOvernightConfirmationEmail's identical
    // isOvernightRequest-or-isCheckin branch above.
    const isCheckin = record.serviceType === 'drop-in-visit' || record.serviceType === 'checkin';
    // Same itemized order as the original send. The overnights doc doesn't
    // keep the discount percent, so it's read back from the submission;
    // any mismatch still reconciles via buildStayOrder's adjustment line.
    let subData = null;
    if (record.submissionId) {
      try {
        subData = (await db.collection('submissions').doc(record.submissionId).get()).data() || null;
      } catch (e) {
        console.error(`resendBookingConfirmation: couldn't read submission for overnight ${id}:`, e.message);
      }
    }
    const confirmedTotal = typeof record.confirmedTotalCents === 'number' ? record.confirmedTotalCents / 100 : null;
    // Once the charge has run, the credits it actually took are on whichever
    // doc it charged: the reservation (the scheduled charge), or the
    // submission for a public-form overnight charged at confirm before
    // 2026-09-27. Before that, previewed the same way as the original send.
    const chargedDoc = record.chargeAttempt?.status === 'charged' ? record
      : (!record.chargePending && subData?.lastChargeAttempt?.status === 'charged') ? subData
      : null;
    const credits = chargedDoc
      ? { creditApplied: (chargedDoc.referralCreditApplied || 0) + (chargedDoc.giftPackageApplied || 0), referralDiscountApplied: chargedDoc.referralDiscountApplied || 0 }
      : await previewChargeCredits(record.memberId, confirmedTotal || 0, giftBookingFromOvernight(record));
    const hasCredits = credits.creditApplied > 0 || credits.referralDiscountApplied > 0;
    const chargedAt = chargedDoc?.lastChargedAt?.toDate ? chargedDoc.lastChargedAt.toDate() : null;
    let order = null;
    if (!isCheckin) {
      try {
        order = await buildStayOrder({
          startDate: record.startDate, endDate: record.endDate,
          extraPet: !!record.extraPet, medication: !!record.medication,
          addOnDropIns: record.addOnDropIns,
          holidayRate: record.holidayRate || null,
          requestedAt: record.requestedAt || record.confirmedAt || null,
          ratesLocked: record.ratesLocked === true,
          totalDollars: confirmedTotal ?? undefined,
          travelDiscountPercent: record.travelDiscountApplied ? (subData?.travelDiscountPercent || 0) : 0,
          referralDiscountApplied: credits.referralDiscountApplied,
          creditApplied: credits.creditApplied,
          totalLabel: chargedDoc ? 'Total charged' : hasCredits ? 'Total to be charged' : 'Total',
        });
      } catch (e) {
        console.error(`resendBookingConfirmation: couldn't build order for overnight ${id}:`, e.message);
      }
    }
    template = 'portal-reservation-confirmed';
    data = {
      firstName, petNames,
      serviceLabel: SERVICE_PRICES[record.serviceType]?.name || record.serviceType,
      startDateStr: record.startDate?.toDate ? isoDateStr(record.startDate.toDate()) : null,
      endDateStr: record.endDate?.toDate ? isoDateStr(record.endDate.toDate()) : null,
      totalDollars: confirmedTotal,
      creditApplied: credits.creditApplied,
      referralDiscountApplied: credits.referralDiscountApplied,
      alreadyCharged: !!chargedDoc,
      chargeDateStr: chargedAt ? isoDateStr(chargedAt)
        : record.chargeScheduledFor?.toDate ? isoDateStr(record.chargeScheduledFor.toDate()) : null,
      chargeBeforeStart: record.chargeTiming === '48h_before_start',
      visitSchedule: isCheckin ? record.visitSchedule || null : null,
      addOnDropIns: record.addOnDropIns || null,
      stayPlan: isCheckin ? null : buildStayPlan(record),
      order,
      needsCard, addCardUrl,
    };
  }

  const result = await sendEmail({
    to: member.email,
    template,
    data: { ...data, ...(await portalSetupForMember(record.memberId, member.email, needsCard)) },
    idempotencyKey: `booking-confirmed:resend:${recordType}:${id}:${Date.now()}`,
  });
  if (!result.ok) {
    throw new HttpsError('internal', `Confirmation email failed to send: ${result.error}`);
  }
  return { success: true, sentTo: member.email, template };
});

// ─────────────────────────────────────────────────────────────────────────
// Booking-confirmed email — portal-service-confirmed or walk-confirmed,
// fired from confirmServiceRequest / confirmOvernight / confirmWalkExtension
// in admin/dashboard.html, for EVERY confirmation (new account or existing
// member alike), unlike the old sendOnboardingEmail(kind:'service') it
// replaces, which only ever fired for a freshly created account.
//
// The admin client shapes `data` to match whichever template it's calling
// (it already has service/dates/dogs/walks in scope at the exact point it
// charges the booking) — this callable's job is narrowly the parts only the
// Admin SDK can do: resolving the member's email and, for a new account,
// generating the portal-access link. Same "throw on failure, caller warns
// without undoing the booking" contract as sendOnboardingEmail.
// ─────────────────────────────────────────────────────────────────────────
exports.sendBookingConfirmedEmail = onCall({
  secrets: [RESEND_API_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId, template, data, isNewAccount, idempotencyKey } = request.data || {};
  if (!['portal-service-confirmed', 'walk-confirmed', 'portal-reservation-confirmed'].includes(template)) {
    throw new HttpsError('invalid-argument', 'template must be "portal-service-confirmed", "walk-confirmed", or "portal-reservation-confirmed".');
  }
  if (!memberId) throw new HttpsError('invalid-argument', 'memberId is required.');
  if (!idempotencyKey) throw new HttpsError('invalid-argument', 'idempotencyKey is required.');

  const memberSnap = await db.collection('members').doc(memberId).get();
  const member = memberSnap.data();
  if (!member || !member.email) {
    throw new HttpsError('failed-precondition', 'This member has no email on file.');
  }

  const finalData = { ...(data || {}) };
  if (isNewAccount) {
    finalData.isNewAccount = true;
    // Our own 7-day link (createPasswordSetupLink); signs them in to the dashboard.
    finalData.portalSetupLink = await createPasswordSetupLink(memberId, { purpose: 'welcome' });
  } else {
    finalData.isNewAccount = false;
    finalData.portalSetupLink = null;
  }

  const result = await sendEmail({ to: member.email, template, data: finalData, idempotencyKey });
  if (!result.ok) {
    throw new HttpsError('internal', `Booking confirmation email failed to send: ${result.error}`);
  }
  return { success: true, sentTo: member.email };
});

// ─────────────────────────────────────────────────────────────────────────
// Reschedule outcome email — fired by approveReschedule / declineReschedule
// in admin/dashboard.html after they've written the walk + submission.
// Everything is read from Firestore rather than passed by the client: the
// outcome is the submission's own status, and the original date/slot are
// the previousDate/previousTimeSlot approveReschedule stamps on the
// submission before moving the walk (after the move, the walk doc only
// knows its new date). Throws on failure; the caller warns without undoing
// the approve/decline, same contract as sendBookingConfirmedEmail.
// ─────────────────────────────────────────────────────────────────────────
exports.sendRescheduleDecisionEmail = onCall({
  secrets: [RESEND_API_KEY],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');

  const sub = (await db.collection('submissions').doc(submissionId).get()).data();
  if (!sub || sub.type !== 'reschedule') throw new HttpsError('not-found', 'Reschedule request not found.');
  if (sub.status !== 'confirmed' && sub.status !== 'declined') {
    throw new HttpsError('failed-precondition', 'This reschedule request hasn\'t been approved or declined yet.');
  }
  const approved = sub.status === 'confirmed';

  const walk = sub.walkId ? (await db.collection('walks').doc(sub.walkId).get()).data() : null;
  // An approve always has a walk (approveReschedule refuses without one). A
  // decline may not — requests sent before the reschedule page had its own
  // walk picker (2026-09-25) carry walkId null — and still gets a
  // walk-less version of the email.
  if (!walk && approved) throw new HttpsError('failed-precondition', 'The walk for this request no longer exists.');


  const member = (await db.collection('members').doc(sub.memberId).get()).data();
  if (!member || !member.email) throw new HttpsError('failed-precondition', 'This member has no email on file.');

  const toStr = (ts) => (ts && ts.toDate ? isoDateStr(ts.toDate()) : null);
  // Approved: the walk has already moved, so "original" is what was stamped
  // on the submission and "new" is the walk as it stands now. Declined: the
  // walk never moved, so it IS the original, and "new" is what they asked for.
  const data = {
    firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
    dogNames: (Array.isArray(member.dogs) && member.dogs.length
      ? member.dogs.map((d) => d && d.name)
      : [member.dogName]).filter(Boolean),
    approved,
    originalDateStr: approved ? toStr(sub.previousDate) : toStr(walk?.date),
    originalSlot: approved ? (sub.previousTimeSlot || null) : (walk?.timeSlot || null),
    newDateStr: approved ? toStr(walk.date) : toStr(sub.newDate),
    newSlot: approved ? (walk.timeSlot || null) : (sub.newTimeSlot || null),
  };
  // Open the calendar on the month of the walk as it now stands.
  const focusDate = approved ? data.newDateStr : data.originalDateStr;
  data.calendarUrl = `${BUSINESS_PORTAL_ORIGIN}/portal-dashboard${focusDate ? `?month=${focusDate.slice(0, 7)}` : ''}#calendar`;

  const result = await sendEmail({
    to: member.email,
    template: 'walk-reschedule-update',
    data,
    idempotencyKey: `reschedule-decision:${submissionId}:${sub.status}`,
  });
  if (!result.ok) throw new HttpsError('internal', `Email failed to send: ${result.error}`);
  return { success: true, sentTo: member.email };
});

// ─────────────────────────────────────────────────────────────────────────
// Walk-extension decline email — fired by declineWalkExtension in
// admin/dashboard.html after it has reverted the walks and marked the
// submission declined. Reads the walks from the submission's walkIds (the
// walk docs still exist; only their extended flag was cleared). Throws on
// failure; the caller warns without undoing the decline.
// ─────────────────────────────────────────────────────────────────────────
exports.sendWalkExtensionDeclinedEmail = onCall({
  secrets: [RESEND_API_KEY],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { submissionId } = request.data || {};
  if (!submissionId) throw new HttpsError('invalid-argument', 'submissionId is required.');

  const sub = (await db.collection('submissions').doc(submissionId).get()).data();
  if (!sub || sub.type !== 'walk_extension') throw new HttpsError('not-found', 'Walk extension request not found.');
  if (sub.status !== 'declined') throw new HttpsError('failed-precondition', 'This request hasn\'t been declined.');

  const member = (await db.collection('members').doc(sub.memberId).get()).data();
  if (!member || !member.email) throw new HttpsError('failed-precondition', 'This member has no email on file.');

  const walkSnaps = await Promise.all((sub.walkIds || []).map((id) => db.collection('walks').doc(id).get()));
  const walks = walkSnaps
    .map((s) => s.data())
    .filter((w) => w && w.date?.toDate)
    .map((w) => ({ dateStr: isoDateStr(w.date.toDate()), slot: w.timeSlot || null }))
    .sort((a, b) => a.dateStr.localeCompare(b.dateStr));

  const result = await sendEmail({
    to: member.email,
    template: 'walk-extension-declined',
    data: {
      firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
      dogNames: (Array.isArray(member.dogs) && member.dogs.length
        ? member.dogs.map((d) => d && d.name)
        : [member.dogName]).filter(Boolean),
      walks,
    },
    idempotencyKey: `walk-extension-declined:${submissionId}`,
  });
  if (!result.ok) throw new HttpsError('internal', `Email failed to send: ${result.error}`);
  return { success: true, sentTo: member.email };
});

exports.gmailAuthUrl = onCall({ secrets: [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET] }, async (request) => {
  await assertIsAdmin(request.auth);
  const oauth2Client = gmailOAuthClient();
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline', // required to get a refresh token, not just a short-lived access token
    prompt: 'consent',      // force the consent screen every time so a refresh token always comes back, even on reconnect
    scope: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
    ],
  });
  return { url };
});

// ─────────────────────────────────────────────────────────────────────────
// 5. OAuth redirect target — Google sends the admin back here after they
//    approve access. Exchanges the code for tokens and stores the refresh
//    token (admin-only Firestore doc — see TODO.md for the security rule).
// ─────────────────────────────────────────────────────────────────────────
exports.gmailAuthCallback = onRequest({ secrets: [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET] }, async (req, res) => {
  const code = req.query.code;
  if (!code) { res.status(400).send('Missing authorization code.'); return; }
  try {
    const oauth2Client = gmailOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);
    if (!tokens.refresh_token) {
      res.status(200).send(
        'Connected, but Google didn\'t send a refresh token — this usually happens if Gmail was ' +
        'already authorized once before. Go to your Google Account > Security > Third-party access, ' +
        'remove "Port City Leash Club Admin", then try Connect Gmail again.'
      );
      return;
    }
    await db.collection('system').doc('gmailAuth').set({
      refreshToken: tokens.refresh_token,
      connectedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    res.status(200).send(
      '<html><body style="font-family:sans-serif;padding:40px;text-align:center;">' +
      '<h2>Gmail connected ✓</h2><p>You can close this tab and go back to the admin portal.</p>' +
      '</body></html>'
    );
  } catch (e) {
    // Log the real error server-side for debugging; return a generic message
    // to the browser so raw error text isn't reflected back (L-2).
    console.error('Gmail OAuth callback failed:', e);
    res.status(500).send('Authorization failed. Please try again or check the logs.');
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 5b. Connection status for the admin portal's "Connect Gmail" button.
//     Deliberately returns only a boolean + timestamps, never the refresh
//     token — system/gmailAuth has no client-readable Firestore rule on
//     purpose, so the token never leaves the server.
// ─────────────────────────────────────────────────────────────────────────
exports.getGmailStatus = onCall(async (request) => {
  await assertIsAdmin(request.auth);
  const authDoc = await db.collection('system').doc('gmailAuth').get();
  const data = authDoc.data();
  return {
    connected: !!data?.refreshToken,
    connectedAt: data?.connectedAt?.toDate?.().toISOString() || null,
    lastSyncedAt: data?.lastSyncedAt?.toDate?.().toISOString() || null,
  };
});

// ─────────────────────────────────────────────────────────────────────────
// 6. Poll Gmail for anything new since the last check — both the inbox
//    (member replies) and Sent (catches replies typed directly in Gmail,
//    not just ones sent through the portal). Runs every 5 minutes.
//    Scoped to mail involving hello@ specifically — the connected mailbox
//    is alison@ with hello@ as a "send mail as" alias, and alison@ likely
//    has other business-admin traffic (vendors, filings, etc.) that has no
//    business landing in a shared admin tool. Messages that don't match a
//    known member's email still get logged (not dropped) as an unlinked
//    conversation — an admin can identify and link it to a real member
//    from the inbox.
// ─────────────────────────────────────────────────────────────────────────
exports.gmailSyncPoll = onSchedule({ schedule: 'every 5 minutes', secrets: [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET] }, async () => {
  const gmail = await getGmailClient();
  if (!gmail) return; // not connected yet

  const authDoc = await db.collection('system').doc('gmailAuth').get();
  const lastSyncedAt = authDoc.data()?.lastSyncedAt?.toDate?.() || new Date(Date.now() - 24 * 60 * 60 * 1000);
  const afterUnix = Math.floor(lastSyncedAt.getTime() / 1000);

  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: `after:${afterUnix} (in:inbox OR in:sent) (to:${BUSINESS_EMAIL_ADDRESS} OR from:${BUSINESS_EMAIL_ADDRESS})`,
    maxResults: 50,
  });
  const messages = listRes.data.messages || [];

  for (const m of messages) {
    const metaRes = await gmail.users.messages.get({
      userId: 'me', id: m.id, format: 'metadata', metadataHeaders: ['From', 'To', 'Subject'],
    });
    const headers = {};
    (metaRes.data.payload?.headers || []).forEach(h => { headers[h.name.toLowerCase()] = h.value; });

    const isFromMe = (headers.from || '').toLowerCase().includes(`@${BUSINESS_EMAIL_DOMAIN}`);
    const counterpartRaw = isFromMe ? headers.to : headers.from;
    const counterpartEmail = (counterpartRaw || '').match(/[\w.+-]+@[\w-]+\.[\w.-]+/)?.[0];

    const member = await findMemberByEmail(counterpartEmail);
    const targetId = member ? member.id : pseudoIdForEmail(counterpartEmail);

    const alreadyLogged = await db.collection('conversations').doc(targetId)
      .collection('messages').where('externalId', '==', m.id).limit(1).get();
    if (!alreadyLogged.empty) continue; // already have this one (e.g. sent through the portal)

    let body = headers.subject || '(no subject)';
    if (!isFromMe) {
      const fullRes = await gmail.users.messages.get({ userId: 'me', id: m.id, format: 'full' });
      body = extractPlainTextBody(fullRes.data) || body;
    }

    await logConversationMessage(targetId, {
      channel: 'email',
      direction: isFromMe ? 'outbound' : 'inbound',
      body,
      subject: headers.subject || null,
      sentBy: isFromMe ? 'admin_via_gmail' : (member ? 'member' : counterpartEmail),
      // 'unmatched' mirrors the SMS unknown-number status — reserved for a
      // genuinely unrecognized inbound sender, not for admin proactively
      // emailing someone new via hello@ (that's a normal 'sent').
      status: (!isFromMe && !member) ? 'unmatched' : 'sent',
      externalId: m.id,
    }, member ? undefined : { name: parseFromDisplayName(headers.from), email: counterpartEmail });
  }

  await db.collection('system').doc('gmailAuth').set({ lastSyncedAt: FieldValue.serverTimestamp() }, { merge: true });
});

// ─────────────────────────────────────────────────────────────────────────
// 6b. Link an unlinked conversation (unrecognized email sender or SMS
//     number) to a real member — merges its message history into
//     conversations/{memberId} and deletes the pseudo-ID conversation, so
//     it doesn't sit permanently miscategorized just because someone
//     texted or emailed from an address that isn't on file.
// ─────────────────────────────────────────────────────────────────────────
exports.linkInquiryToMember = onCall(async (request) => {
  await assertIsAdmin(request.auth);
  const { inquiryId, memberId } = request.data || {};
  if (!inquiryId || !memberId) {
    throw new HttpsError('invalid-argument', 'inquiryId and memberId are required.');
  }
  if (inquiryId === memberId) {
    throw new HttpsError('invalid-argument', 'That conversation is already linked to this member.');
  }

  const memberSnap = await db.collection('members').doc(memberId).get();
  if (!memberSnap.exists) throw new HttpsError('not-found', 'Member not found.');
  const member = memberSnap.data();

  const inquiryRef = db.collection('conversations').doc(inquiryId);
  const inquirySnap = await inquiryRef.get();
  if (!inquirySnap.exists) throw new HttpsError('not-found', 'Conversation not found.');

  const messagesSnap = await inquiryRef.collection('messages').orderBy('createdAt', 'asc').get();
  if (messagesSnap.empty) throw new HttpsError('failed-precondition', 'Nothing to link — this conversation has no messages.');

  const targetRef = db.collection('conversations').doc(memberId);
  const targetSnap = await targetRef.get();
  const inquiryData = inquirySnap.data();
  const targetData = targetSnap.exists ? targetSnap.data() : {};

  // Move every message across. Batched at 450 ops (well under Firestore's
  // 500-per-batch cap) even though a real thread here is realistically a
  // handful of messages, not hundreds.
  let batch = db.batch();
  let opCount = 0;
  for (const msgDoc of messagesSnap.docs) {
    batch.set(targetRef.collection('messages').doc(), msgDoc.data());
    batch.delete(msgDoc.ref);
    opCount += 2;
    if (opCount >= 450) { await batch.commit(); batch = db.batch(); opCount = 0; }
  }

  // Recompute the target's summary from whichever thread has the more
  // recent activity — the inquiry's messages might be older or newer than
  // whatever's already in the target member's own conversation.
  const inquiryLastAt = inquiryData.lastMessageAt?.toMillis?.() || 0;
  const targetLastAt = targetData.lastMessageAt?.toMillis?.() || 0;
  const inquiryIsNewer = inquiryLastAt > targetLastAt;

  batch.set(targetRef, {
    memberId,
    memberName: member.name || null,
    memberEmail: member.email || null,
    memberPhone: member.phone || null,
    unlinked: false,
    lastMessageAt: inquiryIsNewer ? inquiryData.lastMessageAt : (targetData.lastMessageAt || inquiryData.lastMessageAt),
    lastMessagePreview: inquiryIsNewer ? inquiryData.lastMessagePreview : (targetData.lastMessagePreview || inquiryData.lastMessagePreview),
    lastMessageChannel: inquiryIsNewer ? inquiryData.lastMessageChannel : (targetData.lastMessageChannel || inquiryData.lastMessageChannel),
    unreadByAdmin: !!(inquiryData.unreadByAdmin || targetData.unreadByAdmin),
  }, { merge: true });

  batch.delete(inquiryRef);
  await batch.commit();

  return { success: true, movedCount: messagesSnap.size };
});

// ─────────────────────────────────────────────────────────────────────────
// 7. Unified send — called from the admin portal's message composer.
//    Picks email (via Gmail) or sms (via Twilio) based on `channel`.
// ─────────────────────────────────────────────────────────────────────────
exports.sendMemberMessage = onCall({
  // TWILIO_* removed — sms is archived below (commented out), and
  // admin/dashboard.html's reply channel dropdown no longer offers "Text".
  // Re-add TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_PHONE_NUMBER here if
  // that block is ever restored.
  secrets: [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET],
}, async (request) => {
  await assertIsAdmin(request.auth);
  const { memberId, channel, body, subject } = request.data || {};
  if (!memberId || !channel || !body) {
    throw new HttpsError('invalid-argument', 'memberId, channel, and body are required.');
  }

  const memberSnap = await db.collection('members').doc(memberId).get();
  if (!memberSnap.exists) throw new HttpsError('not-found', 'Member not found.');
  const member = memberSnap.data();

  if (channel === 'email') {
    if (!member.email) throw new HttpsError('failed-precondition', 'This member has no email on file.');
    const sent = await sendGmailMessage({ to: member.email, subject: subject || 'Port City Leash Club', body });
    const messageId = await logConversationMessage(memberId, {
      channel: 'email', direction: 'outbound', body, subject,
      sentBy: request.auth.uid, status: 'sent', externalId: sent.id,
    });
    return { success: true, messageId };
  }

  // sms is ARCHIVED — no Twilio account/number set up yet. Original
  // implementation kept below, commented out, to restore easily (along
  // with the "Text" option in admin/dashboard.html's reply channel
  // dropdown and this function's TWILIO_* secrets above) once Twilio is
  // configured.
  /*
  if (channel === 'sms') {
    if (!member.phone) throw new HttpsError('failed-precondition', 'This member has no phone number on file.');
    if (!twilioConfigured()) throw new HttpsError('failed-precondition', 'Texting isn\'t set up yet — Twilio credentials haven\'t been added.');
    const client = twilioClient();
    const twilioMsg = await client.messages.create({ to: member.phone, from: TWILIO_PHONE_NUMBER.value(), body });
    const messageId = await logConversationMessage(memberId, {
      channel: 'sms', direction: 'outbound', body,
      sentBy: request.auth.uid, status: 'sent', externalId: twilioMsg.sid,
    });
    return { success: true, messageId };
  }
  */

  throw new HttpsError('invalid-argument', 'channel must be "email".');
});

// ─────────────────────────────────────────────────────────────────────────
// 8. Inbound texts from members. ARCHIVED along with the rest of SMS — no
//    Twilio account/number set up yet, so nothing points at this URL right
//    now. Commented out rather than deleted so it deploys away cleanly
//    (firebase deploy will offer to delete the currently-deployed instance
//    of this function the next time it runs against this file — that's
//    expected) and restores easily: uncomment this whole block, re-add
//    TWILIO_AUTH_TOKEN as a secret, and point the Twilio number's "A
//    message comes in" webhook at this URL again (see TODO.md for the
//    exact URL and setup steps) once Twilio is configured.
/*
exports.twilioInboundWebhook = onRequest({ secrets: [TWILIO_AUTH_TOKEN] }, async (req, res) => {
  const twilioLib = require('twilio');

  // This endpoint has to be public (Twilio needs to reach it), so verify
  // the request is genuinely from Twilio before trusting anything in it.
  const signature = req.get('X-Twilio-Signature');
  const validRequest = twilioLib.validateRequest(TWILIO_AUTH_TOKEN.value(), signature, TWILIO_WEBHOOK_URL, req.body);
  if (!validRequest) {
    res.status(403).send('Invalid signature');
    return;
  }

  const from = req.body.From || '';
  const body = req.body.Body || '';
  const numMedia = parseInt(req.body.NumMedia || '0', 10);
  const mediaUrl = numMedia > 0 ? req.body.MediaUrl0 : null;

  const member = await findMemberByPhone(from);
  if (member) {
    await logConversationMessage(member.id, {
      channel: 'sms', direction: 'inbound', body, mediaUrl,
      sentBy: 'member', status: 'received',
    });
  } else {
    // Doesn't match any member on file — log it under a per-number
    // placeholder thread rather than dropping it, so nothing is lost.
    // Admin can identify and link it to a real member from the inbox.
    const pseudoId = `unmatched_${from.replace(/[^0-9]/g, '')}`;
    await logConversationMessage(pseudoId, {
      channel: 'sms', direction: 'inbound', body, mediaUrl,
      sentBy: from, status: 'unmatched',
    }, { name: `Unknown number (${from})`, phone: from });
  }

  // Twilio expects a TwiML response even when empty — this means
  // "received, don't auto-reply."
  res.set('Content-Type', 'text/xml');
  res.send('<Response></Response>');
});
*/

// "Is there anything worth telling the member about?" — the single gate both
// completion triggers below use, for the send itself AND for deciding whether
// a later edit is the update that was never sent. Kept as two functions
// because the field name differs by record type: a walk stores `notes`
// (plural) on its own doc, a visit stores `note` (singular) inside the
// overnights doc's `visits` array. That asymmetry is long-standing and load-
// bearing in both the client and the email templates, so it is mirrored here
// rather than reconciled.
//
// The walker portal mirrors this same rule client-side to decide whether to
// promise "this will send the owner their update" (walker/dashboard.html) —
// keep the two in step.
function walkHasUpdate(walk) {
  const w = walk || {};
  return !!(w.notes || (Array.isArray(w.photoUrls) && w.photoUrls.length));
}

function visitHasUpdate(visit) {
  const v = visit || {};
  return !!(v.note || (Array.isArray(v.photoUrls) && v.photoUrls.length));
}

// ─────────────────────────────────────────────────────────────────────────
// 9. Automated walk-completion text — fires the moment a walker marks a
//    walk complete with a photo/note. No admin involvement, by design
//    (see business decision: routine walk updates bypass the inbox
//    entirely; only non-routine communication goes through admin).
//
//    ALSO rate-stamps the walk's payout here (same trigger, same guard) —
//    see the payout-stamping block below for why.
// ─────────────────────────────────────────────────────────────────────────
exports.onWalkCompleted = onDocumentUpdated({
  document: 'walks/{walkId}',
  // TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_PHONE_NUMBER removed —
  // SMS is archived below (commented out). Re-add them if that block is
  // ever restored.
  secrets: [RESEND_API_KEY],
}, async (event) => {
  const before = event.data.before.data() || {};
  const after = event.data.after.data() || {};

  // Gated on the walker actually having left a note or photo — a plain
  // "mark complete" with neither has nothing worth telling the member
  // about. Computed once, up here, so BOTH channels below share the exact
  // same guard — this used to only gate the email, which meant a
  // no-note/no-photo walk still sent (or logged, while Twilio is
  // unconfigured) a "your dog had a great walk, see notes and photos"
  // text pointing at a card with neither, every single time.
  const hasUpdate = walkHasUpdate(after);

  // Two things can make this walk notifiable, and they are deliberately
  // different guards:
  //
  //  - justCompleted: the real scheduled -> completed transition. This is
  //    the only thing that may stamp payout.
  //  - lateUpdate: the walk was ALREADY completed and a note or photo has
  //    just been added to it. Completing with neither skips the member's
  //    update email entirely (hasUpdate is false), and before this there
  //    was no way to ever send it — a walker who lost her note to a failed
  //    photo upload, or who added a photo afterwards, left the member with
  //    permanent silence. Requiring !walkHasUpdate(before) is what keeps
  //    this from re-firing on every later edit (a tip, an admin fixing a
  //    typo) and on this function's own payout write.
  //
  // Re-sending is safe regardless: sendEmail dedupes on idempotencyKey and
  // only a SUCCEEDED prior send blocks a re-send, so a genuinely-skipped
  // email goes out while an already-sent one cannot go twice.
  const justCompleted = before.status !== 'completed' && after.status === 'completed';
  const lateUpdate = !justCompleted
    && after.status === 'completed'
    && hasUpdate
    && !walkHasUpdate(before);
  if (!justCompleted && !lateUpdate) return;

  // ── PAYOUT RATE-STAMPING ──────────────────────────────────────────────
  // Fixes what this walk is worth AT COMPLETION TIME, immune to
  // WALKER_RATES changing later (the 45 -> 65 overnight change is why this
  // exists: without a stamp, a walk's payout retroactively shifts to
  // whatever WALKER_RATES says whenever it's later read, even long after
  // completion). walker-pricing.js is dynamically imported because it's an
  // ES module and this file is CommonJS — see the note at the top of that
  // file for how it gets deployed alongside this function.
  //
  // Runs unconditionally on a genuine completion, independent of the
  // member/phone/SMS logic below. The `after.payout` check is
  // defense-in-depth on top of the status-transition guard above: writing
  // `payout` back onto this same doc re-triggers this function, but that
  // re-invocation is neither a completion transition nor a newly-added
  // note/photo, so it returns at the guard above before ever reaching here
  // — this check just makes that explicit rather than relying solely on
  // the guard's timing.
  // `justCompleted` (not just !after.payout): a lateUpdate reaches this
  // point on an already-completed walk, and must never rate-stamp — the
  // payout was fixed at completion time on purpose.
  if (justCompleted && !after.payout) {
    const { calculateWalkPayout } = await import('./walker-pricing.js');
    await event.data.after.ref.update({
      payout: {
        rateKey: after.extended ? 'extended' : 'standard',
        amount: calculateWalkPayout(after),
        stampedAt: FieldValue.serverTimestamp(),
      },
    });
  }

  if (!after.memberId) return;

  const memberSnap = await db.collection('members').doc(after.memberId).get();
  if (!memberSnap.exists) return;
  const member = memberSnap.data();

  const dogName = member.dogName || (Array.isArray(member.dogs) && member.dogs[0]?.name) || 'Your dog';
  const walkLink = `${BUSINESS_PORTAL_ORIGIN}/portal-walk-history?walk=${event.params.walkId}`;

  // ── SMS — ARCHIVED. No Twilio account/number set up; email (below)
  // covers this notification instead. Original implementation kept here,
  // commented out, to restore easily once Twilio is configured — also
  // re-add TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_PHONE_NUMBER to this
  // function's `secrets` array (removed below) and restore the dogName/
  // walkLink-based body text if this whole comment block is reinstated.
  /*
  if (member.phone && hasUpdate) {
    // Links out to the walk's card in the portal (Care History) instead of
    // attaching the photo as MMS media — one message works whether or not
    // there's a photo, notes of any length are readable in full at the link
    // rather than being crammed into the SMS itself, and the member can
    // revisit it later instead of only seeing the photo once in a text
    // thread. capped at 18 chars (see truncateForSms) so a long dog name can
    // never push this over one SMS segment (160 chars) — verified against
    // the actual link length below: fixed text + a worst-case-length walk id
    // is 139 chars, +18 for name = 157, comfortably under the limit.
    const body = `${truncateForSms(dogName, 18)} had a great walk! See notes and photos: ${walkLink}`;

    if (!twilioConfigured()) {
      await logConversationMessage(after.memberId, {
        channel: 'sms', direction: 'outbound', body, mediaUrl: after.photoUrls?.[0] || null,
        sentBy: 'system', automated: true, status: 'pending_credentials',
      });
    } else {
      try {
        const client = twilioClient();
        const twilioMsg = await client.messages.create({
          to: member.phone,
          from: TWILIO_PHONE_NUMBER.value(),
          body,
        });
        await logConversationMessage(after.memberId, {
          channel: 'sms', direction: 'outbound', body, mediaUrl: after.photoUrls?.[0] || null,
          sentBy: 'system', automated: true, status: 'sent', externalId: twilioMsg.sid,
        });
      } catch (e) {
        await logConversationMessage(after.memberId, {
          channel: 'sms', direction: 'outbound', body, mediaUrl: after.photoUrls?.[0] || null,
          sentBy: 'system', automated: true, status: 'failed',
        });
        console.error('Walk-update text failed:', e.message);
      }
    }
  }
  */

  // ── Email — sent regardless of phone presence or Twilio configuration,
  // same posture as onOvernightVisitCompleted's own email branch. Recurring
  // walks previously had NO working notification channel at all (SMS
  // silently no-ops without live Twilio credentials, and there was no
  // email equivalent) — this closes that gap. Same hasUpdate guard as SMS
  // above (computed once, near the top of this function).
  if (member.email && hasUpdate) {
    try {
      const { WALK_TIME_SLOT_LABELS } = await import('./time-slots.js');
      const petNames = Array.isArray(member.dogs) ? member.dogs.map((d) => d && d.name).filter(Boolean) : (member.dogName ? [member.dogName] : []);
      await sendEmail({
        to: member.email,
        template: 'walk-completed',
        data: {
          firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
          petNames,
          dateStr: isoDateStr(after.date.toDate()),
          slotLabel: WALK_TIME_SLOT_LABELS[after.timeSlot] || after.timeSlot || '',
          note: after.notes || '',
          photoUrls: after.photoUrls || [],
          portalUrl: walkLink,
        },
        idempotencyKey: `walk-completed:${event.params.walkId}`,
      });
    } catch (e) {
      // sendEmail's own contract is "never throws" — this catch exists only
      // as defense-in-depth so a future change to that contract can't
      // silently take this whole trigger (and the payout stamping above it)
      // down with it.
      console.error('onWalkCompleted: email threw unexpectedly:', e.message);
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 9b. Overnight/check-in payout rate-stamping — fires once this doc's own
//    `status` reaches 'completed', which now only ever happens as a side
//    effect of completeVisit() (walker/dashboard.html) finishing the last
//    outstanding visit on the reservation, a plain client write with no
//    prior server-side hook (unlike walks, which already had
//    onWalkCompleted for SMS). Same guard pattern as onWalkCompleted, same
//    reasoning: fixes what a completed overnight is worth at the moment
//    it's marked done, immune to WALKER_RATES changing later. No SMS/
//    member-notification counterpart exists for overnights at the
//    reservation level (per-visit notifications are onOvernightVisitCompleted's
//    job instead), so this trigger only does the rate stamp.
// ─────────────────────────────────────────────────────────────────────────
exports.onOvernightCompleted = onDocumentUpdated({
  document: 'overnights/{overnightId}',
}, async (event) => {
  const before = event.data.before.data() || {};
  const after = event.data.after.data() || {};

  // Only fire on the actual confirmed -> completed transition, not on every
  // subsequent edit to an already-completed overnight — identical guard to
  // onWalkCompleted, for the identical reason: this write re-triggers
  // itself (see below), and this is what stops that from looping or
  // double-stamping.
  if (before.status === 'completed' || after.status !== 'completed') return;
  if (after.payout) return; // defense-in-depth, see onWalkCompleted's note on the equivalent check

  const overnightId = event.params.overnightId;
  try {
    const { calculateOvernightPayout, calculateVisitCovers, walkerRatesFor } = await import('./walker-pricing.js');
    const payout = calculateOvernightPayout(after);
    // Walkers who covered individual visits, and what each earns — the
    // default walker's share is the rest (overnightPayoutShare). Stamped
    // only when someone covered, so a single-walker stamp looks as before.
    const covers = calculateVisitCovers(after);

    await event.data.after.ref.update({
      payout: {
        rateKey: payout.key,
        rate: walkerRatesFor(after)[payout.key],
        days: payout.days,
        // For a check-in paid per visit, baseTotal is rate * units (total
        // visits), not rate * days — units is stamped alongside days so the
        // record stays self-consistent instead of implying baseTotal ==
        // rate * days the way it always used to.
        units: payout.units,
        baseTotal: payout.base,
        extraPetTotal: payout.extraPetTotal,
        medicationTotal: payout.medicationTotal,
        // Paid add-on drop-ins on an overnight stay — included in amount,
        // stamped separately so buildPayoutCounts can file them under
        // Drop-In Visit instead of inflating the Overnight Stay line.
        addOnDropInVisits: payout.addOnDropInVisits,
        addOnDropInBaseTotal: payout.addOnDropInBase,
        // Holiday pay (holidayRate stamp) — included in amount, stamped
        // separately so it can be filed under its own Holiday Pay line.
        holidayTotal: payout.holidayTotal || 0,
        amount: payout.total,
        ...(Object.keys(covers).length ? { covers } : {}),
        stampedAt: FieldValue.serverTimestamp(),
      },
    });
  } catch (e) {
    // A failed calc must never fail silently — with no payout stamped and no
    // flag raised, a walker just doesn't get paid until they notice and ask.
    // Log everything needed to find and fix the record by hand, then flag it
    // the same way createMembershipSubscription/updateWalkSchedule already
    // flag other silent-failure-prone billing paths: needsReview on the
    // member's billing subdoc, surfaced by the existing badge in the admin
    // Members table (renderBillingBadge) — no new UI, reusing what's already
    // there and already checked. See dismissBillingReview for the clear side.
    console.error(
      `onOvernightCompleted: payout calculation failed for overnights/${overnightId} `
      + `(memberId=${after.memberId || 'unknown'}, walkerId=${after.walkerId || 'unknown'}, `
      + `startDate=${after.startDate?.toDate?.().toISOString() || after.startDate}, `
      + `endDate=${after.endDate?.toDate?.().toISOString() || after.endDate}):`,
      e.message
    );
    if (after.memberId) {
      await billingRef(after.memberId).set({
        needsReview: true, needsReviewReason: 'overnight_payout_calc_failed',
      }, { merge: true }).catch(writeErr => {
        console.error(`onOvernightCompleted: failed to write needsReview for ${after.memberId}:`, writeErr.message);
      });
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 9c. Automated per-visit completion notice — fires the moment a walker
//    marks an individual overnight/check-in VISIT complete (completeVisit(),
//    walker/dashboard.html), same "no admin involvement" posture as
//    onWalkCompleted above. `visits` is a plain array field on the
//    overnights doc (see generateOvernightVisits), not a subcollection, so
//    there's no per-visit document to trigger on — this diffs before/after
//    to find which specific visit(s) actually flipped
//    expected -> completed in THIS write, and notifies once per visit.
//
//    Unlike onWalkCompleted/onOvernightCompleted, this trigger never writes
//    back to the doc it's triggered by (no payout stamping happens here —
//    that's still entirely calculateOvernightPayout's job, untouched), so
//    there's no self-retrigger loop to guard against. The guard below only
//    has to rule out a write that leaves an already-completed visit's
//    status untouched (e.g. a later, unrelated edit to the same doc).
//
//    SMS and email are independent sends: each is fully contained in its
//    own try/catch (sendEmail also never throws by its own contract — see
//    functions/lib/email.js), so a Twilio failure can never prevent the
//    email from going out, or vice versa.
// ─────────────────────────────────────────────────────────────────────────
exports.onOvernightVisitCompleted = onDocumentUpdated({
  document: 'overnights/{overnightId}',
  // TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_PHONE_NUMBER removed —
  // SMS is archived below (commented out). Re-add them if that block is
  // ever restored.
  secrets: [RESEND_API_KEY],
}, async (event) => {
  const before = event.data.before.data() || {};
  const after = event.data.after.data() || {};
  const overnightId = event.params.overnightId;

  const afterVisits = Array.isArray(after.visits) ? after.visits : [];

  const beforeById = new Map((Array.isArray(before.visits) ? before.visits : []).map(v => [v.id, v]));

  // A visit is notifiable either because it just completed, or because it
  // was already completed and a note/photo has just been added to it —
  // completing with neither skips the member's update email (visitHasUpdate
  // is false), and before this there was no way to ever send it. See the
  // matching comment in onWalkCompleted for why the "was there an update
  // before?" half is what stops this re-firing on every later edit, and why
  // a re-send can't double up (sendEmail's idempotencyKey only blocks
  // sends that already SUCCEEDED).
  //
  // Filtered per-visit, not per-doc: one write can complete several visits,
  // and a note added to visit B must not re-notify visit A.
  const notifiable = afterVisits.filter(v => {
    if (v.status !== 'completed') return false;
    if (!visitHasUpdate(v)) return false;
    const prior = beforeById.get(v.id);
    if (prior?.status !== 'completed') return true;
    return !visitHasUpdate(prior);
  });

  // Nights (overnights/{id}.nights, keyed by night date — see
  // stayNightDates in visit-slots.js) follow exactly the same rule, and get
  // the same email with "Overnight" as the time. Completing a night is
  // optional-update like a visit: no note and no photo means no email.
  const afterNights = after.nights || {};
  const beforeNights = before.nights || {};
  const notifiableNights = Object.keys(afterNights).filter(date => {
    const n = afterNights[date];
    if (n?.status !== 'completed') return false;
    if (!visitHasUpdate(n)) return false;
    const prior = beforeNights[date];
    if (prior?.status !== 'completed') return true;
    return !visitHasUpdate(prior);
  });
  if (!notifiable.length && !notifiableNights.length) return;

  if (!after.memberId) return;
  const memberSnap = await db.collection('members').doc(after.memberId).get();
  if (!memberSnap.exists) return;
  const member = memberSnap.data();

  const { VISIT_SLOT_LABELS } = await import('./visit-slots.js');
  const isCheckin = after.serviceType === 'drop-in-visit' || after.serviceType === 'checkin';
  const serviceLabel = isCheckin ? 'Drop-In Visit' : 'Overnight Stay';
  const petNames = Array.isArray(member.dogs) ? member.dogs.map((d) => d && d.name).filter(Boolean) : (member.dogName ? [member.dogName] : []);

  for (const visit of notifiable) {
    const portalUrl = `${BUSINESS_PORTAL_ORIGIN}/portal-walk-history?overnight=${overnightId}&visit=${visit.id}`;

    // Always true here — the `notifiable` filter above already required it.
    // Kept as a named const so the archived SMS block below still reads
    // correctly (and stays correct) if it is ever restored.
    const hasUpdate = visitHasUpdate(visit);

    // ── SMS — ARCHIVED. No Twilio account/number set up; email (below)
    // covers this notification instead. Original implementation kept here,
    // commented out, to restore easily once Twilio is configured — also
    // re-add TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_PHONE_NUMBER to
    // this function's `secrets` array (removed above).
    /*
    if (member.phone && hasUpdate) {
      const body = `Today's visit is complete. Notes and photos: ${portalUrl}`;
      if (!twilioConfigured()) {
        await logConversationMessage(after.memberId, {
          channel: 'sms', direction: 'outbound', body, mediaUrl: visit.photoUrls?.[0] || null,
          sentBy: 'system', automated: true, status: 'pending_credentials',
        }).catch((e) => console.error(`onOvernightVisitCompleted: pending_credentials log failed for visit ${visit.id}:`, e.message));
      } else {
        try {
          const client = twilioClient();
          const twilioMsg = await client.messages.create({ to: member.phone, from: TWILIO_PHONE_NUMBER.value(), body });
          await logConversationMessage(after.memberId, {
            channel: 'sms', direction: 'outbound', body, mediaUrl: visit.photoUrls?.[0] || null,
            sentBy: 'system', automated: true, status: 'sent', externalId: twilioMsg.sid,
          });
        } catch (e) {
          console.error(`onOvernightVisitCompleted: SMS failed for visit ${visit.id}:`, e.message);
          await logConversationMessage(after.memberId, {
            channel: 'sms', direction: 'outbound', body, mediaUrl: visit.photoUrls?.[0] || null,
            sentBy: 'system', automated: true, status: 'failed',
          }).catch((logErr) => console.error(`onOvernightVisitCompleted: failed-status log failed for visit ${visit.id}:`, logErr.message));
        }
      }
    }
    */

    // ── Email — sent regardless of phone presence or Twilio configuration,
    // unlike SMS above. idempotencyKey is per-visit (overnightId + visitId),
    // not per-doc, so completing a second visit on the same reservation
    // later is a fresh send, not deduped against the first visit's email.
    // Same hasUpdate guard as SMS above.
    if (member.email && hasUpdate) {
      try {
        await sendEmail({
          to: member.email,
          template: 'visit-completed',
          data: {
            firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
            petNames,
            serviceLabel,
            dateStr: visit.date,
            slotLabel: VISIT_SLOT_LABELS[visit.slot] || visit.slot || '',
            note: visit.note || '',
            photoUrls: visit.photoUrls || [],
            portalUrl,
          },
          idempotencyKey: `visit-completed:${overnightId}:${visit.id}`,
        });
      } catch (e) {
        // sendEmail's own contract is "never throws" — this catch exists
        // only as defense-in-depth so a future change to that contract
        // can't silently take this whole trigger down with it.
        console.error(`onOvernightVisitCompleted: email threw unexpectedly for visit ${visit.id}:`, e.message);
      }
    }
  }

  // Same email for a completed night. idempotencyKey is per night date.
  for (const date of notifiableNights) {
    if (!member.email) break;
    const night = afterNights[date];
    try {
      await sendEmail({
        to: member.email,
        template: 'visit-completed',
        data: {
          firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
          petNames,
          serviceLabel,
          dateStr: date,
          slotLabel: 'Overnight',
          note: night.note || '',
          photoUrls: night.photoUrls || [],
          portalUrl: `${BUSINESS_PORTAL_ORIGIN}/portal-walk-history?overnight=${overnightId}`,
        },
        idempotencyKey: `night-completed:${overnightId}:${date}`,
      });
    } catch (e) {
      // Defense-in-depth only, same as the visit loop above.
      console.error(`onOvernightVisitCompleted: email threw unexpectedly for night ${date}:`, e.message);
    }
  }
});

// Admin-facing notification for billing.needsReview — see
// functions/templates/billing-needs-review.js for the email itself and
// NEEDS_REVIEW_LABELS in admin/dashboard.html for the badge this mirrors.
// Deliberately a trigger on the billing doc's own state, not another write
// at each of the ~11 places that set needsReview:true (createMembershipSubscription,
// finalizeNewMemberReferralDiscount, runFirstPaymentReferralCredit,
// chargeScheduledReservations, updateWalkSchedule, onOvernightCompleted,
// confirmCardOnFile, getCardOnFile, finalizeSubmissionIfReady) — several of
// those have their own deliberate, comment-documented error-handling
// behavior, and reacting to the resulting document state instead of
// instrumenting every call site means none of them need to change.
//
// The before/after comparison IS the duplicate-email guard: only a
// false/undefined -> true transition fires. A write that sets needsReview:
// true while it's already true (a retried operation re-flagging the same
// unresolved incident) is a no-op transition and does not re-notify.
// dismissBillingReview sets needsReview back to false, so a genuinely new
// incident afterward is a fresh false -> true transition and fires again
// correctly — no separate "already notified" flag needed for that case.
//
// idempotencyKey is keyed on this specific trigger event (event.id), not
// just memberId/reason — guards only against Cloud Functions redelivering
// the SAME event (its documented at-least-once delivery guarantee), not
// against two different genuine incidents, which must each get their own
// email.
exports.onBillingNeedsReview = onDocumentUpdated({
  document: 'members/{memberId}/private/billing',
  secrets: [RESEND_API_KEY],
}, async (event) => {
  const before = event.data.before.data() || {};
  const after = event.data.after.data() || {};
  // The phone also hears about a second problem on a member who's already
  // flagged; the email below doesn't.
  const push = billingMessage(before, after, '');
  const newlyFlagged = !before.needsReview && after.needsReview;
  if (!push && !newlyFlagged) return;

  const memberId = event.params.memberId;
  const memberSnap = await db.collection('members').doc(memberId).get();
  const memberName = memberSnap.data()?.name || null;

  if (push) {
    try {
      await notifyAdminDevices(`billing:${event.id}`, {
        ...billingMessage(before, after, memberName), tag: `billing-${memberId}`, url: '/admin/dashboard#members',
      }, 24 * 60 * 60);
    } catch (e) {
      console.error(`onBillingNeedsReview: phone notification for ${memberId} failed: ${e.message}`);
    }
  }
  if (!newlyFlagged) return;

  // sendEmail never throws (see functions/lib/email.js) and this trigger
  // only runs after the needsReview write has already committed, so a send
  // failure here can't affect that write or whatever operation caused it —
  // there's nothing left to roll back by the time this trigger even starts.
  await sendEmail({
    to: ADMIN_EMAIL,
    template: 'billing-needs-review',
    data: {
      memberName,
      memberId,
      reason: after.needsReviewReason || null,
      flaggedAt: event.time,
    },
    idempotencyKey: `billing-needs-review:${memberId}:${event.id}`,
  });
});

function isoDateStr(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

// A claimed walks/{id} doc -> one walkerPayments.items[] entry. Reads
// entirely from the doc's already-stamped `payout` (see onWalkCompleted) —
// never recomputes from live WALKER_RATES, so a rate change after this
// walk was completed can't retroactively change what this payment record
// says it paid.
// tipAmount reads only chargeStatus: 'charged' tips — a failed or never-
// attempted tip contributes nothing, same posture as the payout amount
// itself never guessing at an uncertain number.
function chargedTipAmount(tip) {
  return tip?.chargeStatus === 'charged' ? tip.amountCents / 100 : 0;
}

function walkItemFromSnap(snap) {
  const w = snap.data();
  const tipAmount = chargedTipAmount(w.tip);
  return {
    type: 'walk', refCollection: 'walks', refId: snap.id, date: w.date,
    rateKey: w.payout.rateKey, rateApplied: w.payout.amount,
    extraPet: false, medication: false, amount: w.payout.amount + tipAmount, tipAmount,
  };
}

// Same, for a claimed overnights/{id} doc — reads entirely from the
// stamped `payout` (see onOvernightCompleted). payout is stamped ONCE for
// the whole reservation (this doc's own top-level status). A tip is a
// single reservation-wide charge now — chargeWalkTip's 'overnight' case
// patches the reservation doc's own top-level `tip` field, not a visits[]
// entry (see chargeWalkTip/resolveOwnedCompletedRecord) — but visits[]
// tips are still summed too, for any older record that predates that
// change, so nothing paid under the previous model goes uncounted. A tip
// added AFTER this reservation's payout has already been generated and
// claimed (payoutId set) is not retroactively picked up by a later payout
// run — same "claimed once" model every other item here already has.
//
// Once other walkers can cover individual visits, each walker is paid only
// their share (overnightPayoutShare, walker-pricing.js) and their tips
// (overnightTipShare), so these take the walker being paid.
function overnightItemFromSnap(snap, walkerId, { overnightPayoutShare, overnightTipShare, walkerRatesFor }) {
  const o = snap.data();
  const share = overnightPayoutShare(o, walkerId);
  const tipAmount = overnightTipShare(o, walkerId);
  const isDefault = walkerId === (o.walkerId || '').trim();
  return {
    // A covering walker only ever did drop-ins, even on an overnight stay.
    type: !isDefault || o.payout.rateKey === 'checkin' ? 'checkin' : 'overnight',
    refCollection: 'overnights', refId: snap.id, date: o.startDate,
    rateKey: isDefault ? o.payout.rateKey : 'checkin', rateApplied: isDefault ? o.payout.rate : walkerRatesFor(o).checkin,
    extraPet: !!o.extraPet, medication: !!o.medication, amount: share.amount + tipAmount, tipAmount,
    ...(!isDefault ? { coveredVisits: o.payout.covers?.[walkerId]?.visits || 0 } : {}),
  };
}

// Per-category rollup, same shape as walker-pricing.js's calculateEarnings()
// breakdown — built from the same stamped payout data as the items above,
// not a separate recalculation.
function buildPayoutCounts(walkSnaps, overnightSnaps, walkerId, { overnightPayoutShare, overnightTipShare }) {
  const counts = {
    standard: { count: 0, total: 0 }, extended: { count: 0, total: 0 },
    checkin: { count: 0, total: 0 }, overnight: { count: 0, total: 0 },
    extraPet: { count: 0, total: 0 }, medication: { count: 0, total: 0 },
    holiday: { count: 0, total: 0 },
    tips: { count: 0, total: 0 },
  };
  walkSnaps.forEach(snap => {
    const w = snap.data();
    counts[w.payout.rateKey].count++;
    counts[w.payout.rateKey].total += w.payout.amount;
    const tipAmount = chargedTipAmount(w.tip);
    if (tipAmount) { counts.tips.count++; counts.tips.total += tipAmount; }
  });
  overnightSnaps.forEach(snap => {
    const o = snap.data();
    const share = overnightPayoutShare(o, walkerId);
    // Overnight Stay counts nights, not stays (same rule as calculateEarnings,
    // walker-pricing.js); a default whose every night was covered is left
    // with only the included check-ins, filed as Drop-In Visit.
    const baseKey = o.payout.rateKey === 'overnight' && !share.nights ? 'checkin' : o.payout.rateKey;
    if (share.baseTotal) { counts[baseKey].count += (baseKey === 'overnight' && share.nights) || 1; counts[baseKey].total += share.baseTotal; }
    if (share.dropInTotal) { counts.checkin.count++; counts.checkin.total += share.dropInTotal; }
    if (share.extraPetTotal) { counts.extraPet.count++; counts.extraPet.total += share.extraPetTotal; }
    if (share.medicationTotal) { counts.medication.count++; counts.medication.total += share.medicationTotal; }
    if (share.holidayTotal) { counts.holiday.count++; counts.holiday.total = Math.round((counts.holiday.total + share.holidayTotal) * 100) / 100; }
    const tipAmount = overnightTipShare(o, walkerId);
    if (tipAmount) { counts.tips.count++; counts.tips.total += tipAmount; }
  });
  return counts;
}

// Generates a walker's payout — admin-only, and the piece that decides
// what a contractor actually gets paid, so every guarantee below is
// deliberate, not incidental:
//
// - Claims every completed, non-demo, not-yet-claimed walk/overnight for
//   this walker. periodStart/periodEnd are a LABEL on the resulting
//   record (when this batch was cut), not a filter on which items are
//   eligible — deliberately unbounded by date. A walk completed after an
//   earlier period's payout already went out must still get paid
//   eventually, not silently vanish because its own `date` falls inside an
//   already-closed period; the payoutId==null claim state is the actual
//   source of truth for "what's still owed," not any date range. It simply
//   isn't claimed by anything until the NEXT time this runs for this
//   walker, whenever that is, and lands on THAT payment's period label.
// - demo/already-claimed filtering happens in application code, not a
//   Firestore query clause — Firestore's `!=` and `==null` operators both
//   SKIP documents where the field is simply absent (true of every
//   pre-existing walk/overnight, which never had `demo` or `payoutId` set),
//   which would silently exclude exactly the real work this needs to
//   include. A plain equality filter on walkerId/status avoids that trap;
//   everything else is filtered here, in code that's easy to read directly.
// - Every included item must already have a stamped `payout` (written by
//   onWalkCompleted/onOvernightCompleted at completion time). If any
//   claimed item lacks one — genuinely old data predating rate-stamping,
//   or this running in the few-second window before that trigger has
//   finished — this walker's ENTIRE payout is blocked rather than pricing
//   that item at $0 or guessing a rate. `total` is always the sum of
//   already-stamped item amounts, never a live WALKER_RATES recalculation.
// - Double-payment protection: payouts are ad hoc, so a walker may have
//   several per week and the payment ID is unique per generation. Every
//   claimed walk/overnight is re-read
//   INSIDE that same transaction (not trusted from the query above) and
//   stamped with this payment's ID as part of the one atomic commit — if a
//   concurrent generate() call (same walker, any period) claims one of
//   these same items first, Firestore detects this transaction's reads
//   went stale and retries it, so the retry's re-read correctly excludes
//   whatever the other call already claimed. An item can only ever belong
//   to one payment record, regardless of how many calls race for it.
// Separated from the onCall wrapper below so the actual claiming logic is
// directly callable (and testable) without going through Cloud Functions'
// HTTPS/auth-token layer — adminUid is passed in explicitly rather than
// read from request.auth.
// allowEmpty: create the pending payout even with no unclaimed work, so
// admin can pay a walker only one-off amounts (runAddPayoutAdjustment).
async function runGenerateWalkerPayout(adminUid, { walkerId, periodStart, periodEnd, allowEmpty = false } = {}) {
  if (!walkerId) throw new HttpsError('invalid-argument', 'walkerId is required.');
  const periodStartDate = parseIsoDateStrict(periodStart);
  const periodEndDate = parseIsoDateStrict(periodEnd);
  if (!periodStartDate || !periodEndDate) {
    throw new HttpsError('invalid-argument', 'periodStart and periodEnd must be YYYY-MM-DD dates.');
  }
  if (periodEndDate <= periodStartDate) {
    throw new HttpsError('invalid-argument', 'periodEnd must be after periodStart.');
  }

  const walkerSnap = await db.collection('walkers').doc(walkerId).get();
  if (!walkerSnap.exists) throw new HttpsError('not-found', 'Walker not found.');
  const walker = walkerSnap.data();

  // Payouts are generated ad hoc, so a walker can have several in one week.
  // The ID is unique per generation (walker + generation date + a random
  // suffix); double payment is prevented by the per-item payoutId claim in
  // the transaction below, not by the ID.
  const paymentId = `${walkerId}_${isoDateStr(new Date())}_${db.collection('walkerPayments').doc().id.slice(0, 6)}`;
  const paymentRef = db.collection('walkerPayments').doc(paymentId);

  const pricing = await import('./walker-pricing.js');
  const { isOvernightPayee, overnightClaimFor } = pricing;

  // Overnights come from two queries: reservations this walker is the
  // default on, and ones where they covered individual visits (walkerIds).
  // The second is filtered to completed here rather than in the query, so
  // it needs no composite index.
  const [walksSnap, overnightsSnap, coveredSnap] = await Promise.all([
    db.collection('walks').where('walkerId', '==', walkerId).where('status', '==', 'completed').get(),
    db.collection('overnights').where('walkerId', '==', walkerId).where('status', '==', 'completed').get(),
    db.collection('overnights').where('walkerIds', 'array-contains', walkerId).get(),
  ]);
  const overnightDocs = [...overnightsSnap.docs];
  coveredSnap.docs.forEach(d => {
    if (d.data().status === 'completed' && !overnightDocs.some(x => x.id === d.id)) overnightDocs.push(d);
  });

  const isUnclaimed = (doc) => {
    const d = doc.data();
    return d.demo !== true && !d.payoutId;
  };
  // An overnight is this walker's to claim only if the stamped payout pays
  // them (isOvernightPayee) — a reservation not yet stamped is kept so the
  // unstamped check below still blocks on it, same as before.
  const isUnclaimedOvernight = (doc) => {
    const d = doc.data();
    if (d.demo === true || overnightClaimFor(d, walkerId)) return false;
    return !d.payout || isOvernightPayee(d, walkerId);
  };
  const unclaimedWalks = walksSnap.docs.filter(isUnclaimed);
  const unclaimedOvernights = overnightDocs.filter(isUnclaimedOvernight);

  if (!unclaimedWalks.length && !unclaimedOvernights.length && !allowEmpty) {
    return { status: 'no_unclaimed_work', walkerId, total: 0 };
  }

  const unstamped = [...unclaimedWalks, ...unclaimedOvernights].filter(d => !d.data().payout);
  if (unstamped.length) {
    throw new HttpsError(
      'failed-precondition',
      `${unstamped.length} completed item(s) for this walker have no stamped payout rate and cannot be priced ` +
      `automatically: ${unstamped.map(d => d.ref.path).join(', ')}. Stamp a payout on each (or wait a few seconds ` +
      `and retry, in case completion just happened) before generating this walker's payout.`
    );
  }

  return db.runTransaction(async (tx) => {
    const freshWalks = await Promise.all(unclaimedWalks.map(d => tx.get(d.ref)));
    const freshOvernights = await Promise.all(unclaimedOvernights.map(d => tx.get(d.ref)));
    const stillUnclaimedWalks = freshWalks.filter(s => s.exists && !s.data().payoutId);
    const stillUnclaimedOvernights = freshOvernights.filter(s => s.exists && !overnightClaimFor(s.data(), walkerId) && isOvernightPayee(s.data(), walkerId));

    if (!stillUnclaimedWalks.length && !stillUnclaimedOvernights.length && !allowEmpty) {
      // Everything this call found was claimed by a concurrent generate()
      // between the query above and this transaction committing.
      return { status: 'no_unclaimed_work', walkerId, total: 0 };
    }

    const items = [...stillUnclaimedWalks.map(walkItemFromSnap), ...stillUnclaimedOvernights.map(s => overnightItemFromSnap(s, walkerId, pricing))];
    const counts = buildPayoutCounts(stillUnclaimedWalks, stillUnclaimedOvernights, walkerId, pricing);
    const total = items.reduce((sum, i) => sum + i.amount, 0);

    // Label the payout with the dates of the work it actually covers
    // (earliest walk/stay start through latest walk/stay end, periodEnd
    // exclusive). The client's week is only the fallback for an empty payout.
    const toDay = (v) => {
      if (!v) return null;
      if (typeof v === 'string') return parseIsoDateStrict(v.slice(0, 10));
      const d = v.toDate ? v.toDate() : new Date(v);
      return isNaN(d) ? null : parseIsoDateStrict(isoDateStr(d));
    };
    const workDays = [
      ...stillUnclaimedWalks.map(s => toDay(s.data().date)),
      ...stillUnclaimedOvernights.flatMap(s => [toDay(s.data().startDate), toDay(s.data().endDate)]),
    ].filter(Boolean);
    let labelStart = periodStartDate;
    let labelEnd = periodEndDate;
    if (workDays.length) {
      labelStart = new Date(Math.min(...workDays));
      labelEnd = new Date(Math.max(...workDays) + 86400000);
    }

    tx.create(paymentRef, {
      walkerId,
      walkerName: walker.name || null,
      periodStart: Timestamp.fromDate(labelStart),
      periodEnd: Timestamp.fromDate(labelEnd),
      status: 'pending',
      items,
      counts,
      total,
      generatedAt: FieldValue.serverTimestamp(),
      generatedBy: adminUid,
      paidAt: null,
      paidBy: null,
      quickbooksReference: null,
    });

    stillUnclaimedWalks.forEach(s => tx.update(s.ref, { payoutId: paymentId }));
    // The default's claim stays in payoutId; a covering walker's goes in
    // payoutIds.{walkerId}, so each walker's share is claimed separately.
    stillUnclaimedOvernights.forEach(s => {
      if (walkerId === (s.data().walkerId || '').trim()) tx.update(s.ref, { payoutId: paymentId });
      else tx.update(s.ref, new FieldPath('payoutIds', walkerId), paymentId);
    });

    return { status: 'generated', walkerId, paymentId, total, itemCount: items.length };
  });
}

exports.generateWalkerPayout = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  return runGenerateWalkerPayout(request.auth.uid, request.data || {});
});
// Exposed directly (not just via the onCall wrapper above) so this
// money-critical logic can be exercised and verified without needing a
// real ID token / HTTPS round trip for every check.
exports.runGenerateWalkerPayout = runGenerateWalkerPayout;

// Marks a walkerPayments record paid — admin-only, and only pending -> paid.
// Transactional for the same reason issueRefund's status-flip is: if "Mark
// Paid" is clicked twice (double-click, two admin tabs), only one call ever
// observes status === 'pending' — the other's re-read after the first
// commits sees 'paid' and throws, rather than silently re-stamping paidAt/
// paidBy a second time.
async function runMarkPaid(adminUid, { paymentId, quickbooksReference } = {}) {
  if (!paymentId) throw new HttpsError('invalid-argument', 'paymentId is required.');
  if (quickbooksReference != null && (typeof quickbooksReference !== 'string' || quickbooksReference.length > 200)) {
    throw new HttpsError('invalid-argument', 'quickbooksReference must be a string of 200 characters or fewer.');
  }

  const paymentRef = db.collection('walkerPayments').doc(paymentId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(paymentRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Payment record not found.');
    const payment = snap.data();
    if (payment.status !== 'pending') {
      throw new HttpsError('failed-precondition', `This payment is already '${payment.status}' — cannot mark paid again.`);
    }
    tx.update(paymentRef, {
      status: 'paid',
      paidAt: FieldValue.serverTimestamp(),
      paidBy: adminUid,
      quickbooksReference: quickbooksReference || null,
    });
    return { status: 'paid', paymentId };
  });
}

// One-off amounts on a pending payout (a canceled visit still paid,
// marketing work, etc.): adjustments [{ id, description, amount, addedAt,
// addedBy }], each added into the payout's total. Not tied to any walk or
// reservation, so voiding the payout just drops them with it. Pending only,
// like Mark Paid — a paid payout's total is money already out.
async function runAddPayoutAdjustment(adminUid, { paymentId, description, amount } = {}) {
  if (!paymentId) throw new HttpsError('invalid-argument', 'paymentId is required.');
  const desc = typeof description === 'string' ? description.trim() : '';
  if (!desc || desc.length > 200) throw new HttpsError('invalid-argument', 'Add a reason of 200 characters or fewer.');
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(amt) || amt <= 0 || amt > 5000) throw new HttpsError('invalid-argument', 'Amount must be between $0.01 and $5,000.');

  const paymentRef = db.collection('walkerPayments').doc(paymentId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(paymentRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Payment record not found.');
    const payment = snap.data();
    if (payment.status !== 'pending') throw new HttpsError('failed-precondition', `This payment is '${payment.status}' — one-off amounts can only be added to a pending payout.`);
    const adjustment = { id: paymentRef.collection('_').doc().id, description: desc, amount: amt, addedAt: Timestamp.now(), addedBy: adminUid };
    const total = Math.round(((payment.total || 0) + amt) * 100) / 100;
    tx.update(paymentRef, { adjustments: [...(payment.adjustments || []), adjustment], total });
    return { status: 'added', paymentId, total };
  });
}

async function runRemovePayoutAdjustment(adminUid, { paymentId, adjustmentId } = {}) {
  if (!paymentId || !adjustmentId) throw new HttpsError('invalid-argument', 'paymentId and adjustmentId are required.');
  const paymentRef = db.collection('walkerPayments').doc(paymentId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(paymentRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Payment record not found.');
    const payment = snap.data();
    if (payment.status !== 'pending') throw new HttpsError('failed-precondition', `This payment is '${payment.status}' — only a pending payout can be changed.`);
    const adjustments = payment.adjustments || [];
    const adj = adjustments.find(a => a.id === adjustmentId);
    if (!adj) throw new HttpsError('not-found', 'That one-off amount is no longer on this payout.');
    const total = Math.round(((payment.total || 0) - adj.amount) * 100) / 100;
    tx.update(paymentRef, { adjustments: adjustments.filter(a => a.id !== adjustmentId), total });
    return { status: 'removed', paymentId, total };
  });
}

exports.addPayoutAdjustment = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  return runAddPayoutAdjustment(request.auth.uid, request.data || {});
});
exports.removePayoutAdjustment = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  return runRemovePayoutAdjustment(request.auth.uid, request.data || {});
});
exports.runAddPayoutAdjustment = runAddPayoutAdjustment;
exports.runRemovePayoutAdjustment = runRemovePayoutAdjustment;

exports.markPaid = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  return runMarkPaid(request.auth.uid, request.data || {});
});
exports.runMarkPaid = runMarkPaid;

// Reverses an accidental "Generate": releases every walk/overnight this
// payout claimed back to unclaimed (clears payoutId) and marks the payment
// 'voided', so the underlying work reappears in the Generate table on the
// next pass instead of being stuck attached to a payout nobody wants. Only
// valid from 'pending' — a 'paid' payout represents money that's already
// gone out; voiding it would hide that rather than undo it.
async function runVoidWalkerPayout(adminUid, { paymentId } = {}) {
  if (!paymentId) throw new HttpsError('invalid-argument', 'paymentId is required.');

  const paymentRef = db.collection('walkerPayments').doc(paymentId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(paymentRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Payment record not found.');
    const payment = snap.data();
    if (payment.status !== 'pending') {
      throw new HttpsError('failed-precondition', `This payment is '${payment.status}' — only a pending payout can be voided.`);
    }

    const itemRefs = (payment.items || []).map(item => db.collection(item.refCollection).doc(item.refId));
    const itemSnaps = await Promise.all(itemRefs.map(ref => tx.get(ref)));

    tx.update(paymentRef, {
      status: 'voided',
      voidedAt: FieldValue.serverTimestamp(),
      voidedBy: adminUid,
    });
    // Only clear the claim if it's still pointing at THIS payment — an item
    // that's somehow already been reassigned elsewhere (shouldn't happen,
    // but this is money) is left untouched rather than stolen from whatever
    // claimed it.
    itemSnaps.forEach((itemSnap, i) => {
      if (!itemSnap.exists) return;
      if (itemSnap.data().payoutId === paymentId) {
        tx.update(itemRefs[i], { payoutId: FieldValue.delete() });
      } else if (itemSnap.data().payoutIds?.[payment.walkerId] === paymentId) {
        // A covering walker's share (see runGenerateWalkerPayout).
        tx.update(itemRefs[i], new FieldPath('payoutIds', payment.walkerId), FieldValue.delete());
      }
    });

    return { status: 'voided', paymentId };
  });
}

exports.voidWalkerPayout = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  return runVoidWalkerPayout(request.auth.uid, request.data || {});
});
exports.runVoidWalkerPayout = runVoidWalkerPayout;

// ─────────────────────────────────────────────────────────────────────────
// Walker hourly availability — the walker's one-time self-report from
// their dashboard (Schedule tab). Walkers can't write their own walker doc
// (firestore.rules: admin only), so this does it for them: both copies
// (the friendly walkerId doc and the Auth-UID doc — see DATABASE_SCHEMA.md
// §walkers), plus the derived walk-slot `availability` the rest of the app
// still reads (normalizeAvailability, walker-availability.js).
// One-time by decision (2026-09-26): once availabilityConfirmedAt is set,
// later changes go through a schedule change request and admin edits the
// grid. Also drops a walker_schedule_request submission so it lands in the
// admin Requests tab and onNewSubmission's notification email.
// ─────────────────────────────────────────────────────────────────────────
exports.submitWalkerAvailability = onCall({}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in again.');
  const uid = request.auth.uid;
  const uidRef = db.collection('walkers').doc(uid);
  const uidSnap = await uidRef.get();
  if (!uidSnap.exists) throw new HttpsError('permission-denied', 'Only walkers can submit availability.');
  const walker = uidSnap.data();
  const walkerId = walker.walkerId || uid;

  const { normalizeAvailability, summarizeHours, AVAILABILITY_DAYS, AVAILABILITY_DAY_LABELS } = await import('./walker-availability.js');
  let clean;
  try {
    clean = normalizeAvailability(request.data?.hourlyAvailability, request.data?.overnightAvailability);
  } catch (e) {
    throw new HttpsError('invalid-argument', e.message);
  }

  const summary = AVAILABILITY_DAYS.map(day => {
    const hours = clean.hourlyAvailability[day];
    const parts = [hours.length ? summarizeHours(hours) : 'Not available', ...(clean.overnightAvailability[day] ? ['overnight OK'] : [])];
    return `${AVAILABILITY_DAY_LABELS[day]}: ${parts.join(' · ')}`;
  }).join('\n');

  const refs = [uidRef, ...(walkerId !== uid ? [db.collection('walkers').doc(walkerId)] : [])];
  const submissionRef = db.collection('submissions').doc();
  await db.runTransaction(async (tx) => {
    const snaps = await Promise.all(refs.map(r => tx.get(r)));
    if (snaps.some(snap => snap.data()?.availabilityConfirmedAt)) {
      throw new HttpsError('failed-precondition', 'Your availability is already set. To change it, send a schedule change request below.');
    }
    snaps.forEach((snap, i) => {
      if (snap.exists) {
        tx.update(refs[i], { ...clean, availabilityConfirmedAt: FieldValue.serverTimestamp(), availabilitySetBy: 'walker' });
      }
    });
    tx.create(submissionRef, {
      type: 'walker_schedule_request',
      requestType: 'availability_submitted',
      walkerId,
      walkerName: walker.name || null,
      message: summary,
      status: 'pending',
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
  return { success: true, ...clean };
});

// ─────────────────────────────────────────────────────────────────────────
// Upcoming availability round (e.g. "your schedule starting January").
// Admin asks all active walkers from the Walkers tab, which writes
// walkers/{id}.availabilityRequest = { effectiveDate: 'YYYY-MM-DD', ... } on
// both docs. The walker's dashboard shows the form pre-filled with their
// current hours; submitting lands here and is stored as
// upcomingAvailability — NOT applied — so the current schedule keeps
// running until effectiveDate, when applyUpcomingWalkerAvailability below
// swaps it in. One submission per round, same as the one-time form.
// ─────────────────────────────────────────────────────────────────────────
exports.submitUpcomingWalkerAvailability = onCall({}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in again.');
  const uid = request.auth.uid;
  const uidRef = db.collection('walkers').doc(uid);
  const uidSnap = await uidRef.get();
  if (!uidSnap.exists) throw new HttpsError('permission-denied', 'Only walkers can submit availability.');
  const walker = uidSnap.data();
  const walkerId = walker.walkerId || uid;

  const { normalizeAvailability, summarizeHours, AVAILABILITY_DAYS, AVAILABILITY_DAY_LABELS } = await import('./walker-availability.js');
  let clean;
  try {
    clean = normalizeAvailability(request.data?.hourlyAvailability, request.data?.overnightAvailability);
  } catch (e) {
    throw new HttpsError('invalid-argument', e.message);
  }
  if (!AVAILABILITY_DAYS.some(d => clean.hourlyAvailability[d].length || clean.overnightAvailability[d])) {
    throw new HttpsError('invalid-argument', "You haven't picked any hours or nights yet.");
  }

  const refs = [uidRef, ...(walkerId !== uid ? [db.collection('walkers').doc(walkerId)] : [])];
  const submissionRef = db.collection('submissions').doc();
  let effectiveDate = null;
  await db.runTransaction(async (tx) => {
    const snaps = await Promise.all(refs.map(r => tx.get(r)));
    effectiveDate = snaps.map(s => s.data()?.availabilityRequest?.effectiveDate).find(Boolean) || null;
    if (!effectiveDate || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
      throw new HttpsError('failed-precondition', 'Your schedule is already submitted. To change it, send a schedule change request below.');
    }
    const startLabel = new Date(`${effectiveDate}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    const summary = AVAILABILITY_DAYS.map(day => {
      const hours = clean.hourlyAvailability[day];
      const parts = [hours.length ? summarizeHours(hours) : 'Not available', ...(clean.overnightAvailability[day] ? ['overnight OK'] : [])];
      return `${AVAILABILITY_DAY_LABELS[day]}: ${parts.join(' · ')}`;
    }).join('\n');
    const upcoming = { ...clean, effectiveDate, submittedAt: FieldValue.serverTimestamp() };
    snaps.forEach((snap, i) => {
      if (snap.exists) tx.update(refs[i], { upcomingAvailability: upcoming, availabilityRequest: FieldValue.delete() });
    });
    tx.create(submissionRef, {
      type: 'walker_schedule_request',
      requestType: 'upcoming_availability_submitted',
      walkerId,
      walkerName: walker.name || null,
      effectiveDate,
      message: `New schedule starting ${startLabel} (switches on automatically that day):\n\n${summary}`,
      status: 'pending',
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
  return { success: true, effectiveDate, ...clean };
});

// Just after midnight ET: any walker doc whose upcomingAvailability has
// reached its effectiveDate gets it swapped in as the live schedule. Each
// walker's two docs both carry the field, so each is updated on its own.
exports.applyUpcomingWalkerAvailability = onSchedule({
  schedule: '5 0 * * *',
  timeZone: 'America/New_York',
}, async () => {
  const { year, monthIndex, day } = easternTodayParts();
  const todayKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const snap = await db.collection('walkers').where('upcomingAvailability.effectiveDate', '<=', todayKey).get();
  for (const d of snap.docs) {
    const u = d.data().upcomingAvailability || {};
    if (!u.hourlyAvailability || !u.availability) continue;
    await d.ref.update({
      hourlyAvailability: u.hourlyAvailability,
      overnightAvailability: u.overnightAvailability || {},
      availability: u.availability,
      availabilityConfirmedAt: FieldValue.serverTimestamp(),
      availabilitySetBy: 'walker',
      upcomingAvailability: FieldValue.delete(),
    });
    console.log(`applyUpcomingWalkerAvailability: applied ${u.effectiveDate} schedule to walkers/${d.id}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 10. Email notification for every new request (membership request, service
//    request, application, contact form, reschedule, pause, tier change,
//    dog roster update — everything that lands in the admin "Requests"
//    tab). Sends TO and FROM whichever address authorized the Gmail
//    connection, so there's no separate "notification email" setting to
//    keep in sync — it just goes to whoever connected Gmail.
// ─────────────────────────────────────────────────────────────────────────
const REQUEST_TYPE_LABELS = {
  membership_request: 'New membership request',
  service_request: 'New service request',
  application: 'New walker application',
  contact: 'New contact form message',
  reschedule: 'Walk reschedule request',
  pause_membership: 'Membership pause request',
  vacation_hold_refund: 'Vacation hold refund request',
  tier_change: 'Membership tier change request',
  meet_greet: 'Meet & greet added in the admin portal',
  dog_update: 'Dog roster update',
  overnight_request: 'Overnight / drop-in request',
  walker_incident: 'Walker incident report',
  walker_schedule_request: 'Walker schedule request',
};

// Meet & greet slots are stored as one string on the submission, e.g.
// "2026-08-14 5:30pm" — there is no separate meet-and-greet collection or
// submission type. Returns null for anything unparseable; dateStr is used as
// a Firestore document ID below, so the format is validated rather than
// trusted.
function parseMeetGreetDateTime(value) {
  if (typeof value !== 'string') return null;
  const [dateStr, ...rest] = value.trim().split(' ');
  const slot = rest.join(' ').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !slot) return null;
  return { dateStr, slot };
}

// ── onNewSubmission's per-type email senders ────────────────────────────
// Each resolves its own recipient and builds its own data. Unlike
// sendEmail() itself, these DO throw — a dynamic import() failing, a
// members/{id}.get() rejecting, or a Promise.all() over walk lookups
// throwing all propagate straight out. That's why the switch below wraps
// the whole dispatch in one try/catch: an uncaught throw here would abort
// onNewSubmission before it ever reaches the meet & greet mirror/Gmail
// alert further down, and Firestore's retry of the trigger would then
// re-run that alert send too — which has no idempotency key of its own, so
// a retry means a duplicate admin alert, and a persistent failure means no
// alert at all for a booked meet & greet. The requester-facing emails
// above are idempotency-keyed and safe to retry; the meet & greet mirror
// isn't optional, so this failure must never take it down too.

async function dispatchSubmissionEmail(sub, submissionId) {
  // An admin-initiated reservation (admin/dashboard.html's "+ New
  // Reservation") seeds this doc with no dates yet — they're filled in and
  // confirmed in the same sitting, at which point the member gets the real
  // portal-reservation-confirmed email (sendServiceOrOvernightConfirmationEmail).
  // Sending the "received" email here too would tell the member their
  // request was received with a blank Dates line, which is never true for
  // this path.
  if (sub.adminCreated) return;
  switch (sub.type) {
    case 'membership_request':
      await sendMembershipRequestReceivedEmail(sub, submissionId);
      break;
    case 'service_request':
      if (sub.memberId) {
        await sendPortalServiceRequestReceivedEmail(sub, submissionId);
      } else {
        await sendServiceRequestReceivedEmail(sub, submissionId);
      }
      break;
    case 'overnight_request':
      await sendPortalServiceRequestReceivedEmail(sub, submissionId);
      break;
    case 'walk_extension':
      await sendPortalWalkRequestReceivedEmail(sub, submissionId);
      break;
    default:
      // No automated email for this type — reviewed in the admin Requests
      // tab instead (contact, dog_update, reschedule, pause_membership,
      // vacation_hold_refund, tier_change, application, walker_screening,
      // walker_incident, walker_schedule_request, waitlist).
      break;
  }
}

async function sendMembershipRequestReceivedEmail(sub, submissionId) {
  if (!sub.email) return;
  const meetGreet = parseMeetGreetDateTime(sub.meetGreetDateTime);
  const result = await sendEmail({
    to: sub.email,
    template: 'membership-request-received',
    data: {
      firstName: (sub.ownerName || '').trim().split(/\s+/)[0] || 'there',
      dogNames: Array.isArray(sub.dogs) ? sub.dogs.map((d) => d && d.name).filter(Boolean) : [],
      tier: sub.plan || null,
      meetGreetDateStr: meetGreet?.dateStr || null,
      meetGreetSlot: meetGreet?.slot || null,
      address: sub.address || null,
    },
    idempotencyKey: `membership-request-received:${submissionId}`,
  });
  if (!result.ok) console.error(`onNewSubmission: membership-request-received failed for ${submissionId}:`, result.error);
}

// New (public-form, no account yet) service_request — pet sitting or a
// one-time walk, disambiguated via pricing.js's SERVICE_PRICES[key].unit,
// the same source of truth the charge calculations already use. Dynamic
// import: pricing.js is an ES module (shared with the browser-side forms),
// this file is CommonJS, same pattern walker-pricing.js already uses from
// onWalkCompleted.
async function sendServiceRequestReceivedEmail(sub, submissionId) {
  if (!sub.email) return;
  const { SERVICE_PRICES, resolveServiceKey } = await import('./pricing.js');
  const info = SERVICE_PRICES[resolveServiceKey(sub.service)];
  const serviceFamily = info?.unit === 'walk' ? 'walk' : 'pet-sitting';
  const meetGreet = parseMeetGreetDateTime(sub.meetGreetDateTime);
  const result = await sendEmail({
    to: sub.email,
    template: 'service-request-received',
    data: {
      firstName: (sub.ownerName || '').trim().split(/\s+/)[0] || 'there',
      petNames: Array.isArray(sub.dogs) ? sub.dogs.map((d) => d && d.name).filter(Boolean) : [],
      serviceFamily,
      meetGreetDateStr: meetGreet?.dateStr || null,
      meetGreetSlot: meetGreet?.slot || null,
      address: sub.address || null,
    },
    idempotencyKey: `service-request-received:${submissionId}`,
  });
  if (!result.ok) console.error(`onNewSubmission: service-request-received failed for ${submissionId}:`, result.error);
}

// Existing member's portal request (overnight_request, or a service_request
// that already carries memberId). portal-request-extras.html offers
// Overnight Stay / Drop-In Visit, plus a single extra walk (service_request,
// no endDate — the Dates row collapses to one day and the Length row is
// omitted since unitCount comes out null). Extending an existing walk is a
// separate submission type, walk_extension, handled by
// sendPortalWalkRequestReceivedEmail. Neither
// submission shape carries dogs[] or a name — both are resolved from the
// member doc, which portal-request-extras.html doesn't duplicate onto the
// submission itself.
async function sendPortalServiceRequestReceivedEmail(sub, submissionId) {
  if (!sub.memberId) return;
  const memberSnap = await db.collection('members').doc(sub.memberId).get();
  const member = memberSnap.data();
  if (!member || !member.email) return;

  const { SERVICE_PRICES, resolveServiceKey, getDaysBetween } = await import('./pricing.js');
  const key = resolveServiceKey(sub.service);
  const info = SERVICE_PRICES[key];
  const startDate = sub.startDate?.toDate?.();
  const endDate = sub.endDate?.toDate?.();
  const isDropIn = key === 'drop-in-visit';
  // Nights (overnight-stay) are exactly the date range — no approximation.
  // Visits (drop-in) are NOT: portal-request-extras.html never collects
  // visitsPerDay, so days-between would silently understate however many
  // visits per day the member actually wants. Omitted rather than guessed —
  // the template drops the Length row entirely when this is null.
  const unitCount = (!isDropIn && startDate && endDate) ? Math.max(getDaysBetween(startDate, endDate), 1) : null;

  const result = await sendEmail({
    to: member.email,
    template: 'portal-service-request-received',
    data: {
      firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
      petNames: Array.isArray(member.dogs) ? member.dogs.map((d) => d && d.name).filter(Boolean) : [],
      serviceLabel: info?.name || sub.service || 'Service',
      startDateStr: startDate ? isoDateStr(startDate) : '',
      endDateStr: endDate ? isoDateStr(endDate) : '',
      unitCount,
      unitNoun: isDropIn ? 'visit' : 'night',
      isWalk: info?.unit === 'walk',
    },
    idempotencyKey: `portal-service-request-received:${submissionId}`,
  });
  if (!result.ok) console.error(`onNewSubmission: portal-service-request-received failed for ${submissionId}:`, result.error);
}

// Existing member's extra/extended walk request (walk_extension,
// portal-extend-walk.html). The submission carries only walkIds, no dates —
// the actual date/timeSlot for each lives on the referenced walks/{id}
// docs, so those are fetched individually (walkIds is always a small
// handful, never worth a batched query).
async function sendPortalWalkRequestReceivedEmail(sub, submissionId) {
  if (!sub.memberId) return;
  const memberSnap = await db.collection('members').doc(sub.memberId).get();
  const member = memberSnap.data();
  if (!member || !member.email) return;

  const walkIds = Array.isArray(sub.walkIds) ? sub.walkIds : [];
  const walkSnaps = await Promise.all(walkIds.map((id) => db.collection('walks').doc(id).get()));
  const walks = walkSnaps
    .filter((s) => s.exists)
    .map((s) => {
      const w = s.data();
      const d = w.date?.toDate?.();
      return d ? { dateStr: isoDateStr(d), slot: w.timeSlot || null } : null;
    })
    .filter(Boolean);

  const result = await sendEmail({
    to: member.email,
    template: 'portal-walk-request-received',
    data: {
      firstName: (member.name || '').trim().split(/\s+/)[0] || 'there',
      dogNames: Array.isArray(member.dogs) ? member.dogs.map((d) => d && d.name).filter(Boolean) : [],
      walkTypeLabel: 'Extended walk',
      durationMinutes: 45,
      walks,
    },
    idempotencyKey: `portal-walk-request-received:${submissionId}`,
  });
  if (!result.ok) console.error(`onNewSubmission: portal-walk-request-received failed for ${submissionId}:`, result.error);
}

// Strict on purpose: the public contact form's email field is unvalidated
// by firestore.rules (validContact only bounds name/topic/message), and the
// result is written into a raw Reply-To header. Anything that isn't a single
// plain address is dropped rather than sanitized.
function isPlainEmailAddress(value) {
  return typeof value === 'string' && value.length <= 320 && /^[^\s@<>",;:()\[\]\\]+@[^\s@<>",;:()\[\]\\]+\.[^\s@<>",;:()\[\]\\]+$/.test(value);
}

// Admin alert for a contact-form message. Same self-notification pattern as
// the meet & greet alert in onNewSubmission (to/from the connected Gmail
// address), plus Reply-To so a reply goes to the person who wrote in.
// Never throws — a failed alert must not fail the trigger; the message is
// still in the admin Requests tab either way.
async function sendContactAlert(sub) {
  try {
    const gmail = await getGmailClient();
    if (!gmail) {
      console.error('Contact alert skipped: Gmail is not connected.');
      return;
    }
    const profile = await gmail.users.getProfile({ userId: 'me' });
    const notifyEmail = profile.data.emailAddress;
    if (!notifyEmail) return;

    const name = (sub.name || '').trim() || 'Unknown';
    const senderEmail = (sub.email || '').trim();
    const replyTo = isPlainEmailAddress(senderEmail) ? senderEmail : null;

    const bodyLines = [
      `${REQUEST_TYPE_LABELS.contact} from ${name}${senderEmail ? ` (${senderEmail})` : ''}.`,
      sub.memberId ? 'Sent from the member portal (existing member).' : null,
      sub.topic ? `Topic: ${sub.topic}` : null,
      '',
      sub.message || '(no message)',
      '',
      replyTo
        ? `Reply to this email to answer ${name} directly.`
        : 'The email address they entered doesn\'t look valid, so Reply won\'t reach them — check the admin portal Requests tab.',
    ].filter((l) => l !== null);

    await sendGmailMessage({
      to: notifyEmail,
      from: notifyEmail,
      replyTo,
      subject: `Contact form: ${sub.topic || 'New message'} — ${name}`,
      body: bodyLines.join('\n'),
    });
  } catch (e) {
    console.error('Contact alert email failed:', e.message);
  }
}

// Records a submission's referral code under referralCodes/{code}/redemptions
// (doc ID = the submission ID, so a retry overwrites rather than duplicates)
// and links a matching portal invite as booked. Tracking only — never issues
// credit. Shared by onNewSubmission (code typed on the form) and
// applyReferralCodeToRequest (code added by admin afterward). Never throws.
async function recordSubmissionReferralRedemption(code, submissionId, sub) {
  try {
    const codeRef = db.collection('referralCodes').doc(code);
    const codeSnap = await codeRef.get();
    if (!codeSnap.exists || codeSnap.data().status !== 'active') return;
    await codeRef.collection('redemptions').doc(submissionId).set({
      name: sub.ownerName || sub.name || null,
      submissionType: sub.type,
      status: 'invited',
      createdAt: FieldValue.serverTimestamp(),
    });
    // A friend the member invited from the portal (sendReferralInvite)
    // is now a real request — link the invite to it so the portal and
    // admin lists show one "Booked" row instead of an invite plus a
    // redemption for the same person.
    const subEmail = normalizeEmail(sub.email);
    if (subEmail) {
      const inviteRef = codeRef.collection('invites').doc(referralInviteEmailHash(subEmail));
      const inviteSnap = await inviteRef.get();
      if (inviteSnap.exists) {
        await inviteRef.set({ status: 'booked', redemptionId: submissionId }, { merge: true });
      }
    }
  } catch (e) {
    console.error(`Referral redemption tracking failed for code ${code}:`, e.message);
  }
}

exports.onNewSubmission = onDocumentCreated({
  document: 'submissions/{submissionId}',
  secrets: [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, RESEND_API_KEY],
}, async (event) => {
  const sub = event.data?.data();
  if (!sub) return;

  // Member-referral tracking: if this submission entered a valid
  // member-referral code, record a lightweight redemption under that code so
  // the referring member's portal tab has something to show. Tracking only —
  // it never issues credit (a separate, future build) and never blocks or
  // alters the signup if the code is missing, stale, or was never valid;
  // validateReferralCode already screened it client-side, but this is the
  // actual trust boundary since a client claim can't be trusted. Runs before
  // the meet-greet early-return below since membership/service requests
  // without a booked slot still need their referral recorded. The redemption
  // doc ID is the submission's own ID, so a retried trigger delivery
  // overwrites the same doc instead of creating a duplicate.
  if (sub.referredByCode) {
    await recordSubmissionReferralRedemption(sub.referredByCode, event.params.submissionId, sub);
  }

  // Requester-facing "we got your request" email, routed by submission
  // type — dispatchSubmissionEmail's explicit switch with a logged default,
  // rather than the old catch-all early return below (that pattern — a
  // hardcoded list some types match and everything else silently falls
  // through — is exactly what's bitten this project before, in
  // careers.html's time slots and the admin dashboard's two out-of-sync
  // typeLabels maps). Wrapped here, not left to propagate: a throw from any
  // sender (pricing.js failing to import, a members/{id}.get() rejecting, a
  // walk-lookup Promise.all() throwing) must not abort this trigger before
  // it reaches the meet & greet mirror/Gmail alert below — that alert has
  // no idempotency key of its own, so letting this take the whole trigger
  // down would mean either a duplicate alert (on Firestore's retry) or,
  // if the failure persists, no alert at all for a booked meet & greet.
  try {
    await dispatchSubmissionEmail(sub, event.params.submissionId);
  } catch (e) {
    console.error(`onNewSubmission: email dispatch failed for ${event.params.submissionId} (type ${sub.type}):`, e.message);
  }

  // Contact-form messages (public contact.html and portal-contact.html) are
  // questions from a person waiting on an answer, so they page admin too —
  // with Reply-To set to the sender, so hitting Reply in Gmail answers them
  // directly. Returns after: a contact submission never carries a meet &
  // greet slot.
  if (sub.type === 'contact') {
    await sendContactAlert(sub);
    return;
  }

  // Only meet & greet bookings and contact messages page admin. Everything
  // else (membership requests without a booked slot, service requests,
  // portal-generated requests) is reviewed in the admin portal instead —
  // unchanged by the requester-facing emails above, which fire regardless
  // of whether a meet & greet was booked.
  const meetGreet = parseMeetGreetDateTime(sub.meetGreetDateTime);
  if (!meetGreet) return;

  // Mirror the booked slot into meet_greet_availability BEFORE any email work.
  // The public booking calendars can't read `submissions` (rules restrict it to
  // admins and the owning member), so that collection — which is public-read —
  // is the only place they can learn a slot is taken. Doing this first means a
  // Gmail outage can't cost us the double-booking guard.
  //
  // arrayUnion is idempotent, so a retried trigger delivery can't double-add.
  try {
    await db.collection('meet_greet_availability').doc(meetGreet.dateStr).set(
      { bookings: FieldValue.arrayUnion(meetGreet.slot) },
      { merge: true }
    );
  } catch (e) {
    console.error(`Failed to record meet & greet booking ${meetGreet.dateStr} ${meetGreet.slot}:`, e.message);
  }

  const gmail = await getGmailClient();
  if (!gmail) return; // Gmail not connected yet — nothing to notify with, and nothing lost: it's still sitting in the Requests tab either way

  let notifyEmail;
  try {
    const profile = await gmail.users.getProfile({ userId: 'me' });
    notifyEmail = profile.data.emailAddress;
  } catch (e) {
    console.error('Could not look up connected Gmail address for notification:', e.message);
    return;
  }
  if (!notifyEmail) return;

  const label = REQUEST_TYPE_LABELS[sub.type] || `New ${sub.type || 'request'}`;
  const name = sub.name || sub.ownerName || sub.walkerName || 'Unknown';
  const emailAddr = sub.email || '';
  const dogName = sub.dogName || (Array.isArray(sub.dogs) && sub.dogs[0]?.name) || '';
  const when = `${meetGreet.dateStr} at ${meetGreet.slot}`;

  const bodyLines = [
    `Meet & greet booked for ${when}.`,
    '',
    `${label} from ${name}${emailAddr ? ` (${emailAddr})` : ''}.`,
    sub.phone ? `Phone: ${sub.phone}` : null,
    dogName ? `Dog: ${dogName}` : null,
    sub.address ? `Address: ${sub.address}` : null,
    sub.message ? `Message: ${sub.message}` : null,
    '',
    'Review and act on it in the admin portal — Requests tab.',
  ].filter(Boolean);

  try {
    // Self-notification: sent to and from the same address so there's no
    // "From" alias mismatch to worry about.
    await sendGmailMessage({
      to: notifyEmail,
      from: notifyEmail,
      subject: `Meet & greet ${when} — ${name}`,
      body: bodyLines.join('\n'),
    });
  } catch (e) {
    console.error('Request notification email failed:', e.message);
  }
});

// Referral code format: PCLC-XXXXXX, six characters drawn from an alphabet
// that excludes visually ambiguous characters (0/O, 1/I/L) so a code is easy
// to read and type correctly off a printed card or over the phone.
// Deliberately random, not sequential — a sequential PCLC-REF-0001-style
// counter (the original format) leaks the total number of codes ever issued
// to anyone who collects a few. 31^6 (~887M) possible codes makes collisions
// rare enough that a short create-and-retry loop is sufficient; no shared
// counter document is needed for uniqueness anymore. Pre-existing
// PCLC-REF-NNNN codes are untouched and keep working — this only changes
// what NEW codes look like.
const REFERRAL_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const REFERRAL_CODE_LENGTH = 6;
const REFERRAL_CODE_MAX_ATTEMPTS = 5;

function randomReferralCode() {
  let suffix = '';
  for (let i = 0; i < REFERRAL_CODE_LENGTH; i++) {
    suffix += REFERRAL_CODE_ALPHABET[crypto.randomInt(REFERRAL_CODE_ALPHABET.length)];
  }
  return `PCLC-${suffix}`;
}

// Generates a random code and creates its referralCodes/{code} doc, retrying
// on the rare chance of a collision. doc.create() is itself atomic (it
// throws if the doc already exists), so — unlike the old counter-based
// scheme — no Firestore transaction is needed purely for uniqueness: each
// candidate is independent, so a plain retry loop is the simpler fit here.
// Returns the code that was actually created.
async function createReferralCodeDoc(fields) {
  for (let attempt = 1; attempt <= REFERRAL_CODE_MAX_ATTEMPTS; attempt++) {
    const code = randomReferralCode();
    try {
      await db.collection('referralCodes').doc(code).create({ code, ...fields });
      return code;
    } catch (e) {
      if (attempt === REFERRAL_CODE_MAX_ATTEMPTS) {
        throw new HttpsError('internal', 'Could not generate a unique referral code. Please try again.');
      }
      console.warn(`Referral code collision on attempt ${attempt} (${code}), retrying:`, e.message);
    }
  }
}

// ── Anti-abuse helpers shared by every anonymous code-issuing callable ─────
// (runGenerateReferralCode's /welcomehome partner intake, and
// runGenerateEmailCaptureCode's homepage footer form) — the two paths that
// hand real dollar-value codes to anonymous visitors with no other abuse
// protection (no App Check, no rate limiting). Both checks below run BEFORE
// any Resend send or referralCodes doc is created in both callers: the real
// cost of bot traffic here is sending reputation (Resend flags going out to
// burner addresses en masse), not fraud, so the cheapest, earliest checks
// matter most.

function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

// A filled honeypot means a bot filled in a field real visitors never see
// (hidden off-screen, not display:none — see the form markup). Throws the
// same generic error a genuine validation failure would, rather than a
// distinct "we caught you" message that would just teach a bot to probe for
// the tell.
function assertHoneypotEmpty(payload) {
  if (payload && typeof payload.website === 'string' && payload.website.trim()) {
    throw new HttpsError('invalid-argument', 'Something went wrong submitting the form. Please try again.');
  }
}

// True if ANY referralCodes doc from one of `sources` already exists for
// this normalized email. A single-field query (submittedEmailNormalized —
// only ever set on apartment/agent/email_capture docs, never member_referral)
// filtered down to `sources` in memory afterward, rather than a compound
// `source in [...]` query — matches for one email are always a handful of
// docs at most, and this sidesteps any composite-index question entirely.
// Not a transaction: a benign race under adversarial double-submission
// timing could in principle let two through, an acceptable cost for a
// reputation guard, not a hard uniqueness constraint.
async function emailAlreadyIssuedCode(sources, normalizedEmail) {
  if (!normalizedEmail) return false;
  const snap = await db.collection('referralCodes')
    .where('submittedEmailNormalized', '==', normalizedEmail)
    .get();
  return snap.docs.some((d) => sources.includes(d.data().source));
}

// Mirrors js/attribution.js's SAFE_CHARS regex and firestore.rules'
// validAttrString() exactly (keep all three in lockstep if any changes) —
// needed here because generateReferralCode/generateEmailCaptureCode are
// onCall callables, not direct client Firestore writes, so
// firestore.rules' validAttrString() never runs against this payload; this
// function is the actual security boundary for it, same reasoning
// runGenerateReferralCode's own comment already gives for every other field.
const ATTR_SAFE_CHARS = /[^a-zA-Z0-9 _.:/?&=-]/g;
function cleanAttrString(v, maxLen) {
  if (typeof v !== 'string' || !v) return null;
  const cleaned = v.replace(ATTR_SAFE_CHARS, '').slice(0, maxLen);
  return cleaned || null;
}
function cleanAttribution(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const capturedAtMs = Number(raw.capturedAt);
  if (!Number.isFinite(capturedAtMs)) return null;
  return {
    utmSource: cleanAttrString(raw.utmSource, 200),
    utmMedium: cleanAttrString(raw.utmMedium, 200),
    utmCampaign: cleanAttrString(raw.utmCampaign, 200),
    utmContent: cleanAttrString(raw.utmContent, 200),
    referrer: cleanAttrString(raw.referrer, 500),
    landingPage: cleanAttrString(raw.landingPage, 300),
    capturedAt: Timestamp.fromMillis(capturedAtMs),
  };
}

// Partner referral intake (/welcomehome). Unlike every other public form,
// this doesn't write to `submissions` from the client — it's a code-issuing
// flow (the code is redeemed later for $50 credit), so it gets its own
// collection and lifecycle.
//
// No assertIsAdmin(): unauthenticated apartment/agent-referred visitors are
// the intended caller. That makes this function itself the security
// boundary (there is deliberately no public Firestore create rule for
// referralCodes — see firestore.rules) — every field is validated and
// length-capped here rather than trusted from the client payload.
async function runGenerateReferralCode(payload = {}) {
  assertHoneypotEmpty(payload);

  const source = payload.source;
  if (source !== 'apartment' && source !== 'agent') {
    throw new HttpsError('invalid-argument', 'source must be "apartment" or "agent".');
  }

  const clean = (v, max) => {
    const s = typeof v === 'string' ? v.trim() : '';
    return s ? s.slice(0, max) : '';
  };

  const submittedName = clean(payload.submittedName, 200);
  const submittedPhone = clean(payload.submittedPhone, 40);
  const submittedEmail = clean(payload.submittedEmail, 320);
  const notes = clean(payload.notes, 2000) || null;
  if (!submittedName || !submittedPhone || !submittedEmail) {
    throw new HttpsError('invalid-argument', 'Name, phone, and email are required.');
  }

  let building = null, agent = null, brokerage = null;
  if (source === 'apartment') {
    building = clean(payload.building, 200);
    if (!building) throw new HttpsError('invalid-argument', 'Building name is required.');
  } else {
    agent = clean(payload.agent, 200);
    brokerage = clean(payload.brokerage, 200);
    if (!agent || !brokerage) throw new HttpsError('invalid-argument', 'Agent name and brokerage are required.');
  }

  const submittedEmailNormalized = normalizeEmail(submittedEmail);
  // Dedup before creating anything or sending anything — see the shared
  // helpers' comment above. Scoped to the partner sources only (apartment +
  // agent, this form's own channel) — the homepage email-capture offer and
  // a member's own evergreen code are separate channels with their own
  // dedup, not this one.
  if (await emailAlreadyIssuedCode(['apartment', 'agent'], submittedEmailNormalized)) {
    throw new HttpsError('already-exists', 'A referral code has already been sent to this email address.');
  }

  const attribution = cleanAttribution(payload.attribution);

  const code = await createReferralCodeDoc({
    source,
    building,
    agent,
    brokerage,
    submittedName,
    submittedPhone,
    submittedEmail,
    submittedEmailNormalized,
    notes,
    // referrerId/referrerName are null here (only member_referral docs,
    // written by getOrCreateMemberReferralCode, set them) — explicit null
    // rather than an absent field so referralCodes' member-scoped read rule
    // (resource.data.referrerId == request.auth.uid) has a consistent field
    // to compare against on every doc, partner or member.
    referrerId: null,
    referrerName: null,
    attribution,
    createdAt: FieldValue.serverTimestamp(),
    status: 'active',
    creditIssued: false,
  });

  // Fire-and-forget, same contract as every other sendEmail() caller: never
  // throws, never blocks the code (already created above) from being
  // returned to the client. idempotencyKey is the code itself — it's unique
  // per created doc (createReferralCodeDoc uses .create(), which throws on
  // collision), so it's already a clean dedupe key with nothing extra to
  // compose it from.
  const emailResult = await sendEmail({
    to: submittedEmail,
    template: 'referral-code-delivery',
    data: {
      firstName: submittedName.split(/\s+/)[0] || 'there',
      code,
      // Partner codes never store amountCents on the doc (see
      // resolveNewMemberReferralDiscount's `?? 5000` fallback) — 5000 here
      // mirrors that same default explicitly, for copy purposes only.
      amountCents: 5000,
      expiresAt: null,
    },
    idempotencyKey: `referral-code-delivery:${code}`,
  });
  if (!emailResult.ok) console.error(`runGenerateReferralCode: referral-code-delivery failed for ${code}:`, emailResult.error);

  return { code };
}

exports.generateReferralCode = onCall({ secrets: [RESEND_API_KEY] }, async (request) => {
  return runGenerateReferralCode(request.data || {});
});
// Exposed directly, same reasoning as runGenerateWalkerPayout — testable
// without a real HTTPS/auth round trip.
exports.runGenerateReferralCode = runGenerateReferralCode;

const EMAIL_CAPTURE_AMOUNT_CENTS = 2000; // $20
const EMAIL_CAPTURE_EXPIRY_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

// Homepage footer "Stay in Touch" email-capture intake. Deliberately modeled
// on runGenerateReferralCode immediately above — same anonymous-caller
// posture (no assertIsAdmin(), this function itself is the trust boundary,
// no public Firestore create rule for referralCodes — see firestore.rules),
// same anti-abuse helpers, same createReferralCodeDoc/sendEmail path — one
// referralCodes lifecycle, not a parallel credit system. Two real
// differences from the partner flow: (1) this is a flat, no-questions-asked
// $20 offer to anyone who submits an email, not a partner lead, so there's
// no name/phone/building/agent to collect or validate; (2) the code is
// never shown on-page (the homepage copy promises "code arrives by email"),
// so a dedup hit here returns a generic success rather than an error —
// nothing on the page needs to change either way, and a prober learns
// nothing from the response shape.
async function runGenerateEmailCaptureCode(payload = {}) {
  assertHoneypotEmpty(payload);

  const email = typeof payload.email === 'string' ? payload.email.trim().slice(0, 320) : '';
  if (!email || !email.includes('@')) {
    throw new HttpsError('invalid-argument', 'A valid email address is required.');
  }
  const submittedEmailNormalized = normalizeEmail(email);

  // Dedup before creating anything or sending anything — see the shared
  // helpers' comment above runGenerateReferralCode. Scoped to this form's
  // own channel (email_capture) — a partner code or a member's own
  // evergreen code doesn't block someone from also getting this $20 offer.
  if (await emailAlreadyIssuedCode(['email_capture'], submittedEmailNormalized)) {
    return { ok: true };
  }

  const attribution = cleanAttribution(payload.attribution);
  const expiresAt = Timestamp.fromMillis(Date.now() + EMAIL_CAPTURE_EXPIRY_MS);

  const code = await createReferralCodeDoc({
    source: 'email_capture',
    building: null,
    agent: null,
    brokerage: null,
    submittedName: null,
    submittedPhone: null,
    submittedEmail: email,
    submittedEmailNormalized,
    notes: null,
    referrerId: null,
    referrerName: null,
    attribution,
    amountCents: EMAIL_CAPTURE_AMOUNT_CENTS,
    expiresAt,
    createdAt: FieldValue.serverTimestamp(),
    status: 'active',
    creditIssued: false,
  });

  // Fire-and-forget, same contract as every other sendEmail() caller — see
  // runGenerateReferralCode's own comment above.
  const emailResult = await sendEmail({
    to: email,
    template: 'referral-code-delivery',
    data: {
      // null, not 'there' — this form has no name field at all.
      // referral-code-delivery's greetingLine() renders "Thanks for signing
      // up!" for a falsy firstName rather than treating a filler word as a
      // literal name.
      firstName: null,
      code,
      amountCents: EMAIL_CAPTURE_AMOUNT_CENTS,
      expiresAt: expiresAt.toDate(),
    },
    idempotencyKey: `referral-code-delivery:${code}`,
  });
  if (!emailResult.ok) console.error(`runGenerateEmailCaptureCode: referral-code-delivery failed for ${code}:`, emailResult.error);

  return { ok: true };
}

exports.generateEmailCaptureCode = onCall({ secrets: [RESEND_API_KEY] }, async (request) => {
  return runGenerateEmailCaptureCode(request.data || {});
});
// Exposed directly, same reasoning as runGenerateReferralCode above.
exports.runGenerateEmailCaptureCode = runGenerateEmailCaptureCode;

// ---------------------------------------------------------------------------
// Puppies & Pilates (Sat Oct 17, 2026) — one-off ticketed event benefiting
// paws4people. Moved from Oct 10 for weather; the event ID below keeps the
// original date so existing tickets stay put. This is a real-time $35/ticket purchase, not card-on-file
// storage, so it's a deliberate, narrowly-scoped exception to "no card
// capture on public forms" (see the payment-model comment at the top of
// this file): the card is charged once, immediately, for an already-priced
// purchase, and never stored for later use — nothing like the signup-time
// card capture that comment was written to rule out.
//
// Capacity (30 tickets total) is enforced with a Firestore counter doc
// (events/{eventId}), incremented — "reserved" — inside the same
// transaction that creates the pending ticket doc, before the Stripe
// PaymentIntent is created. It's decremented by releaseEventTicketHold (the
// client calls this from its own confirmCardPayment catch block on a
// declined card — the common case), by this function's own rollback if
// PaymentIntent creation itself fails, or — for a buyer who reserves a seat
// and then simply abandons the tab (no decline, no success) — by
// sweepExpiredEventTicketHolds below, which reclaims any hold older than
// EVENT_TICKET_HOLD_TTL_MS the next time someone tries to buy. Alison can
// still hand-adjust events/{eventId}.ticketsReserved in the Firestore
// console for anything that TTL doesn't cover.
const PUPPIES_PILATES_EVENT_ID = 'puppies-pilates-2026-10-10';
const PUPPIES_PILATES_PRICE_CENTS = 3500;
const PUPPIES_PILATES_CAPACITY = 30;
const PUPPIES_PILATES_MAX_QTY_PER_ORDER = 10;
// How long an unresolved hold (no decline, no success — the buyer just
// closed the tab) is allowed to sit on a seat before createEventTicketPaymentIntent
// is allowed to reclaim it. See sweepExpiredEventTicketHolds below.
const EVENT_TICKET_HOLD_TTL_MS = 10 * 60 * 1000;

function eventRef(eventId) {
  return db.collection('events').doc(eventId);
}
function eventTicketRef(eventId, ticketId) {
  return eventRef(eventId).collection('tickets').doc(ticketId);
}

// reason/detail distinguish *why* a ticket was released — "released" alone
// is ambiguous between a card decline (customer-side, expected) and our own
// Stripe API call failing (server-side, worth watching for a pattern) —
// both otherwise land as the same status with no way to tell them apart
// from the dashboard.
async function releaseEventTicketHoldInternal(eventId, ticketId, releasedStatus = 'released', reason = null, detail = null) {
  const ticketRef = eventTicketRef(eventId, ticketId);
  await db.runTransaction(async (tx) => {
    const ticketSnap = await tx.get(ticketRef);
    // Already released, or already paid (never release a paid ticket) — a
    // no-op either way, so a retried or late release call is always safe.
    if (!ticketSnap.exists || ticketSnap.data().status !== 'pending') return;
    const quantity = ticketSnap.data().quantity || 0;
    const evRef = eventRef(eventId);
    const evSnap = await tx.get(evRef);
    const reserved = evSnap.exists ? (evSnap.data().ticketsReserved || 0) : 0;
    tx.set(evRef, { ticketsReserved: Math.max(0, reserved - quantity) }, { merge: true });
    tx.set(ticketRef, { status: releasedStatus, releaseReason: reason, releaseDetail: detail || null }, { merge: true });
  });
}

// Reclaims any hold older than EVENT_TICKET_HOLD_TTL_MS — the abandoned-tab
// gap the comment above (on Capacity) accepted at launch. Run right before
// a new reservation checks capacity, not on a schedule: nothing else reads
// ticketsReserved live, so there's nothing to keep tidy between purchase
// attempts, and this event never has more than PUPPIES_PILATES_CAPACITY
// pending docs outstanding — small enough to filter by createdAt in memory
// rather than provision a composite (status + createdAt) index for it.
//
// A charge that actually succeeds right at the TTL boundary (buyer was just
// slow, not gone) could in theory get swept here a moment before
// confirmEventTicket marks it paid, freeing a seat that's really taken. At
// 10 minutes of slack for a card entry that normally takes well under a
// minute, on a 30-seat event, that's accepted the same way the unlimited-
// hold gap it replaces was.
async function sweepExpiredEventTicketHolds(eventId) {
  const cutoffMs = Date.now() - EVENT_TICKET_HOLD_TTL_MS;
  const pendingSnap = await eventRef(eventId).collection('tickets').where('status', '==', 'pending').get();
  const stale = pendingSnap.docs.filter((doc) => {
    const createdAt = doc.data().createdAt;
    return createdAt && createdAt.toMillis() <= cutoffMs;
  });
  for (const doc of stale) {
    await releaseEventTicketHoldInternal(eventId, doc.id, 'expired', 'ttl_expired').catch((e) => {
      console.error(`sweepExpiredEventTicketHolds: failed to release ${doc.id}:`, e.message);
    });
  }
}

// createEventTicketPaymentIntent: deliberately unauthenticated — this is a
// public ticket sale, same caller shape as runGenerateReferralCode/
// runGenerateEmailCaptureCode above. Every field is validated and
// length-capped here rather than trusted from the client, and the charge
// amount is always quantity * the hardcoded price above — never a
// client-supplied amount.
exports.createEventTicketPaymentIntent = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const payload = request.data || {};
  assertHoneypotEmpty(payload);

  const name = typeof payload.name === 'string' ? payload.name.trim().slice(0, 100) : '';
  if (!name) throw new HttpsError('invalid-argument', 'Please enter your name.');

  const email = typeof payload.email === 'string' ? payload.email.trim().slice(0, 320) : '';
  if (!email || !email.includes('@')) throw new HttpsError('invalid-argument', 'A valid email address is required.');

  const phone = typeof payload.phone === 'string' ? payload.phone.trim().slice(0, 30) : '';

  const quantity = Number(payload.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > PUPPIES_PILATES_MAX_QTY_PER_ORDER) {
    throw new HttpsError('invalid-argument', `Please select between 1 and ${PUPPIES_PILATES_MAX_QTY_PER_ORDER} tickets.`);
  }

  const amountCents = quantity * PUPPIES_PILATES_PRICE_CENTS;
  const ticketRef = eventRef(PUPPIES_PILATES_EVENT_ID).collection('tickets').doc();

  await sweepExpiredEventTicketHolds(PUPPIES_PILATES_EVENT_ID);

  // Reserve capacity and create the pending ticket doc in one transaction —
  // the counter and the ticket claiming part of it must never disagree.
  await db.runTransaction(async (tx) => {
    const evRef = eventRef(PUPPIES_PILATES_EVENT_ID);
    const evSnap = await tx.get(evRef);
    const reserved = evSnap.exists ? (evSnap.data().ticketsReserved || 0) : 0;
    if (reserved + quantity > PUPPIES_PILATES_CAPACITY) {
      const remaining = Math.max(0, PUPPIES_PILATES_CAPACITY - reserved);
      throw new HttpsError('resource-exhausted', remaining === 0
        ? 'Puppies & Pilates is sold out.'
        : `Only ${remaining} ticket${remaining === 1 ? '' : 's'} left — please lower your quantity.`);
    }
    tx.set(evRef, { ticketsReserved: reserved + quantity }, { merge: true });
    tx.set(ticketRef, {
      name, email, phone: phone || null, quantity, amountCents,
      status: 'pending',
      paymentIntentId: null,
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  try {
    const stripe = stripeClient(STRIPE_SECRET_KEY.value());
    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency: 'usd',
      receipt_email: email,
      description: `Puppies & Pilates ticket${quantity === 1 ? '' : 's'} x${quantity}`,
      metadata: { eventId: PUPPIES_PILATES_EVENT_ID, ticketId: ticketRef.id, quantity: String(quantity) },
    });
    await ticketRef.set({ paymentIntentId: paymentIntent.id }, { merge: true });
    return { clientSecret: paymentIntent.client_secret, ticketId: ticketRef.id };
  } catch (e) {
    // Stripe itself failed here (not a card decline — that happens
    // client-side, later, against the PaymentIntent this would have
    // created) — release the seats reserved above so a Stripe-API-level
    // failure never silently eats capacity.
    await releaseEventTicketHoldInternal(PUPPIES_PILATES_EVENT_ID, ticketRef.id, 'released', 'stripe_api_error', e.message ? String(e.message).slice(0, 200) : null).catch(() => {});
    console.error('createEventTicketPaymentIntent: Stripe error:', e.message);
    throw new HttpsError('internal', "Couldn't start checkout. Please try again.");
  }
});

// releaseEventTicketHold: called from the client's confirmCardPayment catch
// block when a card is declined — frees the reserved seats immediately so
// a declined card doesn't eat into the 30-ticket cap while the buyer
// retries with a different card. Unauthenticated, like
// createEventTicketPaymentIntent — the ticketId itself is the caller's
// only proof of the reservation, no different from any other unauthenticated
// form in this file.
exports.releaseEventTicketHold = onCall(async (request) => {
  const ticketId = typeof request.data?.ticketId === 'string' ? request.data.ticketId : '';
  if (!ticketId) throw new HttpsError('invalid-argument', 'Missing ticketId.');
  const reason = typeof request.data?.reason === 'string' ? request.data.reason.slice(0, 50) : 'card_declined';
  const detail = typeof request.data?.detail === 'string' ? request.data.detail.slice(0, 200) : null;
  await releaseEventTicketHoldInternal(PUPPIES_PILATES_EVENT_ID, ticketId, 'released', reason, detail);
  return { ok: true };
});

// confirmEventTicket: called by the client immediately after
// stripe.confirmCardPayment resolves without an error. Re-verifies the
// PaymentIntent's status directly with Stripe before marking the ticket
// paid and sending the confirmation email — never trusts the client's own
// report that the charge succeeded, same posture as confirmCardOnFile
// verifying its SetupIntent server-side above.
exports.confirmEventTicket = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  const ticketId = typeof request.data?.ticketId === 'string' ? request.data.ticketId : '';
  if (!ticketId) throw new HttpsError('invalid-argument', 'Missing ticketId.');

  const ticketRef = eventTicketRef(PUPPIES_PILATES_EVENT_ID, ticketId);
  const ticketSnap = await ticketRef.get();
  if (!ticketSnap.exists) throw new HttpsError('not-found', 'Ticket not found.');
  const ticket = ticketSnap.data();

  // Already confirmed (e.g. the client retried this call after a dropped
  // response) — return success without re-charging or re-emailing.
  if (ticket.status === 'paid') return { ok: true };
  if (!ticket.paymentIntentId) throw new HttpsError('failed-precondition', 'This ticket has no payment attached yet.');

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const paymentIntent = await stripe.paymentIntents.retrieve(ticket.paymentIntentId);
  if (paymentIntent.status !== 'succeeded') {
    return { ok: false, status: paymentIntent.status };
  }

  await ticketRef.set({ status: 'paid', paidAt: FieldValue.serverTimestamp() }, { merge: true });

  const emailResult = await sendEmail({
    to: ticket.email,
    template: 'event-ticket-confirmed',
    data: { name: ticket.name, quantity: ticket.quantity, amountCents: ticket.amountCents },
    idempotencyKey: `event-ticket-confirmed:${ticketId}`,
  });
  if (!emailResult.ok) console.error(`confirmEventTicket: confirmation email failed for ${ticketId}:`, emailResult.error);

  return { ok: true };
});

// resendEventTicketConfirmation: admin-only recovery path for a paid ticket
// whose confirmation email never actually sent. confirmEventTicket itself
// won't retry — it early-returns { ok: true } as soon as ticket.status is
// already 'paid' — so a send that failed once (the RESEND_API_KEY-missing
// window this ticket type shipped with, 2026-09-04 through the fix here,
// is the known case) stays failed forever without a separate path back to
// sendEmail. Reuses the same idempotencyKey confirmEventTicket used, so
// sendEmail's own "don't re-send a succeeded send" guard still applies —
// this can only ever retry a send that's missing or previously failed.
// Called from admin/dashboard.html's Puppies & Pilates guest list.
exports.resendEventTicketConfirmation = onCall({ secrets: [RESEND_API_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);

  const ticketId = typeof request.data?.ticketId === 'string' ? request.data.ticketId : '';
  if (!ticketId) throw new HttpsError('invalid-argument', 'Missing ticketId.');

  const ticketRef = eventTicketRef(PUPPIES_PILATES_EVENT_ID, ticketId);
  const ticketSnap = await ticketRef.get();
  if (!ticketSnap.exists) throw new HttpsError('not-found', 'Ticket not found.');
  const ticket = ticketSnap.data();
  if (ticket.status !== 'paid') throw new HttpsError('failed-precondition', 'This ticket is not paid, so there\'s nothing to confirm.');

  const emailResult = await sendEmail({
    to: ticket.email,
    template: 'event-ticket-confirmed',
    data: { name: ticket.name, quantity: ticket.quantity, amountCents: ticket.amountCents },
    idempotencyKey: `event-ticket-confirmed:${ticketId}`,
  });
  if (!emailResult.ok) throw new HttpsError('internal', emailResult.error || 'Send failed.');
  return { ok: true };
});

// cancelEventTicket: admin-only cancel + refund of some or all of a paid
// order, from admin/dashboard.html's Puppies & Pilates guest list. The
// refund is per-ticket at the order's own price (amountCents / quantity),
// never a client-supplied amount. A partial cancel keeps the order 'paid'
// and records refundedQuantity/refundedCents; cancelling the last ticket
// flips it to 'cancelled'. Cancelled seats come off ticketsReserved so the
// capacity counter matches who's actually coming.
//
// refundInProgress is a lock against a double-click or two open tabs: it's
// claimed in a transaction before Stripe is called and cleared after. The
// Stripe idempotency key is pinned to the refundedQuantity the refund
// started from, so even a retry after a crash between the refund and the
// Firestore update replays the same refund instead of issuing a second
// one. If a crash ever does strand the lock, clear refundInProgress on the
// ticket doc in the Firestore console.
exports.cancelEventTicket = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);

  const ticketId = typeof request.data?.ticketId === 'string' ? request.data.ticketId : '';
  if (!ticketId) throw new HttpsError('invalid-argument', 'Missing ticketId.');
  const cancelQty = Number(request.data?.quantity);
  if (!Number.isInteger(cancelQty) || cancelQty < 1) throw new HttpsError('invalid-argument', 'Choose how many tickets to cancel.');

  const ticketRef = eventTicketRef(PUPPIES_PILATES_EVENT_ID, ticketId);
  let ticket;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ticketRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Ticket not found.');
    ticket = snap.data();
    if (ticket.status !== 'paid') throw new HttpsError('failed-precondition', 'Only paid tickets can be canceled.');
    if (ticket.refundInProgress) throw new HttpsError('failed-precondition', 'A refund for this order is already in progress.');
    if (!ticket.paymentIntentId) throw new HttpsError('failed-precondition', 'This order has no payment attached.');
    const remaining = (ticket.quantity || 0) - (ticket.refundedQuantity || 0);
    if (cancelQty > remaining) {
      throw new HttpsError('invalid-argument', `This order only has ${remaining} ticket${remaining === 1 ? '' : 's'} left to cancel.`);
    }
    tx.set(ticketRef, { refundInProgress: true }, { merge: true });
  });

  const alreadyRefundedQty = ticket.refundedQuantity || 0;
  const perTicketCents = Math.round((ticket.amountCents || 0) / (ticket.quantity || 1));
  const refundCents = perTicketCents * cancelQty;

  let refund;
  try {
    const stripe = stripeClient(STRIPE_SECRET_KEY.value());
    refund = await stripe.refunds.create({
      payment_intent: ticket.paymentIntentId,
      amount: refundCents,
      reason: 'requested_by_customer',
      metadata: { eventId: PUPPIES_PILATES_EVENT_ID, ticketId, cancelledQuantity: String(cancelQty) },
    }, { idempotencyKey: `event-ticket-refund:${ticketId}:${alreadyRefundedQty}:${cancelQty}` });
  } catch (e) {
    await ticketRef.set({ refundInProgress: false }, { merge: true }).catch(() => {});
    console.error(`cancelEventTicket: Stripe refund failed for ${ticketId}:`, e.message);
    throw new HttpsError('internal', `Stripe refund failed: ${e.message}`);
  }

  const newRefundedQty = alreadyRefundedQty + cancelQty;
  const fullyCancelled = newRefundedQty >= (ticket.quantity || 0);
  await db.runTransaction(async (tx) => {
    const evRef = eventRef(PUPPIES_PILATES_EVENT_ID);
    const evSnap = await tx.get(evRef);
    const reserved = evSnap.exists ? (evSnap.data().ticketsReserved || 0) : 0;
    tx.set(evRef, { ticketsReserved: Math.max(0, reserved - cancelQty) }, { merge: true });
    tx.set(ticketRef, {
      status: fullyCancelled ? 'cancelled' : 'paid',
      refundInProgress: false,
      refundedQuantity: newRefundedQty,
      refundedCents: (ticket.refundedCents || 0) + refundCents,
      refunds: FieldValue.arrayUnion({ refundId: refund.id, quantity: cancelQty, amountCents: refundCents, at: new Date() }),
      ...(fullyCancelled ? { cancelledAt: FieldValue.serverTimestamp() } : {}),
    }, { merge: true });
  });

  const emailResult = await sendEmail({
    to: ticket.email,
    template: 'event-ticket-cancelled',
    data: {
      name: ticket.name,
      cancelledQuantity: cancelQty,
      refundCents,
      remainingQuantity: (ticket.quantity || 0) - newRefundedQty,
    },
    idempotencyKey: `event-ticket-cancelled:${refund.id}`,
  });
  if (!emailResult.ok) console.error(`cancelEventTicket: cancellation email failed for ${ticketId}:`, emailResult.error);

  return { ok: true, refundCents, fullyCancelled, emailSent: !!emailResult.ok };
});

const FRIENDS_FAMILY_DEFAULT_MAX_REDEMPTIONS = 1;
const FRIENDS_FAMILY_DISCOUNT_PERCENT = 25; // 40 until 2026-12-31

// Admin-only Friends & Family code generation — deliberately its own
// function, not folded into runGenerateReferralCode. That function's whole
// shape (anonymous caller, honeypot, email dedup, sends the code by email)
// is built for the /welcomehome public intake form; a Friends & Family code
// is created by admin, for a specific small group Alison is personally
// giving it to, and is never emailed by this system at all — she shares it
// herself. Overloading one function with a source-based branch here would
// mean every future change to the anonymous intake path has to reason about
// whether it also affects this admin-only, no-email, capped-redemption
// path — cheaper to keep them fully separate.
async function runGenerateFriendsFamilyCode(payload = {}) {
  const maxRedemptionsInput = payload.maxRedemptions;
  const maxRedemptions = Number.isInteger(maxRedemptionsInput) && maxRedemptionsInput > 0
    ? maxRedemptionsInput
    : FRIENDS_FAMILY_DEFAULT_MAX_REDEMPTIONS;
  const notes = typeof payload.notes === 'string' && payload.notes.trim()
    ? payload.notes.trim().slice(0, 500)
    : null;

  const code = await createReferralCodeDoc({
    source: 'friends_family',
    building: null,
    agent: null,
    brokerage: null,
    submittedName: null,
    submittedPhone: null,
    submittedEmail: null,
    notes,
    referrerId: null,
    referrerName: null,
    attribution: null,
    discountPercent: FRIENDS_FAMILY_DISCOUNT_PERCENT,
    maxRedemptions,
    redemptionCount: 0,
    createdAt: FieldValue.serverTimestamp(),
    status: 'active',
    creditIssued: false,
  });

  return { code, maxRedemptions, discountPercent: FRIENDS_FAMILY_DISCOUNT_PERCENT };
}

exports.generateFriendsFamilyCode = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  return runGenerateFriendsFamilyCode(request.data || {});
});
// Exposed directly, same reasoning as runGenerateReferralCode above.
exports.runGenerateFriendsFamilyCode = runGenerateFriendsFamilyCode;

// ── Event codes ─────────────────────────────────────────────────────────────
// Admin-named, shared flat-credit codes for in-person marketing (a code
// printed on a postcard at an event). Unlike every other code type the admin
// picks the code itself, so it can't go through createReferralCodeDoc's
// random-id path. Redemption reuses the ordinary flat-credit flow end to end
// (validateReferralCode → referredByCode → first-payment discount, capped at
// half that charge); the only event-specific rule is one redemption per
// person, enforced in resolveNewMemberReferralDiscount.
//
// amountCents is required and always written — a flat code missing it falls
// back to $50 everywhere (the `?? 5000` default), which must never happen
// silently for a code printed with a different amount. Codes are upper-case
// only (both public forms and validateReferralCode upper-case what's typed),
// and the PCLC prefix stays reserved for generated codes.
const EVENT_CODE_PATTERN = /^[A-Z0-9]{4,20}$/;
const EVENT_CODE_MAX_AMOUNT_CENTS = 10000; // $100

async function runGenerateEventCode(payload = {}) {
  const code = typeof payload.code === 'string' ? payload.code.trim().toUpperCase() : '';
  if (!EVENT_CODE_PATTERN.test(code)) {
    throw new HttpsError('invalid-argument', 'The code must be 4–20 letters or numbers, with no spaces.');
  }
  if (code.startsWith('PCLC')) {
    throw new HttpsError('invalid-argument', 'Codes starting with PCLC are reserved for automatically generated codes.');
  }

  const amountCents = payload.amountCents;
  if (!Number.isInteger(amountCents) || amountCents < 100 || amountCents > EVENT_CODE_MAX_AMOUNT_CENTS) {
    throw new HttpsError('invalid-argument', 'The amount must be between $1 and $100.');
  }

  // Expires at the end of the chosen day, Eastern time.
  const expiresDate = parseIsoDateStrict(payload.expiresOn);
  if (!expiresDate) throw new HttpsError('invalid-argument', 'The expiry date must be YYYY-MM-DD.');
  const expiresAt = easternTimeToUtc(expiresDate.getUTCFullYear(), expiresDate.getUTCMonth(), expiresDate.getUTCDate(), 23, 59);
  if (expiresAt.getTime() <= Date.now()) throw new HttpsError('invalid-argument', 'The expiry date must be in the future.');

  const eventName = typeof payload.eventName === 'string' ? payload.eventName.trim().slice(0, 100) : '';
  if (!eventName) throw new HttpsError('invalid-argument', 'An event name is required.');

  try {
    await db.collection('referralCodes').doc(code).create({
      code,
      source: 'event',
      eventName,
      amountCents,
      expiresAt: Timestamp.fromDate(expiresAt),
      redemptionCount: 0,
      referrerId: null,
      referrerName: null,
      attribution: null,
      createdAt: FieldValue.serverTimestamp(),
      status: 'active',
      creditIssued: false,
    });
  } catch (e) {
    if (e.code === 6) throw new HttpsError('already-exists', `The code ${code} already exists.`); // gRPC ALREADY_EXISTS
    throw e;
  }

  return { code, amountCents, expiresOn: payload.expiresOn, eventName };
}

exports.generateEventCode = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  return runGenerateEventCode(request.data || {});
});
// Exposed directly, same reasoning as runGenerateReferralCode above.
exports.runGenerateEventCode = runGenerateEventCode;

const WAITLIST_AREA_AMOUNT_CENTS = 2000; // $20
const WAITLIST_AREA_EXPIRY_MS = EMAIL_CAPTURE_EXPIRY_MS; // 90 days, same window as the homepage email-capture offer
const WAITLIST_AREA_RADIUS_MI = 1;

// Admin action on a 'waitlist' submission (index.html's "Notify me" capture
// on the homepage coverage checker) whose address fell outside the service
// area. One click: (1) adds a new radius zone centered on the address, so
// the homepage checker (and anything else that ever reads coverageZones)
// now serves it and everything within a mile, (2) issues the same $20
// credit the email-capture offer grants, and (3) emails the person that
// coverage was expanded to reach them.
//
// Not wrapped in a transaction — coverageZones/referralCodes/submissions
// are three separate writes, same non-atomic multi-step shape every other
// admin action in this file already has (e.g. declineServiceRequest's
// cleanup + email). areaAcceptedAt is written LAST and is what gates
// re-entry (checked below), so a failure partway through always surfaces as
// a retryable error, never a silent double-grant — the worst a retry can do
// is leave one extra, harmless duplicate coverageZones doc if the first
// attempt got that far before failing later.
//
// Coordinates: the waitlist doc's own lat/lng (set at submit time by
// index.html's coverage checker) are used when present. Some entries have
// null lat/lng (address typed but never resolved through the picker, or
// edited after checking) — for those, admin supplies lat/lng directly
// (dashboard.html prompts for them, same lightweight prompt() pattern as
// promptGenerateFriendsFamilyCode) rather than this function attempting any
// geocoding of its own — there's no Maps/geocoding usage anywhere in
// functions/ today, and standing one up for a rare admin action isn't worth
// a new secret + ongoing cost.
async function runAcceptWaitlistArea(payload, auth) {
  await assertIsAdmin(auth);
  const { submissionId, lat: latOverride, lng: lngOverride } = payload || {};
  if (!submissionId || typeof submissionId !== 'string') {
    throw new HttpsError('invalid-argument', 'submissionId is required.');
  }

  const subRef = db.collection('submissions').doc(submissionId);
  const subSnap = await subRef.get();
  const sub = subSnap.data();
  if (!sub) throw new HttpsError('not-found', 'Submission not found.');
  if (sub.type !== 'waitlist') {
    throw new HttpsError('failed-precondition', `Expected a waitlist entry, got ${sub.type}.`);
  }
  if (sub.areaAcceptedAt) {
    throw new HttpsError('already-exists', "This waitlist entry's area was already accepted.");
  }
  if (!sub.email) {
    throw new HttpsError('failed-precondition', 'This waitlist entry has no email on file.');
  }

  // Prefer an explicit admin-supplied override (for an entry with no
  // resolved coordinates) over the doc's own lat/lng — never a silent blend
  // of the two.
  const lat = typeof latOverride === 'number' ? latOverride : sub.lat;
  const lng = typeof lngOverride === 'number' ? lngOverride : sub.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw new HttpsError('invalid-argument', 'This entry has no coordinates on file — supply lat/lng to accept it.');
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new HttpsError('invalid-argument', 'lat/lng out of range.');
  }

  await db.collection('coverageZones').add({
    center: { lat, lng },
    radiusMi: WAITLIST_AREA_RADIUS_MI,
    source: 'waitlist_accept',
    submissionId,
    createdAt: FieldValue.serverTimestamp(),
  });

  const submittedEmail = sub.email;
  const submittedEmailNormalized = normalizeEmail(submittedEmail);
  const expiresAt = Timestamp.fromMillis(Date.now() + WAITLIST_AREA_EXPIRY_MS);

  const code = await createReferralCodeDoc({
    source: 'waitlist_accept',
    building: null,
    agent: null,
    brokerage: null,
    submittedName: null,
    submittedPhone: null,
    submittedEmail,
    submittedEmailNormalized,
    notes: sub.address || null,
    referrerId: null,
    referrerName: null,
    attribution: null,
    amountCents: WAITLIST_AREA_AMOUNT_CENTS,
    expiresAt,
    createdAt: FieldValue.serverTimestamp(),
    status: 'active',
    creditIssued: false,
  });

  // Fire-and-forget, same contract as every other sendEmail() caller — see
  // runGenerateReferralCode's own comment above. A failed send never blocks
  // the coverage expansion or code (both already committed above) from
  // taking effect.
  const emailResult = await sendEmail({
    to: submittedEmail,
    template: 'waitlist-area-accepted',
    data: {
      address: sub.address || null,
      code,
      amountCents: WAITLIST_AREA_AMOUNT_CENTS,
      expiresAt: expiresAt.toDate(),
    },
    idempotencyKey: `waitlist-area-accepted:${submissionId}`,
  });
  if (!emailResult.ok) console.error(`runAcceptWaitlistArea: waitlist-area-accepted failed for submission ${submissionId}:`, emailResult.error);

  // Written last — see this function's header comment on why that ordering
  // is what makes a partial failure retryable instead of a silent
  // double-grant.
  await subRef.update({
    areaAcceptedAt: FieldValue.serverTimestamp(),
    referralCode: code,
    inArea: true,
    read: true,
  });

  return { code };
}

exports.acceptWaitlistArea = onCall({ secrets: [RESEND_API_KEY] }, async (request) => {
  return runAcceptWaitlistArea(request.data || {}, request.auth);
});

// Member portal "Refer a Friend" tab: an existing member's own evergreen
// referral code, generated once and reused thereafter. Unlike
// generateReferralCode (anonymous /welcomehome intake), this is auth-gated —
// request.auth.uid IS the referrer, so there's no client payload to spoof
// identity from, and no assertIsAdmin(): any signed-in member may fetch
// their own code, never anyone else's.
//
// Deliberately excluded from the honeypot/dedup work added for the two
// anonymous code-issuing callables above (runGenerateReferralCode,
// runGenerateEmailCaptureCode) — not an oversight. None of the three
// problems those exist for apply here: (1) no anonymous access at all, the
// unauthenticated throw below is the first line; (2) no email/contact input
// to farm — the code is keyed to request.auth.uid, not an arbitrary string
// the caller controls; (3) no repeated-send cost to protect (this function
// never calls sendEmail — the code is shown in-app only, see
// referral-code-delivery.js's own scope note), and the fast-path +
// transaction re-check below make repeated calls a pure no-op, never a
// second write.
exports.getOrCreateMemberReferralCode = onCall({}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }
  const uid = request.auth.uid;
  const memberRef = db.collection('members').doc(uid);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists) {
    throw new HttpsError('not-found', 'Member not found.');
  }

  // Fast path: most calls are a returning visit to the tab, and the code
  // never changes once set — no need to generate anything.
  const existing = memberSnap.data().referralCode;
  if (existing) return { code: existing };

  // Generate the candidate BEFORE opening the transaction below. A Firestore
  // transaction can't retry a doc-already-exists collision itself — that
  // precondition is only checked at commit time, which would abort the
  // whole transaction rather than let us try another candidate — so
  // collision retries (createReferralCodeDoc) have to happen outside it.
  // The transaction below decides only whether THIS candidate becomes the
  // member's code, not whether the code itself is unique.
  const candidateCode = await createReferralCodeDoc({
    source: 'member_referral',
    building: null,
    agent: null,
    brokerage: null,
    submittedName: null,
    submittedPhone: null,
    submittedEmail: null,
    notes: null,
    referrerId: uid,
    referrerName: memberSnap.data().name || null,
    createdAt: FieldValue.serverTimestamp(),
    status: 'active',
    creditIssued: false,
  });

  // Re-checks referralCode INSIDE the transaction (not just the fast-path
  // read above) so two concurrent calls for the same member — double-click,
  // two tabs — can't both "win": whichever transaction commits first claims
  // candidateCode on the member doc; the other sees referralCode already set
  // and discards its own candidate. That candidate is left as a harmless,
  // never-returned orphan doc in referralCodes — cheaper than the complexity
  // of deleting it, and referralCodes has no delete path from any client
  // anyway.
  return db.runTransaction(async (tx) => {
    const freshMemberSnap = await tx.get(memberRef);
    const freshExisting = freshMemberSnap.data()?.referralCode;
    if (freshExisting) return { code: freshExisting };

    tx.update(memberRef, { referralCode: candidateCode });
    return { code: candidateCode };
  });
});

// ── Refer a Friend invites ──────────────────────────────────────────────────
// The portal's Refer a Friend tab sends the member's code to a friend FROM
// Port City Leash Club (replacing the old mailto: button, which sent from
// the member's own mail app and left us with no record of who was invited).
// Each invite is recorded at referralCodes/{code}/invites/{emailHash} so the
// member's tab and the admin Referral Codes table can show it, and so the
// friend becomes a named warm lead.
//
// The friend never opted in, so the guards here exist to protect the
// sending domain's reputation, not money:
//   - one invite per friend's address, ever, across every member — a
//     top-level referralInviteEmails/{emailHash} lock doc taken with
//     .create() (atomic, no collection-group index needed);
//   - no invite to an existing member or to the member themself;
//   - REFERRAL_INVITE_DAILY_LIMIT per member per rolling 24h;
//   - no member-written text in the email (see referral-invite.js).
const REFERRAL_INVITE_DAILY_LIMIT = 10;
const REFERRAL_INVITE_AMOUNT_CENTS = 5000; // member_referral codes never set amountCents — same `?? 5000` default
const REFERRAL_SHARE_BASE_URL = 'https://www.portcityleashclub.com/';
const REFERRAL_INVITE_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// referralInviteUnsubscribe below, on its cloudfunctions.net address.
const REFERRAL_UNSUBSCRIBE_URL = 'https://us-central1-port-city-leash-club-827ab.cloudfunctions.net/referralInviteUnsubscribe';

function referralUnsubscribeUrl(code, emailHash, token) {
  return `${REFERRAL_UNSUBSCRIBE_URL}?c=${encodeURIComponent(code)}&i=${emailHash}&t=${token}`;
}

function referralInviteEmailHash(normalizedEmail) {
  return crypto.createHash('sha256').update(normalizedEmail).digest('hex');
}

function referralShareLink(code) {
  return `${REFERRAL_SHARE_BASE_URL}?code=${encodeURIComponent(code)}`;
}

async function runSendReferralInvite(uid, payload = {}) {
  const friendName = typeof payload.friendName === 'string' ? payload.friendName.trim().slice(0, 80) : '';
  const friendEmail = typeof payload.friendEmail === 'string' ? payload.friendEmail.trim().slice(0, 320) : '';
  if (!friendName) throw new HttpsError('invalid-argument', "Please enter your friend's name.");
  if (!REFERRAL_INVITE_EMAIL_PATTERN.test(friendEmail)) throw new HttpsError('invalid-argument', 'Please enter a valid email address.');
  const friendEmailNormalized = normalizeEmail(friendEmail);

  const memberSnap = await db.collection('members').doc(uid).get();
  if (!memberSnap.exists) throw new HttpsError('not-found', 'Member not found.');
  const member = memberSnap.data();
  const code = member.referralCode;
  if (!code) throw new HttpsError('failed-precondition', 'Your referral code is still being set up. Refresh the page and try again.');

  if (friendEmailNormalized === (member.emailNormalized || normalizeEmail(member.email))) {
    throw new HttpsError('invalid-argument', "That's your own email address. Enter your friend's instead.");
  }
  // Deliberately the same message for "already a client" and "already
  // invited by someone" — a member shouldn't be able to use this form to
  // find out whether an address belongs to one of our clients.
  const alreadyMessage = "We can't send an invite to that address. It may already be on file with us.";
  if (await findMemberByEmail(friendEmailNormalized)) {
    throw new HttpsError('already-exists', alreadyMessage);
  }

  const codeRef = db.collection('referralCodes').doc(code);
  const since = Timestamp.fromMillis(Date.now() - 24 * 60 * 60 * 1000);
  const recent = await codeRef.collection('invites').where('createdAt', '>=', since).get();
  if (recent.size >= REFERRAL_INVITE_DAILY_LIMIT) {
    throw new HttpsError('resource-exhausted', `You can send up to ${REFERRAL_INVITE_DAILY_LIMIT} invites a day. Try again tomorrow.`);
  }

  const emailHash = referralInviteEmailHash(friendEmailNormalized);
  try {
    await db.collection('referralInviteEmails').doc(emailHash).create({
      code, referrerId: uid, createdAt: FieldValue.serverTimestamp(),
    });
  } catch (e) {
    if (e.code === 6) throw new HttpsError('already-exists', alreadyMessage); // gRPC ALREADY_EXISTS
    throw e;
  }

  const inviteRef = codeRef.collection('invites').doc(emailHash);
  // Random per-invite secret in the unsubscribe link, so knowing someone's
  // email address isn't enough to unsubscribe them.
  const unsubscribeToken = crypto.randomBytes(16).toString('hex');
  const unsubscribeUrl = referralUnsubscribeUrl(code, emailHash, unsubscribeToken);
  await inviteRef.set({
    unsubscribeToken,
    friendName,
    friendEmail,
    friendEmailNormalized,
    referrerId: uid,
    referrerName: member.name || null,
    status: 'sending',
    createdAt: FieldValue.serverTimestamp(),
  });

  const emailResult = await sendEmail({
    to: friendEmail,
    template: 'referral-invite',
    data: {
      friendFirstName: friendName.split(/\s+/)[0],
      referrerName: member.name || 'A friend',
      code,
      amountCents: REFERRAL_INVITE_AMOUNT_CENTS,
      link: referralShareLink(code),
      unsubscribeUrl,
    },
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    idempotencyKey: `referral-invite:${code}:${emailHash}`,
  });

  if (!emailResult.ok) {
    console.error(`runSendReferralInvite: invite from ${uid} failed to send:`, emailResult.error);
    // Release the lock so the member can try the same address again —
    // nothing reached the friend, so there's no reputation reason to block it.
    await inviteRef.delete().catch(() => {});
    await db.collection('referralInviteEmails').doc(emailHash).delete().catch(() => {});
    throw new HttpsError('internal', "We couldn't send that invite right now. Please try again in a few minutes.");
  }

  await inviteRef.set({ status: 'sent', sentAt: FieldValue.serverTimestamp() }, { merge: true });
  return { ok: true };
}

exports.sendReferralInvite = onCall({ secrets: [RESEND_API_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  return runSendReferralInvite(request.auth.uid, request.data || {});
});
// Exposed directly, same reasoning as runGenerateReferralCode.
exports.runSendReferralInvite = runSendReferralInvite;

// Unsubscribe link from the Refer a Friend invite email. GET shows a
// confirm button (so a mail scanner opening the link doesn't unsubscribe
// anyone); POST records it — the button, or a mail app's one-click
// List-Unsubscribe, which POSTs to the same URL. The address goes into
// emailUnsubscribes/{sha256(email)}, which any future marketing send
// (e.g. a warm-lead email) must skip. The invite's own lock doc already
// stops a second invite to the address.
function unsubscribePage(title, bodyHtml) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title} | Port City Leash Club</title></head>
<body style="margin:0;background:#F4F0EA;font-family:'DM Sans',Helvetica,Arial,sans-serif;color:#0D1B2A;">
<div style="max-width:480px;margin:64px auto;padding:32px 24px;background:#fff;border-radius:8px;border:1px solid rgba(13,27,42,0.08);text-align:center;">
<p style="margin:0 0 12px;font-family:'Cormorant Garamond',Georgia,serif;font-size:28px;">${title}</p>${bodyHtml}
<p style="margin:24px 0 0;font-size:13px;"><a href="https://www.portcityleashclub.com" style="color:#C17B6F;">portcityleashclub.com</a></p></div></body></html>`;
}

exports.referralInviteUnsubscribe = onRequest(async (req, res) => {
  const code = typeof req.query.c === 'string' ? req.query.c : '';
  const emailHash = typeof req.query.i === 'string' ? req.query.i : '';
  const token = typeof req.query.t === 'string' ? req.query.t : '';
  const invalid = () => res.status(400).send(unsubscribePage('Link not recognized', '<p style="margin:0;font-size:15px;line-height:1.6;">This unsubscribe link isn\'t valid. Reply to any of our emails or write to hello@portcityleashclub.com and we\'ll take you off our list.</p>'));
  if (!/^[A-Z0-9-]{4,24}$/.test(code) || !/^[a-f0-9]{64}$/.test(emailHash) || !/^[a-f0-9]{32}$/.test(token)) return invalid();

  const inviteRef = db.collection('referralCodes').doc(code).collection('invites').doc(emailHash);
  const inviteSnap = await inviteRef.get();
  const invite = inviteSnap.data();
  if (!invite || invite.unsubscribeToken !== token) return invalid();

  if (req.method === 'POST') {
    await db.collection('emailUnsubscribes').doc(emailHash).set({
      email: invite.friendEmail || null,
      source: 'referral_invite',
      code,
      createdAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    await inviteRef.set({ unsubscribed: true, unsubscribedAt: FieldValue.serverTimestamp() }, { merge: true });
    return res.status(200).send(unsubscribePage("You're unsubscribed", '<p style="margin:0;font-size:15px;line-height:1.6;">We won\'t send you any more emails.</p>'));
  }
  if (req.method !== 'GET') return res.status(405).send('');

  const action = `?c=${encodeURIComponent(code)}&i=${emailHash}&t=${token}`;
  return res.status(200).send(unsubscribePage('Unsubscribe', `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;">Stop all emails from Port City Leash Club?</p>
<form method="POST" action="${action}"><button type="submit" style="background:#C17B6F;color:#fff;border:none;border-radius:6px;padding:12px 28px;font-size:14px;font-weight:500;cursor:pointer;">Unsubscribe</button></form>`));
});

// Unsubscribe link for one-off marketing emails (the warm-lead mailing
// list), which go out from a local Resend script rather than sendEmail, so
// there's no per-recipient doc to hold a random token. Instead the link
// carries the address (base64url) plus an HMAC of it under
// MARKETING_UNSUBSCRIBE_KEY; the sending script reads the same secret via
// `firebase functions:secrets:access`. Same GET-confirm / POST-record shape
// and the same emailUnsubscribes/{sha256(email)} list as the invite link,
// so one list covers both.
const MARKETING_UNSUBSCRIBE_KEY = defineSecret('MARKETING_UNSUBSCRIBE_KEY');

function marketingUnsubscribeToken(email, key) {
  return crypto.createHmac('sha256', key).update(email).digest('hex').slice(0, 32);
}

exports.marketingUnsubscribe = onRequest({ secrets: [MARKETING_UNSUBSCRIBE_KEY] }, async (req, res) => {
  const encoded = typeof req.query.e === 'string' ? req.query.e : '';
  const token = typeof req.query.t === 'string' ? req.query.t : '';
  const invalid = () => res.status(400).send(unsubscribePage('Link not recognized', '<p style="margin:0;font-size:15px;line-height:1.6;">This unsubscribe link isn\'t valid. Reply to any of our emails or write to hello@portcityleashclub.com and we\'ll take you off our list.</p>'));
  if (!/^[A-Za-z0-9_-]{4,400}$/.test(encoded) || !/^[a-f0-9]{32}$/.test(token)) return invalid();
  const email = Buffer.from(encoded, 'base64url').toString('utf8').trim().toLowerCase();
  if (!REFERRAL_INVITE_EMAIL_PATTERN.test(email)) return invalid();
  const expected = marketingUnsubscribeToken(email, MARKETING_UNSUBSCRIBE_KEY.value());
  if (!crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return invalid();

  if (req.method === 'POST') {
    await db.collection('emailUnsubscribes').doc(referralInviteEmailHash(email)).set({
      email,
      source: 'marketing',
      createdAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return res.status(200).send(unsubscribePage("You're unsubscribed", '<p style="margin:0;font-size:15px;line-height:1.6;">We won\'t send you any more emails.</p>'));
  }
  if (req.method !== 'GET') return res.status(405).send('');

  const action = `?e=${encoded}&t=${token}`;
  return res.status(200).send(unsubscribePage('Unsubscribe', `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;">Stop all emails from Port City Leash Club?</p>
<form method="POST" action="${action}"><button type="submit" style="background:#C17B6F;color:#fff;border:none;border-radius:6px;padding:12px 28px;font-size:14px;font-weight:500;cursor:pointer;">Unsubscribe</button></form>`));
});

// Called from both referrer-credit paths (finalizeNewMemberReferralDiscount
// and runFirstPaymentReferralCredit) right after issueReferralCredit
// succeeds for the referring member. Only writes a notice doc — the email
// itself goes out from onReferralCreditNotice below, so the charge paths
// never need RESEND_API_KEY bound. Never throws: the credit has already
// been issued, and a notification problem must never be recorded as a
// credit-issuance failure. .create() keyed by the new member's id makes a
// retried path a no-op rather than a second email.
async function recordReferralCreditNotice(code, referrerId, referrerData, newMemberId, amountCents) {
  try {
    const newMemberSnap = await db.collection('members').doc(newMemberId).get();
    const newMemberName = newMemberSnap.data()?.name || '';
    await db.collection('referralCodes').doc(code).collection('creditNotices').doc(newMemberId).create({
      referrerId,
      friendFirstName: newMemberName.trim().split(/\s+/)[0] || null,
      amountCents,
      isMembershipTier: referrerData.tier === 'Member',
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (e) {
    if (e.code === 6) return; // already recorded on an earlier pass
    console.error(`recordReferralCreditNotice: failed for code ${code}, new member ${newMemberId}:`, e.message);
  }
}

// Refer a Friend tab: the friends who signed up with this member's own
// referral code, and whether each one has earned the member a credit yet.
// Who signed up comes from each friend's billing doc (referredByCode, set at
// conversion); credit earned comes from the creditNotices recorded by
// recordReferralCreditNotice above. First names only — a member doesn't
// need a friend's full name or contact details.
// memberId: admin-only, for the read-only portal preview.
exports.getMyReferrals = onCall({}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  let uid = request.auth.uid;
  if (request.data?.memberId) {
    await assertIsAdmin(request.auth);
    uid = String(request.data.memberId);
  }
  const code = (await db.collection('members').doc(uid).get()).data()?.referralCode;
  if (!code) return { referrals: [] };

  const [billingSnaps, noticeSnaps] = await Promise.all([
    db.collectionGroup('private').where('referredByCode', '==', code).get(),
    db.collection('referralCodes').doc(code).collection('creditNotices').get(),
  ]);
  const notices = new Map(noticeSnaps.docs.map((d) => [d.id, d.data()]));
  const friendIds = new Set();
  billingSnaps.docs.forEach((d) => {
    const friendId = d.ref.parent.parent?.id;
    if (d.id === 'billing' && friendId && friendId !== uid) friendIds.add(friendId);
  });
  notices.forEach((n, friendId) => friendIds.add(friendId));

  const referrals = (await Promise.all([...friendIds].map(async (friendId) => {
    const friend = (await db.collection('members').doc(friendId).get()).data();
    const notice = notices.get(friendId);
    const firstName = (friend?.name || '').trim().split(/\s+/)[0] || notice?.friendFirstName || null;
    if (!firstName) return null;
    return {
      firstName,
      creditCents: notice?.amountCents || 0,
      creditedAt: notice?.createdAt?.toMillis?.() || null,
    };
  }))).filter(Boolean);
  // Credited friends first (newest first), then the ones still pending.
  referrals.sort((a, b) => (b.creditedAt || 0) - (a.creditedAt || 0) || a.firstName.localeCompare(b.firstName));
  return { referrals };
});

exports.onReferralCreditNotice = onDocumentCreated({
  document: 'referralCodes/{code}/creditNotices/{newMemberId}',
  secrets: [RESEND_API_KEY],
}, async (event) => {
  const notice = event.data?.data();
  if (!notice?.referrerId) return;
  const referrerSnap = await db.collection('members').doc(notice.referrerId).get();
  const referrer = referrerSnap.data();
  if (!referrer?.email) {
    console.error(`onReferralCreditNotice: referrer ${notice.referrerId} has no email on file — no notice sent.`);
    return;
  }
  const dogNames = referrer.dogs?.length ? referrer.dogs.map((d) => d.name) : [referrer.dogName];
  const result = await sendEmail({
    to: referrer.email,
    template: 'referral-credit-earned',
    data: {
      firstName: (referrer.name || '').trim().split(/\s+/)[0] || null,
      friendFirstName: notice.friendFirstName || null,
      amountCents: notice.amountCents,
      isMembershipTier: !!notice.isMembershipTier,
      dogNames: dogNames.filter(Boolean),
    },
    idempotencyKey: `referral-credit-earned:${event.params.code}:${event.params.newMemberId}`,
  });
  if (!result.ok) console.error(`onReferralCreditNotice: send failed for referrer ${notice.referrerId}:`, result.error);
});

// Member's own referral credit balance, as one combined number — see
// issueReferralCredit's tier split: membership-tier credit lives as a real
// Stripe customer-balance credit (negative balance = credit, per
// issueStripeBalanceCredit above), Travel-tier credit lives in
// pendingReferralCredit on the billing subdoc (no ongoing subscription for a
// Stripe balance to apply against). A member could in principle have a
// nonzero amount in either depending on tier history, so both are summed
// rather than branching on current tier. Reads Stripe live rather than
// mirroring a field into Firestore, so this can never drift from what
// Stripe actually has — one Stripe API call per page visit is an acceptable
// cost for a tab a member checks occasionally, not on every page load.
// Same auth-gated, no-client-payload pattern as getOrCreateMemberReferralCode
// above: request.auth.uid IS the member, never a client-supplied id.
// A Stripe error is allowed to propagate (not caught here) — the caller
// must see a load failure, never silently render $0.00 for a read that
// actually failed.
exports.getMemberCreditBalance = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }
  // memberId: admin-only, for the read-only portal preview (same pattern as
  // getGiftPackages).
  let uid = request.auth.uid;
  if (request.data?.memberId) {
    await assertIsAdmin(request.auth);
    uid = String(request.data.memberId);
  }
  const billingSnap = await billingRef(uid).get();
  const billingData = billingSnap.exists ? billingSnap.data() : {};

  const pendingCreditCents = Math.round((billingData.pendingReferralCredit || 0) * 100);

  let stripeCreditCents = 0;
  if (billingData.stripeCustomerId) {
    const stripe = stripeClient(STRIPE_SECRET_KEY.value());
    const customer = await stripe.customers.retrieve(billingData.stripeCustomerId);
    // A deleted customer resolves with { deleted: true } and no balance
    // field — treat as no Stripe-side credit rather than a crash.
    const balance = customer.deleted ? 0 : (customer.balance || 0);
    stripeCreditCents = Math.max(0, -balance);
  }

  return { creditCents: pendingCreditCents + stripeCreditCents };
});

// Signup-form code validation (membership-request.html / service-request.html).
// referralCodes has no public read rule (see firestore.rules), so the client
// can't check a code directly — this callable is the narrow, PII-free
// substitute: it looks the code up with the Admin SDK and returns only a
// boolean, never the referrer's identity. No assertIsAdmin(): the person
// entering a friend's code at signup isn't authenticated at all yet.
//
// reason distinguishes WHY a code is invalid, for the blur-time UI on both
// forms — 'not_found' (no such doc, or inactive — a would-be visitor can't
// tell "never existed" from "an admin deactivated it," and shouldn't need
// to), 'expired', or null when valid. Empty input gets reason: null too —
// not 'not_found' — an empty field isn't a code that wasn't found, it's no
// code at all; a future caller reading reason shouldn't be told otherwise.
// Deliberately does NOT check single-use-code reuse (redeemedByMemberId) —
// that check needs a memberId to exclude "redeemed by you," which doesn't
// exist yet for this unauthenticated caller. See resolveNewMemberReferralDiscount
// for the real reuse check, at charge time, where a memberId is in hand.
exports.validateReferralCode = onCall({}, async (request) => {
  // Every code is upper-case (generated PCLC- codes and admin-named event
  // codes alike), so a lower-case entry of a printed code still matches.
  const code = typeof request.data?.code === 'string' ? request.data.code.trim().toUpperCase() : '';
  if (!code) return { valid: false, reason: null };
  const snap = await db.collection('referralCodes').doc(code).get();
  if (!snap.exists) {
    // Not a referral code: it may be a gift code typed into the same box. This
    // endpoint is public, so wrong gift-style codes are limited per IP to stop
    // anyone guessing their way to someone else's gift. Only misses count, so
    // a real code checked over and over never locks its owner out.
    if (!GIFT_PACKAGE_CODE_PATTERN.test(code)) return { valid: false, reason: 'not_found' };
    const ip = request.rawRequest?.ip || null;
    if (await giftLookupBlocked(ip)) return { valid: false, reason: 'too_many_tries' };
    const gift = await findGiftPackageByCode(code);
    if (!gift || gift.status !== 'paid') {
      await countGiftLookupMiss(ip);
      return { valid: false, reason: 'not_found' };
    }
    if (gift.redeemedByMemberId) return { valid: false, reason: 'gift_redeemed' };
    // What's left on the gift, so the request form's summary can take it off
    // the estimate. Only service keys and visit counts, nothing about the buyer.
    const giftItems = (gift.items || []).map((item) => ({
      serviceKey: item.serviceKey,
      visitsRemaining: Number.isInteger(item.visitsRemaining) ? item.visitsRemaining : item.quantity,
      partialCents: item.partialCents || 0,
    })).filter((item) => item.visitsRemaining > 0 || item.partialCents > 0);
    return { valid: true, reason: null, codeType: 'gift', packageLabel: gift.packageLabel, giftItems };
  }
  const codeData = snap.data();
  if (codeData.status !== 'active') return { valid: false, reason: 'inactive' };
  // Same isReferralCodeExpired check resolveNewMemberReferralDiscount uses
  // at charge time — a code must never validate here and then fail later.
  if (isReferralCodeExpired(codeData)) return { valid: false, reason: 'expired' };
  // friends_family is the one code type checked for reuse HERE, at
  // signup-validation time, rather than only at charge time — see
  // claimFriendsFamilyRedemption for why this check is advisory, not
  // authoritative (a read here can't reserve a slot; the real enforcement
  // is the transaction at account-creation time). This is still worth
  // doing: it stops the common case (someone entering an already-exhausted
  // code) from ever reaching a submission at all, matching "reject" rather
  // than the flag-after-the-fact behavior every other single-use code gets.
  // Two completely different discount mechanisms share this one callable,
  // so the response shape branches by code type rather than returning one
  // generic "amount" the client could apply either way:
  //  - flat-credit codes (member/partner/email_capture) return amountCents —
  //    a one-time dollar credit, capped at 50% of a single charge at charge
  //    time (resolveNewMemberReferralDiscount/chargeCustomerCard).
  //  - friends_family returns discountPercent — an ongoing per-booking
  //    percentage, applied only to travel-eligible services
  //    (applyTravelDiscount/isTravelDiscountService, pricing.js), never
  //    capped, never gated on first payment.
  // The client must never treat these two fields interchangeably (a percent
  // used as a cent amount, or vice versa, would silently mis-preview by
  // orders of magnitude) — each code type returns exactly one of them.
  if (codeData.source === 'friends_family') {
    const max = Number.isInteger(codeData.maxRedemptions) ? codeData.maxRedemptions : 0;
    const count = Number.isInteger(codeData.redemptionCount) ? codeData.redemptionCount : 0;
    if (count >= max) return { valid: false, reason: 'redemption_limit_reached' };
    // friends_family never carries amountCents and never receives the
    // one-time discount at charge time — resolveNewMemberReferralDiscount
    // excludes it before this fallback would ever apply (see there). Still
    // withholding amountCents here for exactly that reason. discountPercent
    // is read off the code doc, never hardcoded — codeData.discountPercent
    // is the same field claimFriendsFamilyRedemption copies onto the
    // member's billing doc as travelDiscountPercent at claim time, so this
    // preview can never disagree with what actually gets granted. Omitted
    // entirely (both fields) when missing or not a positive number, so an
    // unexpected code doc shape degrades the client to today's
    // status-line-only behavior rather than previewing a bogus 0%.
    if (Number.isInteger(codeData.discountPercent) && codeData.discountPercent > 0) {
      return { valid: true, reason: null, discountPercent: codeData.discountPercent, codeType: 'friends_family' };
    }
    return { valid: true, reason: null };
  }
  // Same codeData.amountCents ?? 5000 fallback resolveNewMemberReferralDiscount
  // uses at charge time (functions/index.js, that function's return statement)
  // — existing $50 partner/member-referral codes never wrote this field, so
  // this is a preview of the exact amount the charge-time cap will apply
  // against, not a separate number that could drift from it.
  return { valid: true, reason: null, amountCents: codeData.amountCents ?? 5000 };
});

// ═══════════════════════════════════════════════════════════════════════════
// GIFT PACKAGES: prepaid visits sold as a gift on gifts.html.
//
// giftPackages/{id} is written only through the Admin SDK (no client access,
// see firestore.rules) because each paid doc holds a redeemable code.
//   status: pending -> paid, or failed if Stripe couldn't start the payment.
//   deliveryStatus: scheduled -> sent, or failed -> failed_final after
//   GIFT_PACKAGE_MAX_DELIVERY_ATTEMPTS.
//
// Paid packages are fulfilled from two places, whichever lands first:
// confirmGiftPackage (the buyer's browser) and the payment_intent.succeeded
// webhook (the buyer closed the tab). The transaction in fulfillGiftPackage
// lets exactly one of them issue the code and send the emails.
// ═══════════════════════════════════════════════════════════════════════════
const GIFT_PACKAGE_MAX_DELIVERY_ATTEMPTS = 5;
const GIFT_PACKAGE_MAX_ORDERS_PER_HOUR = 10;
const GIFT_PACKAGE_MAX_DELIVERY_DAYS_AHEAD = 365;
const GIFT_PACKAGE_MESSAGE_MAX_LENGTH = 300;
// Gift codes use the same PCLC-XXXXXX format and look-alike-free alphabet as
// referral codes (randomReferralCode). Before issuing one, check it isn't
// already taken by another gift or a referral code, so a code always means one
// thing. Early gift codes were GIFT-XXXXX-XXXXX, and redemption still accepts them.
async function generateUniqueGiftPackageCode() {
  for (let attempt = 0; attempt < REFERRAL_CODE_MAX_ATTEMPTS; attempt++) {
    const code = randomReferralCode();
    const [giftSnap, referralSnap] = await Promise.all([
      db.collection('giftPackages').where('code', '==', code).limit(1).get(),
      db.collection('referralCodes').doc(code).get(),
    ]);
    if (giftSnap.empty && !referralSnap.exists) return code;
  }
  throw new Error('generateUniqueGiftPackageCode: no free code after several attempts.');
}

const GIFT_PACKAGE_CODE_PATTERN = new RegExp(`^(PCLC-[${REFERRAL_CODE_ALPHABET}]{${REFERRAL_CODE_LENGTH}}|GIFT-[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5})$`);

function easternTodayString() {
  const { year, monthIndex, day } = easternTodayParts();
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function giftPackageText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function isValidGiftPackageEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Blank means "send it now". Otherwise a real calendar date from today through
// a year out, Eastern time, since that's when the daily send runs.
function resolveGiftPackageDeliverOn(value) {
  const today = easternTodayString();
  if (value === undefined || value === null || value === '') return today;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpsError('invalid-argument', 'Please choose a valid delivery date.');
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new HttpsError('invalid-argument', 'Please choose a valid delivery date.');
  }
  const latest = new Date(`${today}T00:00:00Z`);
  latest.setUTCDate(latest.getUTCDate() + GIFT_PACKAGE_MAX_DELIVERY_DAYS_AHEAD);
  if (value < today || parsed > latest) {
    throw new HttpsError('invalid-argument', 'Please choose a delivery date between today and one year from now.');
  }
  return value;
}

// Limits how often one caller can start a payment or try a code. Only a hash of
// the caller's IP address or member id is stored.
// Wrong gift-style codes from one IP in the code box (validateReferralCode):
// GIFT_LOOKUP_MAX_MISSES an hour, then every gift-style code is refused,
// real or not, until the hour is up.
const GIFT_LOOKUP_MAX_MISSES = 10;
function giftLookupThrottleRef(ip) {
  return db.collection('giftPackageThrottle').doc(crypto.createHash('sha256').update(`giftmiss:${ip}`).digest('hex'));
}
async function giftLookupBlocked(ip) {
  if (!ip) return false;
  const snap = await giftLookupThrottleRef(ip).get();
  if (!snap.exists) return false;
  const { windowStartMs = 0, count = 0 } = snap.data();
  return Date.now() - windowStartMs < 60 * 60 * 1000 && count >= GIFT_LOOKUP_MAX_MISSES;
}
async function countGiftLookupMiss(ip) {
  if (!ip) return;
  const ref = giftLookupThrottleRef(ip);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const windowStartMs = snap.exists ? snap.data().windowStartMs : 0;
    const count = snap.exists ? snap.data().count : 0;
    tx.set(ref, now - windowStartMs >= 60 * 60 * 1000 ? { windowStartMs: now, count: 1 } : { windowStartMs, count: count + 1 });
  });
}

async function assertGiftPackageRateLimit(caller) {
  if (!caller) return;
  const key = crypto.createHash('sha256').update(caller).digest('hex');
  const ref = db.collection('giftPackageThrottle').doc(key);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const windowStartMs = snap.exists ? snap.data().windowStartMs : 0;
    const count = snap.exists ? snap.data().count : 0;
    if (now - windowStartMs >= 60 * 60 * 1000) {
      tx.set(ref, { windowStartMs: now, count: 1 });
      return;
    }
    if (count >= GIFT_PACKAGE_MAX_ORDERS_PER_HOUR) {
      throw new HttpsError('resource-exhausted', 'Too many attempts. Please try again in an hour, or email hello@portcityleashclub.com.');
    }
    tx.set(ref, { windowStartMs, count: count + 1 });
  });
}

// Never throws: the buyer has already paid by the time this runs, so a failed
// send is recorded and retried by sendScheduledGiftPackages, or flagged to
// Alison once the retries run out.
async function deliverGiftPackage(giftPackageId, giftPackage) {
  const ref = db.collection('giftPackages').doc(giftPackageId);
  const result = await sendEmail({
    to: giftPackage.recipientEmail,
    template: 'gift-package-delivered',
    data: {
      recipientName: giftPackage.recipientName,
      petName: giftPackage.petName || null,
      buyerName: giftPackage.buyerName,
      message: giftPackage.message,
      packageLabel: giftPackage.packageLabel,
      code: giftPackage.code,
    },
    idempotencyKey: `gift-package-delivered:${giftPackageId}`,
  });
  if (result.ok) {
    await ref.set({ deliveryStatus: 'sent', deliveredAt: FieldValue.serverTimestamp() }, { merge: true });
    return true;
  }
  const attempts = (giftPackage.deliveryAttempts || 0) + 1;
  const gaveUp = attempts >= GIFT_PACKAGE_MAX_DELIVERY_ATTEMPTS;
  await ref.set({
    deliveryStatus: gaveUp ? 'failed_final' : 'failed',
    deliveryAttempts: attempts,
    deliveryError: String(result.error || 'Unknown error').slice(0, 500),
  }, { merge: true });
  if (gaveUp) {
    await sendEmail({
      to: ADMIN_EMAIL,
      template: 'gift-package-admin',
      data: { kind: 'delivery_failed', ...giftPackage, deliveryError: result.error },
      idempotencyKey: `gift-package-delivery-failed:${giftPackageId}`,
    });
  }
  return false;
}

// Checks the PaymentIntent itself rather than trusting the caller, then issues
// the code once. Returns true when this package is paid, including when an
// earlier call already got there.
async function fulfillGiftPackage(giftPackageId, paymentIntent) {
  const ref = db.collection('giftPackages').doc(giftPackageId);
  const code = await generateUniqueGiftPackageCode();
  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { paid: false };
    const giftPackage = snap.data();
    if (giftPackage.status === 'paid') return { paid: true, firstFulfillment: false };
    if (paymentIntent.status !== 'succeeded'
      || paymentIntent.metadata?.giftPackageId !== giftPackageId
      || paymentIntent.amount !== giftPackage.amountCents) {
      return { paid: false };
    }
    const fields = {
      status: 'paid',
      paymentIntentId: paymentIntent.id,
      paidAt: FieldValue.serverTimestamp(),
      code,
      items: giftPackage.items.map((item) => ({ ...item, visitsRemaining: item.quantity })),
      deliveryStatus: 'scheduled',
      deliveryAttempts: 0,
    };
    tx.set(ref, fields, { merge: true });
    return { paid: true, firstFulfillment: true, giftPackage: { ...giftPackage, ...fields } };
  });
  if (!outcome.firstFulfillment) return outcome.paid;

  const { giftPackage } = outcome;
  await sendEmail({
    to: giftPackage.buyerEmail,
    template: 'gift-package-purchased',
    data: {
      buyerName: giftPackage.buyerName,
      recipientName: giftPackage.recipientName,
      packageLabel: giftPackage.packageLabel,
      amountCents: giftPackage.amountCents,
      deliverOn: giftPackage.deliverOn,
      deliversToday: giftPackage.deliverOn <= easternTodayString(),
    },
    idempotencyKey: `gift-package-purchased:${giftPackageId}`,
  });
  await sendEmail({
    to: ADMIN_EMAIL,
    template: 'gift-package-admin',
    data: { kind: 'sold', ...giftPackage },
    idempotencyKey: `gift-package-sold:${giftPackageId}`,
  });
  if (giftPackage.deliverOn <= easternTodayString()) {
    await deliverGiftPackage(giftPackageId, giftPackage);
  }
  return true;
}

// Deliberately unauthenticated: buyers don't need an account. The amount always
// comes from pricing.js, never from the client.
exports.createGiftPackagePaymentIntent = onCall({ secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const payload = request.data || {};
  assertHoneypotEmpty(payload);

  const buyerName = giftPackageText(payload.buyerName, 100);
  const buyerEmail = giftPackageText(payload.buyerEmail, 320);
  const recipientName = giftPackageText(payload.recipientName, 100);
  const recipientEmail = giftPackageText(payload.recipientEmail, 320);
  const message = giftPackageText(payload.message, GIFT_PACKAGE_MESSAGE_MAX_LENGTH);
  const petName = giftPackageText(payload.petName, 60);
  if (!buyerName) throw new HttpsError('invalid-argument', 'Please enter your name.');
  if (!isValidGiftPackageEmail(buyerEmail)) throw new HttpsError('invalid-argument', 'Please enter a valid email address for yourself.');
  if (!recipientName) throw new HttpsError('invalid-argument', "Please enter the recipient's name.");
  if (!isValidGiftPackageEmail(recipientEmail)) throw new HttpsError('invalid-argument', "Please enter a valid email address for the recipient.");
  if (payload.serviceAreaConfirmed !== true) {
    throw new HttpsError('invalid-argument', 'Please confirm the recipient lives in our service area.');
  }

  const { calculateGiftPackageOrder, giftPackagePromotionOn } = await import('./pricing.js');
  const promotion = giftPackagePromotionOn(easternTodayString());
  let priced;
  try {
    priced = calculateGiftPackageOrder(payload.items, { promotion });
  } catch (e) {
    throw new HttpsError('invalid-argument', e.message);
  }
  // The page sends the total it showed. If a sale started or ended in between,
  // stop rather than charge a different amount than the buyer saw.
  const amountCents = Math.round(priced.total * 100);
  if (Number.isInteger(payload.expectedTotalCents) && payload.expectedTotalCents !== amountCents) {
    throw new HttpsError('failed-precondition', 'Our prices just changed. Please check your total and try again.');
  }
  const deliverOn = resolveGiftPackageDeliverOn(payload.deliverOn);

  await assertGiftPackageRateLimit(request.rawRequest?.ip);

  const ref = db.collection('giftPackages').doc();
  await ref.set({
    status: 'pending',
    buyerName, buyerEmail, recipientName, recipientEmail,
    petName: petName || null,
    message: message || null,
    items: priced.items.map((item) => ({
      serviceKey: item.serviceKey,
      quantity: item.quantity,
      unitPriceCents: Math.round(item.unitPrice * 100),
    })),
    amountCents,
    listAmountCents: Math.round(priced.listTotal * 100),
    discountPercent: priced.discountPercent,
    ...(promotion ? { promotionName: promotion.name } : {}),
    packageLabel: priced.label,
    deliverOn,
    serviceAreaConfirmed: true,
    paymentIntentId: null,
    createdAt: FieldValue.serverTimestamp(),
  });

  try {
    const stripe = stripeClient(STRIPE_SECRET_KEY.value());
    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency: 'usd',
      receipt_email: buyerEmail,
      description: `Port City Leash Club gift package: ${priced.label}${promotion ? ` (${promotion.name} ${promotion.percent}% off)` : ''}`,
      metadata: { giftPackageId: ref.id, packageLabel: priced.label },
    });
    await ref.set({ paymentIntentId: paymentIntent.id }, { merge: true });
    return { clientSecret: paymentIntent.client_secret, giftPackageId: ref.id };
  } catch (e) {
    await ref.set({ status: 'failed', failureReason: String(e.message || '').slice(0, 200) }, { merge: true }).catch(() => {});
    console.error('createGiftPackagePaymentIntent: Stripe error:', e.message);
    throw new HttpsError('internal', "Couldn't start checkout. Please try again.");
  }
});

// Called by the page once the card payment resolves. Returns only a yes or no,
// never the code, since this endpoint is public.
exports.confirmGiftPackage = onCall({ secrets: [STRIPE_SECRET_KEY, RESEND_API_KEY] }, async (request) => {
  const giftPackageId = typeof request.data?.giftPackageId === 'string' ? request.data.giftPackageId : '';
  if (!giftPackageId || giftPackageId.includes('/')) throw new HttpsError('invalid-argument', 'Missing gift package.');
  const snap = await db.collection('giftPackages').doc(giftPackageId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Gift package not found.');
  const giftPackage = snap.data();
  if (giftPackage.status === 'paid') return { ok: true };
  if (!giftPackage.paymentIntentId) throw new HttpsError('failed-precondition', 'This gift package has no payment attached yet.');

  const stripe = stripeClient(STRIPE_SECRET_KEY.value());
  const paymentIntent = await stripe.paymentIntents.retrieve(giftPackage.paymentIntentId);
  return { ok: await fulfillGiftPackage(giftPackageId, paymentIntent) };
});

// 8am ET: sends gifts scheduled for today and retries any failed send.
exports.sendScheduledGiftPackages = onSchedule({
  schedule: '0 8 * * *',
  timeZone: 'America/New_York',
  secrets: [RESEND_API_KEY],
}, async () => {
  const today = easternTodayString();
  const snap = await db.collection('giftPackages').where('deliveryStatus', 'in', ['scheduled', 'failed']).get();
  let sent = 0, failed = 0;
  for (const doc of snap.docs) {
    const giftPackage = doc.data();
    if (giftPackage.status !== 'paid' || giftPackage.deliverOn > today) continue;
    if (await deliverGiftPackage(doc.id, giftPackage)) sent++; else failed++;
  }
  console.log(`sendScheduledGiftPackages: ${sent} sent, ${failed} failed`);
});

// ── Redeeming and spending package visits ─────────────────────────────────

// The visits a pet sitting reservation would draw on. A stay counts its nights.
// Drop-ins count the reservation's own visits, leaving out add-ons, because a
// drop-in package only pays for a drop-in booking.
function giftBookingFromOvernight(overnight) {
  const serviceKey = overnight.serviceType === 'checkin' ? 'drop-in-visit'
    : overnight.serviceType === 'overnight' ? 'overnight-stay' : overnight.serviceType;
  let visits = 0;
  if (serviceKey === 'drop-in-visit') {
    visits = (Array.isArray(overnight.visits) ? overnight.visits : []).filter((v) => !v.addOn).length;
  } else if (serviceKey === 'overnight-stay') {
    const start = overnight.startDate?.toDate?.();
    const end = overnight.endDate?.toDate?.();
    visits = start && end ? Math.round((end - start) / 86400000) : 0;
  }
  return {
    serviceKey, visits, travelDiscountApplied: overnight.travelDiscountApplied === true,
    requestedAt: overnight.requestedAt || overnight.confirmedAt || null,
    ratesLocked: overnight.ratesLocked === true,
  };
}

// Best effort, for a confirmation email's preview: no booking found just
// previews without package visits. The charge itself decides for real.
async function giftBookingForSubmission(submissionId) {
  try {
    const snap = await db.collection('overnights').where('submissionId', '==', submissionId).limit(1).get();
    return snap.empty ? null : giftBookingFromOvernight(snap.docs[0].data());
  } catch (e) {
    console.error(`giftBookingForSubmission: couldn't read the reservation for ${submissionId}:`, e.message);
    return null;
  }
}

// How many of a member's package visits this charge would use, oldest package
// first. A pure read. A visit is valued at today's base price, and only that
// comes off: holiday rates, extra pets, medication, and add-ons stay on the card.
// A Friends & Family total is already discounted, so its visits are worth the
// discounted price, or the discount would pay for those extras too.
async function planGiftPackageCredit(memberId, billingData, booking, amountCents) {
  const none = { creditCents: 0, visitsUsed: 0, allocations: [] };
  if (!booking || !(booking.visits > 0) || !(amountCents > 0)) return none;
  const { giftPackageVisitValue, LOCKED_PRICE_DATE_MS } = await import('./pricing.js');
  const value = giftPackageVisitValue(booking.serviceKey, booking.ratesLocked ? LOCKED_PRICE_DATE_MS : booking.requestedAt);
  if (!value) return none;

  const snap = await db.collection('giftPackages').where('redeemedByMemberId', '==', memberId).get();
  const packages = snap.docs
    .map((d) => ({ id: d.id, redeemedAtMs: d.data().redeemedAtMs || 0, status: d.data().status, item: (d.data().items || []).find((i) => i.serviceKey === value.packageKey) }))
    .filter((p) => p.status === 'paid' && (p.item?.visitsRemaining > 0 || p.item?.partialCents > 0))
    .sort((a, b) => a.redeemedAtMs - b.redeemedAtMs);
  if (!packages.length) return none;

  const discountPercent = booking.travelDiscountApplied && billingData.travelDiscountPercent > 0 ? billingData.travelDiscountPercent : 0;
  const visitCents = Math.round(value.dollars * 100 * (100 - discountPercent) / 100);
  if (!(visitCents > 0)) return none;

  // Never spends a visit the charge has no room for, such as when an admin set
  // a lower total by hand.
  let visitsLeft = Math.min(booking.visits, Math.ceil(amountCents / visitCents));
  // Whole visits first, oldest package first. Then leftover value from a
  // switch (partialCents) covers part of a visit still unpaid, one visit per
  // leftover amount.
  const byId = new Map();
  for (const pkg of packages) {
    if (visitsLeft <= 0) break;
    const visits = Math.min(visitsLeft, pkg.item.visitsRemaining || 0);
    if (visits > 0) {
      byId.set(pkg.id, { id: pkg.id, serviceKey: value.packageKey, visits, partialCents: 0 });
      visitsLeft -= visits;
    }
  }
  let partialUsedCents = 0;
  for (const pkg of packages) {
    if (visitsLeft <= 0) break;
    const partial = Math.min(pkg.item.partialCents || 0, visitCents);
    if (partial > 0) {
      const a = byId.get(pkg.id) || { id: pkg.id, serviceKey: value.packageKey, visits: 0, partialCents: 0 };
      a.partialCents = partial;
      byId.set(pkg.id, a);
      partialUsedCents += partial;
      visitsLeft -= 1;
    }
  }
  const allocations = [...byId.values()];
  const visitsUsed = allocations.reduce((sum, a) => sum + a.visits, 0);
  return { creditCents: Math.min(visitsUsed * visitCents + partialUsedCents, amountCents), visitsUsed, allocations };
}

async function commitGiftPackageCredit(allocations, memberId, chargeKey) {
  await db.runTransaction(async (tx) => {
    const refs = allocations.map((a) => db.collection('giftPackages').doc(a.id));
    const snaps = await Promise.all(refs.map((ref) => tx.get(ref)));
    snaps.forEach((snap, i) => {
      const { serviceKey, visits, partialCents = 0 } = allocations[i];
      tx.update(refs[i], {
        items: (snap.data()?.items || []).map((item) => (item.serviceKey === serviceKey
          ? { ...item, visitsRemaining: Math.max(0, item.visitsRemaining - visits), partialCents: Math.max(0, (item.partialCents || 0) - partialCents) }
          : item)),
        redemptions: FieldValue.arrayUnion({ chargeKey, memberId, serviceKey, visits, partialCents, at: Timestamp.now() }),
      });
    });
  });
}

// The gift package a code belongs to, or null. Used where a gift code can
// arrive through the request forms' promo/referral box, so it's never treated
// as a referral code.
async function findGiftPackageByCode(rawCode) {
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (!GIFT_PACKAGE_CODE_PATTERN.test(code)) return null;
  const snap = await db.collection('giftPackages').where('code', '==', code).limit(1).get();
  return snap.empty ? null : snap.docs[0].data();
}

// Attaches a paid package to a member's account. Saying the same thing for a
// wrong code and someone else's code means this can't be used to probe codes.
async function redeemGiftPackageForMember(rawCode, memberId) {
  const notFound = () => new HttpsError('not-found', "We couldn't find that code. Please check it and try again, or email hello@portcityleashclub.com.");
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (!GIFT_PACKAGE_CODE_PATTERN.test(code)) throw notFound();

  const snap = await db.collection('giftPackages').where('code', '==', code).limit(1).get();
  if (snap.empty) throw notFound();
  const ref = snap.docs[0].ref;
  return db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    const giftPackage = fresh.data();
    if (giftPackage.status !== 'paid') throw notFound();
    if (giftPackage.redeemedByMemberId && giftPackage.redeemedByMemberId !== memberId) throw notFound();
    if (!giftPackage.redeemedByMemberId) {
      tx.update(ref, { redeemedByMemberId: memberId, redeemedAt: FieldValue.serverTimestamp(), redeemedAtMs: Date.now() });
    }
    return { packageLabel: giftPackage.packageLabel };
  });
}

// ── Admin actions, from the Gift Packages view in admin/dashboard.html ────

function giftPackageRefFromRequest(request) {
  const id = typeof request.data?.giftPackageId === 'string' ? request.data.giftPackageId : '';
  if (!id || id.includes('/')) throw new HttpsError('invalid-argument', 'giftPackageId is required.');
  return db.collection('giftPackages').doc(id);
}

// Sends the gift email now, optionally to a corrected address. With sendNow
// false it only saves the address, for a gift still waiting on its date. A new
// idempotency key each time, since the usual key would block a repeat send.
exports.adminResendGiftPackage = onCall({ secrets: [RESEND_API_KEY] }, async (request) => {
  await assertIsAdmin(request.auth);
  const ref = giftPackageRefFromRequest(request);
  const snap = await ref.get();
  const giftPackage = snap.data();
  if (!giftPackage || giftPackage.status !== 'paid') throw new HttpsError('failed-precondition', 'Only a paid gift package can be sent.');

  const newEmail = giftPackageText(request.data?.recipientEmail, 320);
  if (newEmail && !isValidGiftPackageEmail(newEmail)) throw new HttpsError('invalid-argument', 'Please enter a valid email address.');
  const recipientEmail = newEmail || giftPackage.recipientEmail;

  if (request.data?.sendNow === false) {
    if (giftPackage.deliveryStatus !== 'scheduled') throw new HttpsError('failed-precondition', 'This gift is no longer waiting on its delivery date.');
    await ref.update({ recipientEmail });
    return { sent: false };
  }

  const resendCount = (giftPackage.resendCount || 0) + 1;
  const result = await sendEmail({
    to: recipientEmail,
    template: 'gift-package-delivered',
    data: {
      recipientName: giftPackage.recipientName,
      petName: giftPackage.petName || null,
      buyerName: giftPackage.buyerName,
      message: giftPackage.message,
      packageLabel: giftPackage.packageLabel,
      code: giftPackage.code,
    },
    idempotencyKey: `gift-package-delivered:${ref.id}:resend:${resendCount}`,
  });
  if (!result.ok) throw new HttpsError('internal', `The email didn't send: ${result.error}`);
  await ref.update({ recipientEmail, resendCount, deliveryStatus: 'sent', deliveredAt: FieldValue.serverTimestamp(), deliveryError: null });
  return { sent: true };
});

// Puts visits back, typically after refunding a booking they paid for. Can't
// raise a package above the number of visits the buyer paid for.
exports.adminAddGiftPackageVisits = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const ref = giftPackageRefFromRequest(request);
  const visits = Number(request.data?.visits);
  const serviceKey = request.data?.serviceKey;
  if (!Number.isInteger(visits) || visits < 1) throw new HttpsError('invalid-argument', 'Enter a whole number of visits.');
  return db.runTransaction(async (tx) => {
    const giftPackage = (await tx.get(ref)).data();
    if (!giftPackage || giftPackage.status !== 'paid') throw new HttpsError('failed-precondition', 'Only a paid gift package can have visits added back.');
    const item = (giftPackage.items || []).find((i) => i.serviceKey === serviceKey);
    if (!item) throw new HttpsError('invalid-argument', "This package doesn't include that service.");
    const visitsRemaining = item.visitsRemaining + visits;
    if (visitsRemaining > item.quantity) {
      throw new HttpsError('failed-precondition', `This package was for ${item.quantity} of these and has ${item.visitsRemaining} left, so you can add back at most ${item.quantity - item.visitsRemaining}.`);
    }
    tx.update(ref, {
      items: giftPackage.items.map((i) => (i.serviceKey === serviceKey ? { ...i, visitsRemaining } : i)),
      adjustments: FieldValue.arrayUnion({ serviceKey, visits, at: Timestamp.now() }),
    });
    return { visitsRemaining };
  });
});

// Switches unused visits to a different service when a recipient asks (the
// gift email offers this). See switchGiftPackageItems in pricing.js.
exports.adminSwitchGiftPackageVisits = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const ref = giftPackageRefFromRequest(request);
  const { switchGiftPackageItems } = await import('./pricing.js');
  return db.runTransaction(async (tx) => {
    const giftPackage = (await tx.get(ref)).data();
    if (!giftPackage || giftPackage.status !== 'paid') throw new HttpsError('failed-precondition', 'Only a paid gift package can be switched.');
    let result;
    try {
      result = switchGiftPackageItems(giftPackage.items || [], request.data?.fromServiceKey, request.data?.toServiceKey, Number(request.data?.visits));
    } catch (e) {
      throw new HttpsError('invalid-argument', e.message);
    }
    tx.update(ref, {
      items: result.items,
      switches: FieldValue.arrayUnion({ ...result.record, at: Timestamp.now() }),
    });
    return result.record;
  });
});

// Stops a package working, and stops its email if it hasn't gone out. This does
// not refund the buyer. That's done in Stripe, so the money side stays a
// separate, deliberate step.
exports.adminVoidGiftPackage = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const ref = giftPackageRefFromRequest(request);
  await db.runTransaction(async (tx) => {
    const giftPackage = (await tx.get(ref)).data();
    if (!giftPackage || giftPackage.status !== 'paid') throw new HttpsError('failed-precondition', 'Only a paid gift package can be voided.');
    tx.update(ref, {
      status: 'voided',
      items: giftPackage.items.map((item) => ({ ...item, visitsRemaining: 0, partialCents: 0 })),
      visitsAtVoid: giftPackage.items.reduce((sum, item) => sum + item.visitsRemaining, 0),
      voidedAt: FieldValue.serverTimestamp(),
      deliveryStatus: giftPackage.deliveryStatus === 'sent' ? 'sent' : 'canceled',
    });
  });
  return { success: true };
});

// Member-facing: the code owner is whoever's signed in.
exports.redeemGiftPackage = onCall({}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  await assertGiftPackageRateLimit(`redeem:${request.auth.uid}`);
  return redeemGiftPackageForMember(request.data?.code, request.auth.uid);
});

exports.adminRedeemGiftPackage = onCall({}, async (request) => {
  await assertIsAdmin(request.auth);
  const memberId = typeof request.data?.memberId === 'string' ? request.data.memberId : '';
  if (!memberId || memberId.includes('/')) throw new HttpsError('invalid-argument', 'memberId is required.');
  const memberSnap = await db.collection('members').doc(memberId).get();
  if (!memberSnap.exists) throw new HttpsError('not-found', 'Member not found.');
  return redeemGiftPackageForMember(request.data?.code, memberId);
});

// A member's packages, without the buyer's email or the code. A member sees
// their own, and an admin can pass a memberId to see anyone's.
exports.getGiftPackages = onCall({}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'You must be signed in.');
  let memberId = request.auth.uid;
  if (request.data?.memberId) {
    await assertIsAdmin(request.auth);
    memberId = String(request.data.memberId);
  }
  const snap = await db.collection('giftPackages').where('redeemedByMemberId', '==', memberId).get();
  const { giftPackageNoun, giftPackageItemSummary } = await import('./pricing.js');
  return {
    packages: snap.docs
      .map((d) => d.data())
      .filter((p) => p.status === 'paid')
      .sort((a, b) => (a.redeemedAtMs || 0) - (b.redeemedAtMs || 0))
      .flatMap((p) => p.items.map((item) => ({
        buyerName: p.buyerName,
        visitsRemaining: item.visitsRemaining,
        visitsTotal: item.quantity,
        noun: giftPackageNoun(item.serviceKey, item.visitsRemaining),
        partialCents: item.partialCents || 0,
        summary: giftPackageItemSummary(item),
      }))),
  };
});
