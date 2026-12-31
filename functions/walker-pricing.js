// walker-pricing.js
// Single source of truth for walker payout rates and earnings
// calculation — imported by both walker/dashboard.html (what a walker
// sees for themselves) and admin/dashboard.html's walker earnings view
// (so admin can cross-check without a second, possibly-drifting
// calculation). Mirrors pricing.js's pattern, but these are payout
// rates paid TO the walker, not the client-facing charges in
// pricing.js — deliberately a separate table since they're different
// numbers for the same service (the business's margin).
//
// Holiday pay: decided against on 2026-08-27, then adopted 2026-09-27
// alongside the customer holiday rate (pricing.js's HOLIDAY_RATE_PERCENT).
// A booking confirmed with holiday dates carries a `holidayRate` stamp
// ({percent, dates}); the walker gets that percent on top of their own pay
// for holiday nights and holiday drop-in visits. Never on walks, and never
// on Multiple Pets / Medication fees. Bookings without the stamp (anything
// requested before the rate started) pay exactly as before.
//
// MIRRORED INTO functions/walker-pricing.js — Cloud Functions (walk/overnight
// completion triggers, payout generation) can only deploy files inside
// functions/, so firebase.json's predeploy hook copies this file (and its
// pricing.js dependency) there on every `firebase deploy --only functions`.
// This file is the source of truth; functions/walker-pricing.js is a
// generated copy — edit here, never there.

import { getDaysBetween, timestampToMs, PRICES_2027_START_MS } from './pricing.js';
import { stayNightDates, nightWalkerId, stayDateKey } from './visit-slots.js';

const cents = (n) => Math.round(n * 100) / 100;

// The stamped holiday dates and percent on a booking, or null.
function holidayStamp(overnight) {
  const h = overnight?.holidayRate;
  const pct = Number(h?.percent) || 0;
  const dates = Array.isArray(h?.dates) ? h.dates : [];
  return pct > 0 && dates.length ? { pct, dates: new Set(dates) } : null;
}

// Holiday pay for one visit on this booking: the drop-in rate times the
// percent when the visit's date is a stamped holiday, else 0.
export function holidayVisitPay(overnight, dateStr) {
  const h = holidayStamp(overnight);
  return h && h.dates.has(dateStr) ? cents(walkerRatesFor(overnight).checkin * h.pct / 100) : 0;
}

export const WALKER_RATES = {
  standard: 16,
  extended: 24,
  // 2027 rates for pet sitting ($13 -> $14 and $65 -> $85). A booking
  // requested before the change keeps RATES_BEFORE_2027: always read these
  // two through walkerRatesFor(overnight).
  checkin: 14,
  // Composite: the night plus the included mid-day check-in. Don't
  // "simplify" it to a night-only figure.
  overnight: 85,
};
const RATES_BEFORE_2027 = { ...WALKER_RATES, checkin: 13, overnight: 65 };

// The rates one reservation pays, matched to the price its client was
// quoted (servicePriceAt, pricing.js). requestedAt is stamped on every stay
// confirmed since the 2027 change; older stays fall back to confirmedAt, then
// to their dates. Without this, a stay sold at the old price would pay the new
// rate, and past months would be re-added at rates that weren't in force.
export function walkerRatesFor(overnight) {
  const at = [overnight?.requestedAt, overnight?.confirmedAt, overnight?.startDate].map(timestampToMs).find(Number.isFinite);
  return at < PRICES_2027_START_MS ? RATES_BEFORE_2027 : WALKER_RATES;
}

// What a walker covering just the NIGHT of an overnight stay earns: the
// night rate less the included midday check-in, which is its own visit
// (paid the check-in rate to whoever does it). Decided 2026-10-04.
export function nightCoverRate(overnight) {
  const rates = walkerRatesFor(overnight);
  return rates.overnight - rates.checkin;
}

export const WALKER_EXTRA_PET_FEE = 5;
export const WALKER_MEDICATION_FEE = 5;

