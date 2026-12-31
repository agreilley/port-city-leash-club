// pricing.js
// Single source of truth for one-time service pricing — used by
// service-request.html, portal-request-extras.html, portal-extend-walk.html,
// and admin/dashboard.html's request review-and-charge UI. Before this file
// existed, service-request.html and portal-request-extras.html each kept
// their own independent PRICES object with the same dollar amounts typed
// twice, and portal-extend-walk.html had its own separate flat constant —
// three places a price change could be made in one and silently drift out
// of sync with the others. Now there's exactly one place.
//
// MIRRORED INTO functions/pricing.js — Cloud Functions can only deploy files
// inside functions/, so firebase.json's predeploy hook copies this file (and
// walker-pricing.js, which imports it) there on every `firebase deploy
// --only functions`. This file is the source of truth; functions/pricing.js
// is a generated copy — edit here, never there.

// The base single-walk price and the extended-walk upcharge, each defined
// once. A non-member extended walk is the base plus the upcharge, and a member
// extending a walk pays the same upcharge on top of their per-walk rate — so
// the $12 lives in exactly one place. (Extended-walk used to be a standalone
// literal that had drifted: 29 + 12 = 41, but it was hardcoded 40. Deriving it
// keeps them reconciled.)
const STANDARD_WALK_PRICE = 30;
export const WALK_EXTENSION_PRICE = 12;

// Flat per-walk rate for every recurring member — replaces the old
// Essential/Standard/Daily per-tier rates (functions/index.js's
// MEMBER_PRICE_ID is the Stripe-side counterpart to this number; this is a
// client-side DISPLAY estimate only, same posture as everything else in this
// file — the real charge is computed server-side).
export const MEMBER_WALK_RATE = 27;

// travelDiscountEligible is explicit and required on every entry — see the
// load-time assertion immediately below. This replaced an earlier separate
// TRAVEL_DISCOUNT_SERVICE_KEYS allowlist (2026-08-24): a standalone list is
// silently correct-by-omission (a service left out just doesn't appear, no
// error); a required per-entry field on the one table every service is
// already defined in can't be silently left out — a missing field throws at
// load, not at charge time for one specific Friends & Family member.
//
// Walk entries also carry `minutes` (30 or 45) — the one place a walk key
// says whether it's extended, so server-side walk-doc creation and the
// confirmation email read it off the entry instead of matching key names.
//
// member-walk / member-extended-walk: an extra one-off walk booked from the
// member portal (portal-request-extras.html) by a tier 'Member' account, at
// MEMBER_WALK_RATE instead of the public one-time price. A 'Travel'-tier
// (pet-sitting-only) account books the same walk as standard-walk /
// extended-walk instead — firestore.rules' validMemberServiceRequest()
// enforces which pair each tier may submit.
export const SERVICE_PRICES = {
  'standard-walk':  { name: 'Standard Walk',  price: STANDARD_WALK_PRICE,                        unit: 'walk',  minutes: 30, travelDiscountEligible: false },
  'extended-walk':  { name: 'Extended Walk',  price: STANDARD_WALK_PRICE + WALK_EXTENSION_PRICE, unit: 'walk',  minutes: 45, travelDiscountEligible: false },
  'member-walk':          { name: 'Member Walk',          price: MEMBER_WALK_RATE,                        unit: 'walk', minutes: 30, travelDiscountEligible: false },
  'member-extended-walk': { name: 'Member Extended Walk', price: MEMBER_WALK_RATE + WALK_EXTENSION_PRICE, unit: 'walk', minutes: 45, travelDiscountEligible: false },
  'drop-in-visit':  { name: 'Drop-In Visit',  price: 27,  unit: 'night', travelDiscountEligible: true },
  'overnight-stay': { name: 'Overnight Stay', price: 140, unit: 'night', travelDiscountEligible: true },
};

// 2027 prices: drop-ins $25 -> $27 and overnights $115 -> $140, for requests
// submitted from this moment on. A request from before it keeps the price it
// was quoted, whenever it's confirmed, and its walker keeps the matching pay
// (walkerRatesFor, walker-pricing.js). Set to the launch time,
// the afternoon of December 31, 2026.
export const PRICES_2027_START_MS = Date.parse('2026-12-31T19:41:00Z');
const PRICES_BEFORE_2027 = { 'drop-in-visit': 25, 'overnight-stay': 115 };

