// functions/lib/admin-push.js
//
// What admin phone notifications say and when they're due. Pure logic, no
// Firestore and no sending, so it can be checked on its own. The sending side
// is "Admin phone notifications" in functions/index.js.
//
// Notifications show on a locked phone, so they carry first names, the service,
// and the time only. Never an address, last name, phone number, pet name, or
// dollar amount.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// Push services accept messages only at their own hosts. Anything else in a
// saved subscription would have our server posting to an address of the
// caller's choosing.
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

// The clean { endpoint, keys } to store, or null if it isn't a real one.
function cleanSubscription(sub) {
  const endpoint = sub?.endpoint, p256dh = sub?.keys?.p256dh, auth = sub?.keys?.auth;
  if (typeof endpoint !== 'string' || endpoint.length > 2000) return null;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return null;
  if (typeof p256dh !== 'string' || !/^[\w-]{80,100}={0,2}$/.test(p256dh)) return null;
  if (typeof auth !== 'string' || !/^[\w-]{20,30}={0,2}$/.test(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

const first = (name, fallback) => String(name || '').trim().split(/\s+/)[0].slice(0, 40) || fallback;
const firstName = (sub) => first(sub.ownerName || sub.name || sub.memberName, 'New client');

// "5:00pm" -> "5:00 PM"
const timeLabel = (slot) => String(slot).trim().replace(/\s*(am|pm)$/i, (_, p) => ` ${p.toUpperCase()}`);

// "2027-01-03" -> "Sun, Jan 3"
const dateLabel = (dateStr) => new Date(`${dateStr}T12:00:00Z`)
  .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

const CLOSED = ['declined', 'cancelled', 'canceled'];

// The meet & greet time this submission is holding, or '' if it has none.
function activeMeetGreet(sub) {
  if (!sub || CLOSED.includes(sub.status) || sub.meetGreetCompletedAt) return '';
  return sub.meetGreetDateTime || '';
}

// Which reminder is due for a meet & greet starting in leadMs: 'hour', 'day',
// or null. The job runs every 30 minutes and slots are on the hour or half
// hour, so each normally lands right on time. The windows are wider than that
// so a missed run is made up by the next one.
function dueReminder(leadMs) {
  if (leadMs <= 0) return null;
  if (leadMs <= HOUR + MINUTE) return 'hour';
  if (leadMs <= 24 * HOUR + MINUTE && leadMs > 22 * HOUR) return 'day';
  return null;
}

function reminderMessage(kind, sub, meetGreet, leadMs) {
  const time = timeLabel(meetGreet.slot);
  if (kind === 'day') return { title: 'Meet & greet tomorrow', body: `${firstName(sub)} at ${time}` };
  const minutes = Math.round(leadMs / MINUTE);
  return {
    title: minutes >= 55 ? 'Meet & greet in 1 hour' : `Meet & greet in ${Math.max(minutes, 1)} min`,
    body: `${firstName(sub)} at ${time}`,
  };
}

// The notification for a submission change, or null if it doesn't change a
// meet & greet. parse is index.js's parseMeetGreetDateTime.
function changeMessage(before, after, parse) {
  if (!after) return null; // record deleted
  const was = activeMeetGreet(before), now = activeMeetGreet(after);
  if (was === now) return null;
  // Linking an early booking to its real request (mgLinkSave) hands the same
  // time from one record to the other. Nothing actually changed.
  if (now && !was && after.meetGreetLinkedFrom && after.meetGreetLinkedFrom !== before?.meetGreetLinkedFrom) return null;
  if (was && !now && (after.linkedToSubmissionId || after.meetGreetCompletedAt)) return null;

  const mg = parse(now || was);
  if (!mg) return null;
  const when = `${dateLabel(mg.dateStr)} at ${timeLabel(mg.slot)}`;
  const kind = !now ? 'canceled' : was ? 'moved' : 'booked';
  const title = { canceled: 'Meet & greet canceled', moved: 'Meet & greet moved', booked: 'New meet & greet' }[kind];
  return { kind, meetGreet: mg, title, body: `${firstName(after)}: ${kind === 'moved' ? 'now ' : ''}${when}` };
}

// ── New requests ────────────────────────────────────────────────────────
// Requests from clients, plus walker incident reports (below). Contact
// messages, applications, walker requests, waitlist entries, and pet detail
// updates are left out on purpose (Alison's choice, 2026-12-29).
const REQUEST_TITLES = {
  membership_request: 'New membership request',
  service_request: 'New pet sitting request',
  overnight_request: 'New pet sitting request',
  walk_extension: 'New walk extension request',
  reschedule: 'New reschedule request',
  tier_change: 'New membership change request',
  pause_membership: 'Vacation hold added',
  vacation_hold_refund: 'Vacation hold refund to review',
};

// The notification for a brand-new submission, or null. booking is the
// changeMessage() for the same submission, when it came with a meet & greet:
// the two are combined into one.
function requestMessage(sub, name, booking) {
  if (!sub || sub.adminCreated || CLOSED.includes(sub.status)) return null;
  // Who and which client's service only. What happened stays off the lock screen.
  if (sub.type === 'walker_incident') {
    return {
      title: 'Walker incident report',
      body: `${first(sub.walkerName, 'A walker')}, on ${first(name, 'a client')}'s ${{ visit: 'visit', overnight: 'overnight stay' }[sub.serviceKind] || 'walk'}. Open Requests to read it.`,
    };
  }
  let title = REQUEST_TITLES[sub.type];
  if (!title) return null;
  if (sub.type === 'service_request' && /walk/.test(sub.service || '')) title = 'New walk request';
  const who = first(name, 'A client');
  return {
    title,
    body: booking
      ? `${who}: meet & greet ${dateLabel(booking.meetGreet.dateStr)} at ${timeLabel(booking.meetGreet.slot)}`
      : `From ${first(name, 'a client')}. Open admin to review.`,
  };
}

// ── Payment problems ────────────────────────────────────────────────────
// A charge that fails while a request is being finalized is recorded on the
// submission AND as finalize_charge_failed on the member's billing. The
// submission's is the one that alerts, so billingMessage skips that reason.
function chargeFailure(sub) {
  if (!sub || CLOSED.includes(sub.status)) return null;
  if (sub.paymentStatus === 'failed' || sub.finalizeErrorKind === 'charge_failed') return 'charge';
  return sub.finalizeErrorKind === 'exception' ? 'exception' : null;
}

function submissionPaymentMessage(before, after, name) {
  const now = chargeFailure(after);
  if (!now || chargeFailure(before)) return null;
  const who = first(name, 'A client');
  return now === 'charge'
    ? { title: 'Card charge failed', body: `${who}'s booking. Open Requests to review.` }
    : { title: "Booking didn't finish", body: `${who}'s request needs a look in Requests.` };
}

const BILLING_TITLES = {
  reservation_charge_failed: 'Card charge failed',
  renewal_payment_failed: 'Monthly payment failed',
  subscription_creation_failed: "Monthly billing didn't start",
  no_card_on_file: 'No card on file',
};

// For a member's billing doc: newly flagged, or flagged for a new reason.
function billingMessage(before, after, name) {
  if (!after?.needsReview || after.needsReviewReason === 'finalize_charge_failed') return null;
  if (before?.needsReview && before.needsReviewReason === after.needsReviewReason) return null;
  return {
    title: BILLING_TITLES[after.needsReviewReason] || 'Billing needs review',
    body: `${first(name, 'A client')}. Open Members to review.`,
  };
}

// ── Walks and visits ────────────────────────────────────────────────────
// One piece of a day's work, from collectDayWork (functions/index.js):
// { key, kind: 'walk'|'visit'|'night'|'stay', slotLabel, endMin, walkerId, done, clientName }
const workLabel = (w) => (w.kind === 'night' ? 'overnight' : w.kind === 'stay' ? 'drop-ins'
  : [String(w.slotLabel || '').toLowerCase(), w.kind].filter(Boolean).join(' '));

// Visits whose window closed at least 30 minutes ago with nobody marking them
// done. The upper limit only matters after an outage or on the day this is
// first turned on: it keeps hours-old visits from all arriving at once.
const GRACE_MIN = 30;
const GIVE_UP_MIN = 180;
function overdueWork(work, nowMin) {
  return work.filter((w) => !w.done && Number.isFinite(w.endMin)
    && nowMin >= w.endMin + GRACE_MIN && nowMin < w.endMin + GIVE_UP_MIN);
}

function overdueMessage(w, walkerName) {
  return {
    title: `${w.kind === 'walk' ? 'Walk' : 'Visit'} not marked done`,
    body: `${first(w.clientName, 'Client')}: ${workLabel(w)} (${w.walkerId ? first(walkerName, 'walker') : 'no walker assigned'})`,
  };
}

// Tomorrow's work with nobody on it, as a single notification, or null.
function unassignedMessage(work) {
  const open = work.filter((w) => !w.done && !w.walkerId);
  if (!open.length) return null;
  const shown = open.slice(0, 3).map((w) => `${first(w.clientName, 'Client')}: ${workLabel(w)}`);
  return {
    title: 'No walker assigned for tomorrow',
    body: shown.join(', ') + (open.length > 3 ? `, and ${open.length - 3} more` : ''),
  };
}

module.exports = {
  cleanSubscription, activeMeetGreet, dueReminder, reminderMessage, changeMessage,
  requestMessage, submissionPaymentMessage, billingMessage, overdueWork, overdueMessage, unassignedMessage,
};