export function isCheckinType(serviceType) {
  return serviceType === 'checkin' || serviceType === 'drop-in-visit';
}

// A completed walks/{id} doc -> what the walker is paid for it.
export function calculateWalkPayout(walk) {
  return walk.extended ? WALKER_RATES.extended : WALKER_RATES.standard;
}

// A completed overnights/{id} doc -> what the walker is paid for it.
// Days is at least 1 even if start/end land on the same calendar day —
// getDaysBetween can return 0 for a same-day booking, and a confirmed
// stay/visit is never worth $0.
//
// Check-in stays confirmed with a per-day visit schedule (visitSchedule —
// see admin/dashboard.html's confirmServiceRequest) pay the base rate per
// VISIT, not per day: three visits in one day is three round trips, and
// WALKER_RATES.checkin is a per-visit rate, same as it's always been for a
// single-visit day — a walker doing three visits earns three times what a
// walker doing one does, not the same flat day-rate either way. Overnight
// stays, and any check-in doc with no schedule yet (data written before
// this existed, or an anonymous drop-in-visit booking not yet carrying
// one), fall back to the original days-based rate, unchanged. Multiple
// Pets / Medication Admin stay per-DAY regardless — that matches how the
// member is actually charged for those add-ons (pricing.js's
// calculateServiceTotal multiplies them by days, never by visit count),
// so walker pay for them shouldn't diverge from that.
export function calculateOvernightPayout(overnight) {
  const key = isCheckinType(overnight.serviceType) ? 'checkin' : 'overnight';
  const start = overnight.startDate?.toDate ? overnight.startDate.toDate() : overnight.startDate;
  const end = overnight.endDate?.toDate ? overnight.endDate.toDate() : overnight.endDate;
  // Nights admin marked as didn't happen (o.nights[date].status 'skipped')
  // pay nothing — no night rate and no per-day pet/medication fees.
  const skippedNights = key === 'overnight'
    ? new Set(stayNightDates(overnight).filter(d => overnight.nights?.[d]?.status === 'skipped'))
    : new Set();
  const days = Math.max(Math.max(getDaysBetween(start, end), 1) - skippedNights.size, 0);

  const hasVisitSchedule = key === 'checkin' && Array.isArray(overnight.visitSchedule) && overnight.visitSchedule.length > 0;
  const units = hasVisitSchedule
    ? overnight.visitSchedule.reduce((sum, d) => sum + (Number(d.visits) || 0), 0)
    : days;

  const base = walkerRatesFor(overnight)[key] * units;

  // Paid add-on drop-ins on an overnight stay (addOnDropIns — see
  // pricing.js's calculateAddOnDropInTotal): WALKER_RATES.checkin per visit,
  // no pet/medication fees — mirrors the member side, which doesn't charge
  // them again on top of the stay's.
  // Overnight-only; a check-in doc never carries them.
  const addOnDays = key === 'overnight' && Array.isArray(overnight.addOnDropIns)
    ? overnight.addOnDropIns.filter(d => (Number(d?.visits) || 0) > 0)
    : [];
  const addOnDropInVisits = addOnDays.reduce((sum, d) => sum + Number(d.visits), 0);
  const addOnDropInBase = walkerRatesFor(overnight).checkin * addOnDropInVisits;

  const extraPetTotal = overnight.extraPet ? WALKER_EXTRA_PET_FEE * days : 0;
  const medicationTotal = overnight.medication ? WALKER_MEDICATION_FEE * days : 0;

  // Holiday pay (holidayRate stamp): the percent on each holiday night
  // (by the date the night starts) and each holiday drop-in visit.
  let holidayTotal = 0;
  const h = holidayStamp(overnight);
  if (h) {
    if (key === 'overnight') {
      const startStr = start instanceof Date ? start.toISOString().slice(0, 10) : '';
      const endStr = end instanceof Date ? end.toISOString().slice(0, 10) : '';
      const nights = [...h.dates].filter(d => d >= startStr && d < endStr && !skippedNights.has(d)).length;
      holidayTotal += nights * walkerRatesFor(overnight).overnight * h.pct / 100;
      addOnDays.forEach(d => { if (h.dates.has(d.date)) holidayTotal += Number(d.visits) * walkerRatesFor(overnight).checkin * h.pct / 100; });
    } else if (hasVisitSchedule) {
      overnight.visitSchedule.forEach(d => { if (h.dates.has(d.date)) holidayTotal += (Number(d.visits) || 0) * walkerRatesFor(overnight).checkin * h.pct / 100; });
    }
    holidayTotal = cents(holidayTotal);
  }

  return {
    total: cents(base + addOnDropInBase + extraPetTotal + medicationTotal + holidayTotal),
    key, base, extraPetTotal, medicationTotal, days, units, addOnDropInVisits, addOnDropInBase, holidayTotal,
  };
}