// Firestore Timestamp (client, admin or plain object), Date, or date string
// -> ms. NaN when there's nothing usable.
export function timestampToMs(value) {
  if (value == null) return NaN;
  return typeof value.toMillis === 'function' ? value.toMillis()
    : typeof value.seconds === 'number' ? value.seconds * 1000
    : typeof value._seconds === 'number' ? value._seconds * 1000
    : new Date(value).getTime();
}

// Price of one unit for a request submitted at requestedAt. No date (a page
// showing today's prices, a request being filled in now) means today's price.
export function servicePriceAt(serviceKey, requestedAt = null) {
  const key = resolveServiceKey(serviceKey);
  return timestampToMs(requestedAt) < PRICES_2027_START_MS && Object.hasOwn(PRICES_BEFORE_2027, key)
    ? PRICES_BEFORE_2027[key]
    : SERVICE_PRICES[key]?.price;
}

// A founding client's rates can be locked at the pre-2027 prices:
// members/{id}.ratesLockedThrough ('YYYY-MM-DD', admin-only) covers every
// request made through that day. Returns the date to price a request by, to
// pass as requestedAt. Only the client's price is locked. Walker pay always
// follows the real request date (walkerRatesFor).
export const LOCKED_PRICE_DATE_MS = PRICES_2027_START_MS - 1;
export function ratesLockedFor(member, requestedAt = null) {
  const at = requestedAt == null ? Date.now() : timestampToMs(requestedAt);
  return at >= PRICES_2027_START_MS && at <= Date.parse(`${member?.ratesLockedThrough}T23:59:59-05:00`);
}
export function priceDateFor(member, requestedAt = null) {
  return ratesLockedFor(member, requestedAt) ? LOCKED_PRICE_DATE_MS : requestedAt;
}

// Fail loudly at module load, not silently at charge time. Runs the moment
// this module is first evaluated — client-side, that's every admin/dashboard.html
// page load (a static <script type="module"> import); server-side, that's
// the first `await import('./pricing.js')` any Cloud Function instance
// happens to execute (functions/index.js is CommonJS and can only reach this
// ES module via dynamic import — there's no top-level static import
// available to force this earlier, at Cloud Functions cold-start, without
// converting the whole file to ESM). Either way: a SERVICE_PRICES entry
// missing an explicit travelDiscountEligible boolean throws immediately,
// everywhere this module loads, rather than quietly resolving to "not
// travel" (see isTravelDiscountService) and letting a Friends & Family
// member get charged full price for it with no error anywhere.
for (const [key, info] of Object.entries(SERVICE_PRICES)) {
  if (typeof info.travelDiscountEligible !== 'boolean') {
    throw new Error(`pricing.js: SERVICE_PRICES['${key}'] is missing an explicit travelDiscountEligible boolean — every service must declare whether it's Friends & Family discount-eligible.`);
  }
}

// portal-request-extras.html historically used 'overnight'/'checkin' as its
// service keys for the same two services above — normalized here so every
// caller can share the one SERVICE_PRICES table regardless of which naming
// scheme its form uses.
export const SERVICE_KEY_ALIASES = {
  overnight: 'overnight-stay',
  checkin: 'drop-in-visit',
};

export const EXTRA_PET_FEE = 10;
export const MEDICATION_FEE = 10;

// Gift packages: a buyer picks a quantity of any of these on gifts.html,
// all under one payment and one code. Keyed by SERVICE_PRICES entry, so a package
// always costs today's list price. The page previews with this and
// createGiftPackagePaymentIntent charges with it, so the two can't disagree. The
// max per service and per order limit the loss on a stolen card.
export const GIFT_PACKAGE_OPTIONS = {
  'standard-walk':  { singular: '30-minute walk', plural: '30-minute walks', min: 1, max: 20 },
  'drop-in-visit':  { singular: 'drop-in visit',  plural: 'drop-in visits',  min: 1, max: 20 },
  'overnight-stay': { singular: 'overnight',      plural: 'overnights',      min: 1, max: 7 },
};

export const GIFT_PACKAGE_MAX_ORDER = 1000;

