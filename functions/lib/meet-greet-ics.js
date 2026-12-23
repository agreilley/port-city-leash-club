// functions/lib/meet-greet-ics.js
//
// Builds the iCalendar (RFC 5545) text for the admin's meet & greet calendar
// feed — see meetGreetCalendar, functions/index.js. Pure string building, no
// Firestore, so it can be checked on its own.
//
// Calendar apps match events between refreshes by UID, so an event keeps the
// same UID (its submission id) for life: a new time moves it, and an event
// that's no longer in the feed disappears.

const DEFAULT_DURATION_MS = 30 * 60 * 1000;

// Reminders on every event: 1 day and 1 hour before (Alison, 2026-12-23).
// Apple Calendar drops these unless "Remove: Alerts" is unchecked in the
// subscribed calendar's Get Info.
const REMINDERS = ['-P1D', '-PT1H'];

// Form text goes straight into the file, so newlines and separators have to be
// escaped or a stray one would break (or inject into) the calendar.
function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
    .trim()
    .replace(/([\\;,])/g, '\\$1')
    .replace(/\n/g, '\\n');
}

// Lines may be at most 75 bytes; longer ones continue on a line starting with
// a space. Splits between characters, never inside a multi-byte one.
function foldLine(line) {
  const out = [];
  let current = '', bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > 75) {
      out.push(current);
      current = ' ';
      bytes = 1;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join('\r\n');
}

function icsUtc(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

// events: [{ id, startsAt: Date, updatedAt: Date, name, petNames: string[],
//            kind, phone, email, address }]
function buildMeetGreetIcs(events) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Port City Leash Club//Meet and Greets//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:PCLC Meet & Greets',
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
  ];
  for (const e of events) {
    const pets = e.petNames.join(', ');
    const details = [
      pets && `Pets: ${pets}`,
      e.kind && `For: ${e.kind}`,
      e.phone && `Phone: ${e.phone}`,
      e.email && `Email: ${e.email}`,
    ].filter(Boolean).join('\n');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${e.id}@portcityleashclub.com`,
      `DTSTAMP:${icsUtc(e.updatedAt)}`,
      `LAST-MODIFIED:${icsUtc(e.updatedAt)}`,
      `DTSTART:${icsUtc(e.startsAt)}`,
      `DTEND:${icsUtc(new Date(e.startsAt.getTime() + DEFAULT_DURATION_MS))}`,
      `SUMMARY:${escapeIcsText(`Meet & greet: ${e.name}${pets ? ` (${pets})` : ''}`)}`,
    );
    if (e.address) lines.push(`LOCATION:${escapeIcsText(e.address)}`);
    if (details) lines.push(`DESCRIPTION:${escapeIcsText(details)}`);
    REMINDERS.forEach((trigger, i) => lines.push(
      'BEGIN:VALARM',
      `UID:${e.id}-reminder-${i + 1}@portcityleashclub.com`,
      'ACTION:DISPLAY',
      `TRIGGER:${trigger}`,
      `DESCRIPTION:${escapeIcsText(`Meet & greet: ${e.name}`)}`,
      'END:VALARM',
    ));
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

module.exports = { buildMeetGreetIcs };