// ── Per-visit walker overrides ──────────────────────────────────────────
// An overnights doc's `walkerId` is the reservation's DEFAULT walker. Any
// entry in its `visits` array can name a different walker (visit.walkerId)
// to cover just that visit. An empty visit.walkerId means the default does
// it. A completed visit is stamped with whoever completed it, the default
// included, so that stamp reads the same way.

// Who is doing (or did) this visit.
export function visitWalkerId(visit, overnight) {
  return (visit?.walkerId || '').trim() || (overnight?.walkerId || '').trim();
}

// Every walker with work on this reservation: the default plus anyone
// covering a visit. Stored on the doc as `walkerIds` so a covering walker
// can query for (and security rules can grant) the reservations they're on.
export function overnightWalkerIds(overnight) {
  const ids = new Set();
  const def = (overnight?.walkerId || '').trim();
  if (def) ids.add(def);
  (Array.isArray(overnight?.visits) ? overnight.visits : []).forEach(v => {
    const id = (v?.walkerId || '').trim();
    if (id) ids.add(id);
  });
  Object.values(overnight?.nights || {}).forEach(n => {
    const id = (n?.walkerId || '').trim();
    if (id) ids.add(id);
  });
  return [...ids];
}

// What each COVERING walker (not the default) earns on this reservation,
// as { [walkerId]: { visits, baseTotal, dropInTotal, extraPetTotal,
// medicationTotal, amount } }. Empty when the default does everything.
// - Each covered visit pays WALKER_RATES.checkin. On a drop-in booking
//   that's the booking's own base unit (baseTotal). On an overnight stay
//   it's filed as a drop-in (dropInTotal), included check-in or paid
//   add-on alike; the night itself always stays with the default.
// - Each covered NIGHT (o.nights[date].walkerId) pays nightCoverRate,
//   filed as the overnight base (baseTotal), plus that night's Multiple
//   Pets / Medication fees and holiday pay on the cover rate. A skipped
//   night pays nobody.
// - Multiple Pets / Medication are per-day fees. On a drop-in booking, a
//   day whose visits were ALL done by one covering walker moves that day's
//   fees to them. A split day keeps them with the default. On an overnight
//   stay they belong with the night, so they move only with a covered night.
// The default's share is whatever the whole payout leaves after these (see
// overnightPayoutShare), so the reservation's total never changes.
export function calculateVisitCovers(overnight) {
  const def = (overnight?.walkerId || '').trim();
  const isCheckin = isCheckinType(overnight?.serviceType);
  const visits = Array.isArray(overnight?.visits) ? overnight.visits : [];
  const coverOf = (v) => {
    const id = (v?.walkerId || '').trim();
    return id && id !== def ? id : '';
  };
  const covers = {};
  const cover = (id) => (covers[id] ||= { visits: 0, nights: 0, baseTotal: 0, dropInTotal: 0, extraPetTotal: 0, medicationTotal: 0, holidayTotal: 0, amount: 0 });

  visits.forEach(v => {
    const id = coverOf(v);
    if (!id) return;
    const c = cover(id);
    c.visits++;
    if (isCheckin) c.baseTotal += walkerRatesFor(overnight).checkin;
    else c.dropInTotal += walkerRatesFor(overnight).checkin;
    c.holidayTotal = cents(c.holidayTotal + holidayVisitPay(overnight, v.date));
  });

  if (!isCheckin) {
    const h = holidayStamp(overnight);
    stayNightDates(overnight).forEach(date => {
      if (overnight.nights?.[date]?.status === 'skipped') return;
      const id = nightWalkerId(overnight, date);
      if (!id || id === def) return;
      const c = cover(id);
      c.nights++;
      c.baseTotal += nightCoverRate(overnight);
      if (overnight.extraPet) c.extraPetTotal += WALKER_EXTRA_PET_FEE;
      if (overnight.medication) c.medicationTotal += WALKER_MEDICATION_FEE;
      if (h && h.dates.has(date)) c.holidayTotal = cents(c.holidayTotal + nightCoverRate(overnight) * h.pct / 100);
    });
  }

  if (isCheckin && (overnight.extraPet || overnight.medication)) {
    const byDate = {};
    visits.forEach(v => { (byDate[v.date] ||= []).push(coverOf(v)); });
    Object.values(byDate).forEach(ids => {
      if (!ids[0] || !ids.every(id => id === ids[0])) return;
      const c = cover(ids[0]);
      if (overnight.extraPet) c.extraPetTotal += WALKER_EXTRA_PET_FEE;
      if (overnight.medication) c.medicationTotal += WALKER_MEDICATION_FEE;
    });
  }

  Object.values(covers).forEach(c => { c.amount = cents(c.baseTotal + c.dropInTotal + c.extraPetTotal + c.medicationTotal + c.holidayTotal); });
  return covers;
}