// The holiday gift sale (Nov 16-30, 2026): percent off every visit, on Eastern-time calendar dates
// from startsOn through endsOn. The order function and the page both decide with
// giftPackagePromotionOn, so the sale starts and stops by itself.
export const GIFT_PACKAGE_PROMOTION = { name: 'Holiday sale', percent: 10, startsOn: '2026-11-16', endsOn: '2026-11-30' };

export function giftPackagePromotionOn(dateStr) {
  const p = GIFT_PACKAGE_PROMOTION;
  return p && dateStr >= p.startsOn && dateStr <= p.endsOn ? p : null;
}

// Gift counts are spelled out ("two 30-minute walks"), so a count never sits
// right next to the "30" in "30-minute" (AP/Chicago style). Gift quantities
// top out at 20; anything past the list falls back to digits.
const GIFT_COUNT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
export function giftPackageCount(n) {
  return GIFT_COUNT_WORDS[n] ?? String(n);
}

export function giftPackageNoun(serviceKey, count) {
  const option = GIFT_PACKAGE_OPTIONS[serviceKey];
  return count === 1 ? option.singular : option.plural;
}

// What's left on one gift item, for the portal and admin: "2 overnights left",
// "1 overnight left, plus $15 toward another", or "$90 toward an overnight".
// partialCents is value left over from a switch (switchGiftPackageItems),
// short of a whole visit; it comes off the next visit of that service.
export function giftPackageItemSummary(item) {
  const visits = item.visitsRemaining || 0;
  const partial = item.partialCents || 0;
  const money = (cents) => `$${Number.isInteger(cents / 100) ? cents / 100 : (cents / 100).toFixed(2)}`;
  const one = GIFT_PACKAGE_OPTIONS[item.serviceKey].singular;
  const article = /^[aeiou]/i.test(one) ? 'an' : 'a';
  if (!visits && partial) return `${money(partial)} toward ${article} ${one}`;
  const base = `${giftPackageCount(visits)} ${giftPackageNoun(item.serviceKey, visits)} left`;
  return partial ? `${base}, plus ${money(partial)} toward another` : base;
}

// Switches unused visits of one gift service to another, at today's standard
// price of each, for a recipient who'd rather use their gift on something
// else. Value that doesn't make a whole visit is kept as partialCents on the
// new service and comes off the next visit of it, so nothing is lost. Any
// leftover value on the old service moves too. Pure: returns the new items
// and a record of the switch, and throws on anything invalid.
export function switchGiftPackageItems(items, fromKey, toKey, visits) {
  if (!GIFT_PACKAGE_OPTIONS[fromKey] || !GIFT_PACKAGE_OPTIONS[toKey]) throw new Error('Choose one of the gift services.');
  if (fromKey === toKey) throw new Error('Choose a different service to switch to.');
  const from = items.find((i) => i.serviceKey === fromKey);
  if (!from) throw new Error("This gift doesn't include that service.");
  if (!Number.isInteger(visits) || visits < 0 || visits > (from.visitsRemaining || 0)) {
    throw new Error(`Enter a whole number from 0 to ${from.visitsRemaining || 0}.`);
  }
  const fromPartial = from.partialCents || 0;
  if (visits === 0 && !fromPartial) throw new Error('There is nothing left to switch.');
  const fromPriceCents = SERVICE_PRICES[fromKey].price * 100;
  const toPriceCents = SERVICE_PRICES[toKey].price * 100;
  const valueCents = visits * fromPriceCents + fromPartial;

  const existing = items.find((i) => i.serviceKey === toKey);
  const totalCents = valueCents + (existing?.partialCents || 0);
  const newVisits = Math.floor(totalCents / toPriceCents);
  const partialCents = totalCents - newVisits * toPriceCents;
  // What the buyer paid per visit, scaled to the new service, so the admin's
  // "still owed" total stays in line with what was actually paid.
  const paidRatio = (from.unitPriceCents || fromPriceCents) / fromPriceCents;
  const to = existing
    ? { ...existing, quantity: existing.quantity + newVisits, visitsRemaining: (existing.visitsRemaining || 0) + newVisits, partialCents }
    : { serviceKey: toKey, quantity: newVisits, unitPriceCents: Math.round(toPriceCents * paidRatio), visitsRemaining: newVisits, partialCents };

  const next = items
    .map((i) => {
      if (i.serviceKey === fromKey) return { ...i, quantity: i.quantity - visits, visitsRemaining: i.visitsRemaining - visits, partialCents: 0 };
      if (i.serviceKey === toKey) return to;
      return i;
    })
    .filter((i) => i.quantity > 0 || i.visitsRemaining > 0 || i.partialCents > 0);
  if (!existing) next.push(to);
  return { items: next, record: { fromServiceKey: fromKey, toServiceKey: toKey, visits, valueCents, newVisits, partialCents } };
}

