// functions/lib/admin-push.js
//
// What admin phone notifications say and when they're due. Pure logic, no
// Firestore and no sending, so it can be checked on its own. The sending side
// is "Admin phone notifications" in functions/index.js.
//
// Notifications show on a locked phone, so they carry the client's first name
// and the time only. Never an address, last name, phone number, or pet name.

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

const firstName = (sub) => String(sub.ownerName || sub.name || '').trim().split(/\s+/)[0].slice(0, 40) || 'New client';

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

module.exports = { cleanSubscription, activeMeetGreet, dueReminder, reminderMessage, changeMessage };