// The whole-reservation payout in the stamped shape onOvernightCompleted
// writes (functions/index.js), computed live — for readers that price
// work not yet stamped. `covers` is included the same way it's stamped.
export function liveOvernightPayout(overnight) {
  const p = calculateOvernightPayout(overnight);
  return {
    rateKey: p.key, days: p.days, baseTotal: p.base, addOnDropInBaseTotal: p.addOnDropInBase,
    extraPetTotal: p.extraPetTotal, medicationTotal: p.medicationTotal, holidayTotal: p.holidayTotal, amount: p.total,
    covers: calculateVisitCovers(overnight),
  };
}

// One walker's share of a reservation's payout, from a payout in the
// stamped shape (overnight.payout, or liveOvernightPayout). Returns
// { baseTotal, dropInTotal, extraPetTotal, medicationTotal, holidayTotal,
// amount }: baseTotal files under the reservation's own rateKey,
// dropInTotal under Drop-In Visit, holidayTotal under Holiday Pay. A payout with no `covers` (every reservation stamped
// before overrides existed) is paid whole to the default, as it always was.
// The default gets the payout minus every cover. If the default changed
// after stamping and the new default was a covering walker, they get both.
export function overnightPayoutShare(overnight, walkerId, payout = overnight?.payout) {
  const share = { nights: 0, baseTotal: 0, dropInTotal: 0, extraPetTotal: 0, medicationTotal: 0, holidayTotal: 0, amount: 0 };
  if (!payout || !walkerId) return share;
  const covers = payout.covers || {};
  const sum = (field) => Object.values(covers).reduce((s, c) => s + (Number(c[field]) || 0), 0);

  if (walkerId === (overnight?.walkerId || '').trim()) {
    const extraPetTotal = Math.max(0, (payout.extraPetTotal || 0) - sum('extraPetTotal'));
    const medicationTotal = Math.max(0, (payout.medicationTotal || 0) - sum('medicationTotal'));
    const dropInTotal = Math.max(0, (payout.addOnDropInBaseTotal || 0) - sum('dropInTotal'));
    const holidayTotal = cents(Math.max(0, (payout.holidayTotal || 0) - sum('holidayTotal')));
    // Whatever's left after the covers is the default's base — for an
    // overnight stay that's the night rate less any covered included
    // check-ins, which is why this isn't just baseTotal minus covers' base.
    const baseTotal = cents(Math.max(0, (payout.amount || 0) - sum('amount') - extraPetTotal - medicationTotal - dropInTotal - holidayTotal));
    share.baseTotal += baseTotal;
    // Nights paid on the stay (payout.days) less the ones covered.
    if (payout.rateKey === 'overnight') share.nights += Math.max(0, (Number(payout.days) || 0) - sum('nights'));
    share.holidayTotal += holidayTotal;
    share.dropInTotal += dropInTotal;
    share.extraPetTotal += extraPetTotal;
    share.medicationTotal += medicationTotal;
  }
  const own = covers[walkerId];
  if (own) {
    share.nights += own.nights || 0;
    share.baseTotal += own.baseTotal || 0;
    share.dropInTotal += own.dropInTotal || 0;
    share.extraPetTotal += own.extraPetTotal || 0;
    share.medicationTotal += own.medicationTotal || 0;
    share.holidayTotal += own.holidayTotal || 0;
  }
  share.amount = cents(share.baseTotal + share.dropInTotal + share.extraPetTotal + share.medicationTotal + share.holidayTotal);
  return share;
}