// items is [{ serviceKey, quantity }]. Throws on anything outside the options
// above, so a bad request can never reach a charge. With a promotion, each visit
// is discounted (rounded to the cent) and the order total is the sum of those, so
// what's charged and what each visit cost always agree. The order limit applies
// to the list price.
export function calculateGiftPackageOrder(items, { promotion = null } = {}) {
  if (!Array.isArray(items) || !items.length) throw new Error('Please choose at least one service.');
  const seen = new Set();
  const priced = items.map(({ serviceKey, quantity } = {}) => {
    const option = Object.hasOwn(GIFT_PACKAGE_OPTIONS, serviceKey) ? GIFT_PACKAGE_OPTIONS[serviceKey] : null;
    if (!option || seen.has(serviceKey)) throw new Error('Unknown gift package service.');
    seen.add(serviceKey);
    if (!Number.isInteger(quantity) || quantity < option.min || quantity > option.max) {
      throw new Error(`Please choose between ${option.min} and ${option.max} ${option.plural}.`);
    }
    const listUnitPrice = SERVICE_PRICES[serviceKey].price;
    const unitCents = Math.round(listUnitPrice * 100 * (100 - (promotion?.percent || 0)) / 100);
    return {
      serviceKey, quantity, listUnitPrice,
      unitPrice: unitCents / 100,
      listTotal: listUnitPrice * quantity,
      total: (unitCents * quantity) / 100,
      label: `${giftPackageCount(quantity)} ${giftPackageNoun(serviceKey, quantity)}`,
    };
  });
  const listTotal = priced.reduce((sum, item) => sum + item.listTotal, 0);
  const total = priced.reduce((sum, item) => sum + Math.round(item.total * 100), 0) / 100;
  if (listTotal > GIFT_PACKAGE_MAX_ORDER) {
    throw new Error(`Each order can be up to $${GIFT_PACKAGE_MAX_ORDER.toLocaleString('en-US')}. For a larger gift, please email hello@portcityleashclub.com.`);
  }
  const labels = priced.map((item) => item.label);
  const label = labels.length < 3 ? labels.join(' and ') : `${labels.slice(0, -1).join(', ')}, and ${labels.at(-1)}`;
  return { items: priced, total, listTotal, discountPercent: promotion?.percent || 0, label };
}

// What one package visit takes off a booking of this service, at today's rates.
// Every walk type draws on a walk package, and a 45-minute walk still pays its
// upcharge. A member's walk is covered at their lower rate. Returns null for
// anything a package can't pay for.
export function giftPackageVisitValue(bookingServiceKey, requestedAt = null) {
  const key = resolveServiceKey(bookingServiceKey);
  const walkKeys = { 'standard-walk': 0, 'member-walk': 0, 'extended-walk': WALK_EXTENSION_PRICE, 'member-extended-walk': WALK_EXTENSION_PRICE };
  if (Object.hasOwn(walkKeys, key)) {
    return { packageKey: 'standard-walk', dollars: SERVICE_PRICES[key].price - walkKeys[key] };
  }
  if (key === 'drop-in-visit' || key === 'overnight-stay') {
    return { packageKey: key, dollars: servicePriceAt(key, requestedAt) };
  }
  return null;
}

export function resolveServiceKey(key) {
  return SERVICE_KEY_ALIASES[key] || key;
}

export function getDaysBetween(start, end) {
  if (!start || !end) return 0;
  const s = start instanceof Date ? start : new Date(start);
  const e = end instanceof Date ? end : new Date(end);
  const days = Math.round((e - s) / 86400000);
  // An inverted range must never silently price at $0 — fail loudly instead
  // of clamping, so a bad range can't reach a charge path unnoticed.
  if (days < 0) throw new Error('End date is before start date.');
  return days;
}