// Whether this walker has a share of this reservation's payout to be paid:
// the default always does, a covering walker only when the stamped payout
// names them. Reads the stamp, not live visits, so a reservation stamped
// before overrides existed can never pick up a second payee after the fact.
export function isOvernightPayee(overnight, walkerId, payout = overnight?.payout) {
  if (!walkerId) return false;
  return walkerId === (overnight?.walkerId || '').trim() || !!payout?.covers?.[walkerId];
}

// The walkerPayments id that has claimed this walker's share, if any. The
// default's claim lives in `payoutId` (unchanged from before overrides);
// a covering walker's lives in `payoutIds[walkerId]`.
export function overnightClaimFor(overnight, walkerId) {
  if (walkerId && walkerId === (overnight?.walkerId || '').trim()) return overnight?.payoutId || null;
  return overnight?.payoutIds?.[walkerId] || null;
}

// Reservation-wide tips charged from this moment on are split between the
// walkers by their share of the reservation's pay (overnightTipSplit).
// Earlier tips stay whole with the default walker, as they were paid, so
// a covering walker can't pick up a share of a tip already paid out.
export const PROPORTIONAL_TIP_START_MS = Date.parse('2026-09-27T04:00:00Z');

function tipChargedAtMs(tip) {
  const at = tip?.chargedAt;
  if (!at) return 0;
  if (typeof at.toMillis === 'function') return at.toMillis();
  if (typeof at.seconds === 'number') return at.seconds * 1000;
  if (typeof at._seconds === 'number') return at._seconds * 1000;
  return new Date(at).getTime() || 0;
}

// The reservation-wide tip as { [walkerId]: dollars }. Each payee gets the
// tip in proportion to their share of the reservation's pay: $15 and $5 of
// pay split a $20 tip $15/$5. Worked in cents, largest remainder first, so
// the shares always add up to the exact tip; a tie goes to the default.
// Reads the stamped payout (tips only exist on completed reservations),
// falling back to a live one. Empty when the tip isn't charged.
export function overnightTipSplit(overnight) {
  const tip = overnight?.tip;
  if (tip?.chargeStatus !== 'charged' || !(tip.amountCents > 0)) return {};
  const def = (overnight?.walkerId || '').trim();
  if (tipChargedAtMs(tip) < PROPORTIONAL_TIP_START_MS) {
    return def ? { [def]: tip.amountCents / 100 } : {};
  }
  const payout = overnight.payout || liveOvernightPayout(overnight);
  const payees = [...new Set([def, ...Object.keys(payout.covers || {})].filter(Boolean))];
  const weights = payees.map(id => Math.max(0, overnightPayoutShare(overnight, id, payout).amount));
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  if (!totalWeight) return def ? { [def]: tip.amountCents / 100 } : {};

  const exact = weights.map(w => (tip.amountCents * w) / totalWeight);
  const cents = exact.map(Math.floor);
  let left = tip.amountCents - cents.reduce((s, c) => s + c, 0);
  payees.map((id, i) => i)
    .sort((a, b) => (exact[b] - cents[b]) - (exact[a] - cents[a]) || weights[b] - weights[a] || a - b)
    .forEach(i => { if (left > 0) { cents[i]++; left--; } });

  const split = {};
  payees.forEach((id, i) => { if (cents[i]) split[id] = cents[i] / 100; });
  return split;
}

// Tips on this reservation that go to this walker: their share of the
// reservation-wide tip (overnightTipSplit), plus any older per-visit tip
// on a visit they did.
export function overnightTipShare(overnight, walkerId) {
  const charged = (tip) => (tip?.chargeStatus === 'charged' ? tip.amountCents / 100 : 0);
  let total = walkerId ? (overnightTipSplit(overnight)[walkerId] || 0) : 0;
  (Array.isArray(overnight?.visits) ? overnight.visits : []).forEach(v => {
    if (visitWalkerId(v, overnight) === walkerId) total += charged(v.tip);
  });
  return total;
}

// What this walker has earned so far on a reservation that hasn't closed,
// from the visits and nights they've completed in monthKey ('YYYY-MM').
// Display only: pay is stamped and paid out when the stay closes, through
// calculateOvernightPayout. The pieces here add up to that same figure:
// - A visit pays WALKER_RATES.checkin, plus holiday pay on a holiday date.
// - A night pays nightCoverRate, plus that night's Multiple Pets /
//   Medication fees and holiday pay. A night and its included check-in
//   together make the full overnight rate, whoever does each one.
// - On a drop-in booking those per-day fees go to whoever calculateVisitCovers
//   gives that day: a lone covering walker, otherwise the default walker.
// Capped at the walker's share of the whole reservation, so older docs priced
// per day rather than per visit can't show more than the stay will pay.
export function overnightEarnedSoFar(overnight, walkerId, monthKey) {
  if (!overnight || !walkerId || !monthKey) return 0;
  const isCheckin = isCheckinType(overnight.serviceType);
  const visits = Array.isArray(overnight.visits) ? overnight.visits : [];
  const dayFees = (overnight.extraPet ? WALKER_EXTRA_PET_FEE : 0) + (overnight.medication ? WALKER_MEDICATION_FEE : 0);
  const inMonth = (date) => (date || '').slice(0, 7) === monthKey;
  let pay = 0;

  const paidFeeDates = new Set();
  visits.forEach(v => {
    const date = stayDateKey(v?.date);
    if (v?.status !== 'completed' || visitWalkerId(v, overnight) !== walkerId || !inMonth(date)) return;
    pay += walkerRatesFor(overnight).checkin + holidayVisitPay(overnight, date);
    if (!isCheckin || !dayFees || paidFeeDates.has(date)) return;
    const dayWalkers = new Set(visits.filter(x => stayDateKey(x?.date) === date).map(x => visitWalkerId(x, overnight)));
    const dayFeeOwner = dayWalkers.size === 1 ? [...dayWalkers][0] : (overnight.walkerId || '').trim();
    if (dayFeeOwner === walkerId) {
      paidFeeDates.add(date);
      pay += dayFees;
    }
  });

  const h = holidayStamp(overnight);
  stayNightDates(overnight).forEach(date => {
    if (overnight.nights?.[date]?.status !== 'completed' || nightWalkerId(overnight, date) !== walkerId || !inMonth(date)) return;
    pay += nightCoverRate(overnight) + dayFees;
    if (h && h.dates.has(date)) pay += nightCoverRate(overnight) * h.pct / 100;
  });

  // A bad date range makes calculateOvernightPayout throw. An estimate on a
  // stat card shouldn't take the rest of the dashboard down with it.
  try {
    return cents(Math.min(pay, overnightPayoutShare(overnight, walkerId, liveOvernightPayout(overnight)).amount));
  } catch (err) {
    console.error('overnightEarnedSoFar:', overnight.id, err);
    return cents(pay);
  }
}