// Dates for the live estimate on the booking forms, never for a charge. Until
// a pet-sitting booking has a usable start AND end date, it's estimated as one
// visit or one night from the start date, so the service, add-ons, and holiday
// rate always describe the same booking. (Counting only the holiday rate used
// to show a $5 total for a $30 visit.) The placeholder start is an ordinary
// non-holiday date, used before any date is picked.
export function estimateDateRange(serviceKey, startDate, endDate) {
  const isOvernight = resolveServiceKey(serviceKey) === 'overnight-stay';
  if (startDate && endDate && (isOvernight ? endDate > startDate : endDate >= startDate)) return { startDate, endDate };
  const start = startDate || '2001-01-08';
  if (!isOvernight) return { startDate: start, endDate: start };
  const next = new Date(`${start}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return { startDate: start, endDate: next.toISOString().slice(0, 10) };
}

// Computes the total for a one-time service (walk, drop-in visit, or
// overnight stay). Both service-request.html and portal-request-extras.html
// use the same shape here: extraPet/medication are plain member-checked
// booleans, not derived from pet count — a household's dogs[] list is
// profile data, not a pricing input.
//
// Extra-pet and medication add-ons only apply to night-based services
// (drop-in visits, overnight stays) — a plain walk doesn't involve watching
// an extra pet overnight, so those fees are deliberately excluded when
// unit !== 'night', even if a multi-dog household is walking together.
export function calculateServiceTotal({
  serviceKey,
  startDate = null,
  endDate = null,
  visitsPerDay = 1,
  extraPet = false,
  medication = false,
  requestedAt = null,
} = {}) {
  const key = resolveServiceKey(serviceKey);
  const info = SERVICE_PRICES[key];
  if (!info) return { total: 0, breakdown: [], days: 0, unitCount: 0 };

  const isNightService = info.unit === 'night';
  const isDropIn = key === 'drop-in-visit';
  // Overnight stays and drop-in/check-in visits share these same two date
  // fields but need OPPOSITE day-count conventions, and getDaysBetween
  // itself stays a plain exclusive diff (overnight-stay payout math and
  // other callers depend on that) — the inclusive adjustment for check-ins
  // happens only here, at this one call site:
  //  - overnight-stay: nights = exclusive diff (Mon->Tue = 1 night; a
  //    same-day range is 0 nights, not a real stay). getDaysBetween's
  //    return value is exactly this — no adjustment.
  //  - drop-in-visit (check-in): inclusive day count — every calendar day
  //    in the range gets its own visit-count (Mon->Fri = 5 days, not the 4
  //    the exclusive diff gives; a same-day range is 1 valid day, not 0).
  //    +1 only applies once a real range exists (both dates present) — an
  //    empty/incomplete range must still price at 0, not "1 day of nothing".
  const exclusiveDays = isNightService ? getDaysBetween(startDate, endDate) : 0;
  const hasFullRange = !!startDate && !!endDate;
  const days = isNightService
    ? (isDropIn && hasFullRange ? exclusiveDays + 1 : exclusiveDays)
    : 1;
  const unitCount = isNightService ? (isDropIn ? days * Math.max(visitsPerDay, 1) : days) : 1;
  const serviceTotal = servicePriceAt(key, requestedAt) * unitCount;

  const hasExtraPet = isNightService && extraPet;
  const hasMedication = isNightService && medication;
  const multiplier = Math.max(days, 1);
  const extraPetTotal = hasExtraPet ? EXTRA_PET_FEE * multiplier : 0;
  const medsTotal = hasMedication ? MEDICATION_FEE * multiplier : 0;

  const breakdown = [
    { label: info.name, amount: serviceTotal },
    ...(hasExtraPet ? [{ label: 'Multiple pets', amount: extraPetTotal }] : []),
    ...(hasMedication ? [{ label: 'Medication admin', amount: medsTotal }] : []),
  ];

  return { total: serviceTotal + extraPetTotal + medsTotal, breakdown, days, unitCount };
}

export function calculateWalkExtensionTotal(walkCount) {
  return Math.max(walkCount, 0) * WALK_EXTENSION_PRICE;
}

// Per-day drop-in visit pricing, for a caller that has (or is building) an
// actual per-day visit-count schedule rather than one flat visits-per-day
// estimate applied uniformly across every day — e.g. a request where the
// visitor is back mid-day and needs fewer visits that one day. schedule is
// a plain {[dateStr]: count} map; days is simply how many keys it has, not
// derived from any date-range math, so a caller building the schedule from
// a start/end range already controls that via however many keys it puts
// in. Mirrors admin/dashboard.html's own computeDropInVisitTotal (the
// confirmed-schedule total there) rather than replacing it — that
// function stays as-is; this is the same math made reusable for the
// request forms' own live estimate, so a schedule-aware total exists in
// exactly one place going forward instead of being reimplemented per form.
export function calculateDropInScheduleTotal({ schedule, extraPet = false, medication = false, requestedAt = null } = {}) {
  const info = SERVICE_PRICES['drop-in-visit'];
  const days = Object.keys(schedule || {}).length;
  const totalVisits = Object.values(schedule || {}).reduce((a, c) => a + (Number(c) || 0), 0);
  const serviceTotal = servicePriceAt('drop-in-visit', requestedAt) * totalVisits;
  const extraPetTotal = extraPet ? EXTRA_PET_FEE * days : 0;
  const medicationTotal = medication ? MEDICATION_FEE * days : 0;
  const breakdown = [
    { label: info.name, amount: serviceTotal },
    ...(extraPet ? [{ label: 'Multiple pets', amount: extraPetTotal }] : []),
    ...(medication ? [{ label: 'Medication admin', amount: medicationTotal }] : []),
  ];
  return { total: serviceTotal + extraPetTotal + medicationTotal, breakdown, days, totalVisits };
}

// Paid drop-in visits added onto an overnight stay — admin-only, set on the
// review screen after the meet & greet when a stay leaves an uncovered half
// day (e.g. mid-day Saturday to mid-day Monday: two nights, each with its
// baked-in check-in, plus one extra visit). Priced at the drop-in rate per
// visit only — no Multiple Pets or Medication fee, since the stay itself
// already charges those (decided 2026-09-24). addOnDropIns is [{date, visits}];
// zero-visit days are ignored. Breakdown labels are distinct from the
// overnight's own add-on lines so the two can be listed side by side.
export function calculateAddOnDropInTotal({ addOnDropIns, requestedAt = null } = {}) {
  const schedule = {};
  (addOnDropIns || []).forEach((d) => {
    const visits = Number(d?.visits) || 0;
    if (d?.date && visits > 0) schedule[d.date] = visits;
  });
  const r = calculateDropInScheduleTotal({ schedule, requestedAt });
  if (!r.totalVisits) return { total: 0, breakdown: [], days: 0, totalVisits: 0 };
  const label = `Extra ${SERVICE_PRICES['drop-in-visit'].name} (${r.totalVisits} visit${r.totalVisits === 1 ? '' : 's'})`;
  return { ...r, breakdown: r.breakdown.map((b) => ({ ...b, label })) };
}

// ── Holiday rate (pet sitting only, decided 2026-09-27) ──
// Overnight stays and drop-in visits (standalone, or extra drop-ins on a
// stay) cost HOLIDAY_RATE_PERCENT more on holiday dates. Walks never do.
// Only the base service price goes up — Multiple Pets / Medication fees
// don't. An overnight counts by the date its night starts; a drop-in by
// the date of the visit. The walker gets the same percentage on top of
// their own pay for that work (walker-pricing.js, holidayWalkerPay).
//
// HOLIDAY_WINDOWS are exact dates, first and last day included, entered
// once a year (holidays move). The admin dashboard warns when the last
// window is close (holidayWindowsRunningOut). Only requests submitted on or
// after HOLIDAY_RATE_START_MS pay it; bookings made before keep their price.
// At confirmation the dates that applied are stamped onto the booking
// (markDatesConfirmed, functions/index.js) so editing this list later never
// changes an existing booking's price or walker pay.
export const HOLIDAY_RATE_PERCENT = 20;
export const HOLIDAY_RATE_START_MS = Date.parse('2026-09-27T04:00:00Z');
export const HOLIDAY_WINDOWS = [
  { name: 'Thanksgiving', start: '2026-11-26', end: '2026-11-29' },
  { name: 'Christmas and New Year', start: '2026-12-24', end: '2027-01-03' },
  { name: 'Memorial Day', start: '2027-05-28', end: '2027-05-31' },
  { name: 'Fourth of July', start: '2027-07-02', end: '2027-07-05' },
  { name: 'Labor Day', start: '2027-09-03', end: '2027-09-06' },
];

export function isHolidayDate(dateStr) {
  return HOLIDAY_WINDOWS.some((w) => dateStr >= w.start && dateStr <= w.end);
}

// True when the request was submitted on/after the holiday rate started.
// createdAt may be a Firestore Timestamp, a Date, ms, or missing — a
// request with no timestamp yet (the public form's own live estimate,
// before submit) counts as new.
export function isHolidayRateRequest(createdAt) {
  if (createdAt == null) return true;
  const ms = typeof createdAt.toMillis === 'function' ? createdAt.toMillis()
    : typeof createdAt.seconds === 'number' ? createdAt.seconds * 1000
    : typeof createdAt._seconds === 'number' ? createdAt._seconds * 1000
    : new Date(createdAt).getTime();
  return Number.isFinite(ms) && ms >= HOLIDAY_RATE_START_MS;
}

// Days before the last window ends that admin starts seeing the reminder.
export function holidayWindowsRunningOut(now = new Date(), warnDays = 90) {
  const last = HOLIDAY_WINDOWS.map((w) => w.end).sort().pop();
  if (!last) return { runningOut: true, lastEnd: null };
  const cutoff = new Date(now.getTime() + warnDays * 86400000).toISOString().slice(0, 10);
  return { runningOut: last < cutoff, lastEnd: last };
}

function toDateStr(d) {
  if (!d) return '';
  if (typeof d === 'string') return d.slice(0, 10);
  const date = typeof d.toDate === 'function' ? d.toDate() : new Date(d);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function dateStrsBetween(startStr, endStr, inclusiveEnd) {
  const out = [];
  if (!startStr || !endStr) return out;
  const cursor = new Date(`${startStr}T12:00:00Z`);
  const end = new Date(`${endStr}T12:00:00Z`);
  while (inclusiveEnd ? cursor <= end : cursor < end) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

// The holiday surcharge for one booking, before any discount. Returns
// { total, breakdown, dates, nights, visits, percent }:
//  - dates: every holiday date in the booking (start to return day) — what
//    gets stamped for walker pay. nights/visits: how many units were bumped.
//  - dropInSchedule: a drop-in booking's per-day counts, as {date: count}
//    or [{date, visits}]. Without it, visitsPerDay applies to every day.
//  - addOnDropIns: an overnight stay's extra drop-ins, [{date, visits}].
//  - eligible: false (a request from before the start) prices at 0.
// Walks and unknown services always return 0.
export function calculateHolidaySurcharge({
  serviceKey, startDate, endDate, dropInSchedule = null, visitsPerDay = 1, addOnDropIns = null, eligible = true, requestedAt = null,
} = {}) {
  const none = { total: 0, breakdown: [], dates: [], nights: 0, visits: 0, percent: HOLIDAY_RATE_PERCENT };
  const key = resolveServiceKey(serviceKey);
  if (!eligible || (key !== 'overnight-stay' && key !== 'drop-in-visit')) return none;
  const startStr = toDateStr(startDate);
  const endStr = toDateStr(endDate) || startStr;
  if (!startStr) return none;

  const dates = dateStrsBetween(startStr, endStr, true).filter(isHolidayDate);
  if (!dates.length) return none;
  const holiday = new Set(dates);
  const bump = (price) => Math.round(price * HOLIDAY_RATE_PERCENT) / 100;
  const dropInBump = bump(servicePriceAt('drop-in-visit', requestedAt));

  let nights = 0;
  let visits = 0;
  if (key === 'overnight-stay') {
    nights = dateStrsBetween(startStr, endStr, false).filter((d) => holiday.has(d)).length;
    (addOnDropIns || []).forEach((d) => { if (holiday.has(d?.date)) visits += Number(d.visits) || 0; });
  } else if (dropInSchedule) {
    const entries = Array.isArray(dropInSchedule)
      ? dropInSchedule.map((d) => [d?.date, d?.visits])
      : Object.entries(dropInSchedule).map(([date, v]) => [date, typeof v === 'object' && v ? v.count : v]);
    entries.forEach(([date, count]) => { if (holiday.has(date)) visits += Number(count) || 0; });
  } else {
    visits = dates.length * Math.max(Number(visitsPerDay) || 1, 1);
  }

  const total = Math.round((nights * bump(servicePriceAt('overnight-stay', requestedAt)) + visits * dropInBump) * 100) / 100;
  if (!total) return { ...none, dates };
  const parts = [
    ...(nights ? [`${nights} night${nights === 1 ? '' : 's'}`] : []),
    ...(visits ? [`${visits} visit${visits === 1 ? '' : 's'}`] : []),
  ];
  return {
    total,
    breakdown: [{ label: `Holiday rate (+${HOLIDAY_RATE_PERCENT}%, ${parts.join(' and ')})`, amount: total }],
    dates, nights, visits, percent: HOLIDAY_RATE_PERCENT,
  };
}

// A pre-discount total plus its holiday surcharge. Call AFTER any Friends
// & Family discount: that discount comes off the normal price only, and
// the holiday rate is always charged in full.
export function withHolidaySurcharge(priced, holiday) {
  if (!holiday?.total) return priced;
  return {
    ...priced,
    total: Math.round((priced.total + holiday.total) * 100) / 100,
    breakdown: [...(priced.breakdown || []), ...holiday.breakdown],
  };
}

// The ONE place discount eligibility is decided — used by both the
// discount-application call sites (admin/dashboard.html) and the
// server-side assertion (functions/index.js's chargeCustomerCard), so they
// read off the same SERVICE_PRICES field and can never disagree with each
// other. Reads travelDiscountEligible directly off the resolved
// SERVICE_PRICES entry rather than a separate allowlist — see that field's
// own comment (and the load-time assertion right after SERVICE_PRICES) for
// why: a standalone list can be silently left out of date; a required field
// on the one table every service is already defined in can't be.
//
// Extra pet (EXTRA_PET_FEE) and medication (MEDICATION_FEE) have no entry
// of their own here — they're add-on line items calculateServiceTotal folds
// into whichever primary service total they ride along with, and they only
// ever apply when that primary service is already night-based (see
// calculateServiceTotal's isNightService gate). Marking drop-in-visit and
// overnight-stay eligible therefore covers all four of "overnight,
// check-in, extra pet, medication" — there's nothing separate to mark.
export function isTravelDiscountService(serviceKey) {
  const info = SERVICE_PRICES[resolveServiceKey(serviceKey)];
  return !!info?.travelDiscountEligible;
}

// Friends & Family travel discount — the ONE place a member's
// travelDiscountPercent (members/{id}/private/billing, see
// functions/index.js's claimFriendsFamilyRedemption) turns into an actual
// dollar reduction. Every travel-service total in admin/dashboard.html
// (confirmRequestDates' overnight/drop-in branches, reviewRecalcOvernight's
// auto-fill) routes through this instead of each computing its own
// percentage math — a deliberate single choke point so a future travel
// charge path can't quietly reimplement (and drift from) this formula.
// Never called for walk/extended-walk totals — those aren't travel
// services and a Friends & Family code must never discount them.
//
// Cents-rounded at each step (matches chargeCustomerCard's own
// Math.round-to-cents discipline) so this can never drift by fractions of a
// cent the way a single floating-point multiply/subtract could.
export function applyTravelDiscount(total, breakdown, discountPercent) {
  const pct = Number.isInteger(discountPercent) && discountPercent > 0 ? discountPercent : 0;
  if (!pct) {
    return { total, breakdown, discountPercent: 0, discountAmount: 0, preDiscountTotal: total };
  }
  const preDiscountTotal = total;
  const discountAmount = Math.round(preDiscountTotal * pct) / 100;
  const discountedTotal = Math.round((preDiscountTotal - discountAmount) * 100) / 100;
  return {
    total: discountedTotal,
    breakdown: [...breakdown, { label: `Friends & Family discount (${pct}%)`, amount: -discountAmount }],
    discountPercent: pct,
    discountAmount,
    preDiscountTotal,
  };
}