// Aggregates a walker's payout across a set of already-completed walks
// and already-completed overnights (caller is responsible for both the
// status==='completed' filter and whatever date-range filter applies —
// this function only sums and categorizes what it's handed). Returns a
// total plus a per-category breakdown so both portals can render the
// same "This Month" / "All Time" style cards and a service-type table
// from one calculation.
// Pass walkerId to count only that walker's share of each reservation
// (see overnightPayoutShare) — needed once other walkers can cover
// individual visits. Without it, each reservation counts whole.
export function calculateEarnings(completedWalks, completedOvernights, walkerId) {
  const breakdown = {
    standard: { label: 'Standard Walk', count: 0, total: 0 },
    extended: { label: 'Extended Walk', count: 0, total: 0 },
    checkin: { label: 'Drop-In Visit', count: 0, total: 0 },
    overnight: { label: 'Overnight Stay', count: 0, total: 0 },
    extraPet: { label: 'Multiple Pets', count: 0, total: 0 },
    medication: { label: 'Medication Admin', count: 0, total: 0 },
    holiday: { label: 'Holiday Pay', count: 0, total: 0 },
  };
  let total = 0;

  (completedWalks || []).forEach(w => {
    const amount = calculateWalkPayout(w);
    const key = w.extended ? 'extended' : 'standard';
    breakdown[key].count++;
    breakdown[key].total += amount;
    total += amount;
  });

  (completedOvernights || []).forEach(o => {
    if (walkerId) {
      // Live base amounts, same as the no-walkerId path. Covers come from
      // the stamp once there is one, so this agrees with what payout
      // generation will actually split (a pre-overrides stamp has none).
      const live = liveOvernightPayout(o);
      const payout = o.payout ? { ...live, covers: o.payout.covers || {} } : live;
      const { nights, baseTotal, dropInTotal, extraPetTotal, medicationTotal, holidayTotal } = overnightPayoutShare(o, walkerId, payout);
      // Overnight Stay counts nights, not stays; a drop-in booking counts
      // once. A default walker whose every night was covered is left with
      // just the included check-ins, so that base files as Drop-In Visit.
      const baseKey = live.rateKey === 'overnight' && !nights ? 'checkin' : live.rateKey;
      if (baseTotal) { breakdown[baseKey].count += (baseKey === 'overnight' && nights) || 1; breakdown[baseKey].total += baseTotal; total += baseTotal; }
      if (dropInTotal) { breakdown.checkin.count++; breakdown.checkin.total += dropInTotal; total += dropInTotal; }
      if (extraPetTotal) { breakdown.extraPet.count++; breakdown.extraPet.total += extraPetTotal; total += extraPetTotal; }
      if (medicationTotal) { breakdown.medication.count++; breakdown.medication.total += medicationTotal; total += medicationTotal; }
      if (holidayTotal) { breakdown.holiday.count++; breakdown.holiday.total = cents(breakdown.holiday.total + holidayTotal); total = cents(total + holidayTotal); }
      return;
    }
    const { key, base, days, extraPetTotal, medicationTotal, addOnDropInBase, holidayTotal } = calculateOvernightPayout(o);
    breakdown[key].count += (key === 'overnight' && days) || 1;
    breakdown[key].total += base;
    total += base;
    if (addOnDropInBase) { breakdown.checkin.count++; breakdown.checkin.total += addOnDropInBase; total += addOnDropInBase; }
    if (extraPetTotal) { breakdown.extraPet.count++; breakdown.extraPet.total += extraPetTotal; total += extraPetTotal; }
    if (medicationTotal) { breakdown.medication.count++; breakdown.medication.total += medicationTotal; total += medicationTotal; }
    if (holidayTotal) { breakdown.holiday.count++; breakdown.holiday.total = cents(breakdown.holiday.total + holidayTotal); total = cents(total + holidayTotal); }
  });

  return { total, breakdown, walkCount: (completedWalks || []).length, overnightCount: (completedOvernights || []).length };
}
