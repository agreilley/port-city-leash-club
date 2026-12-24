// functions/templates/reservation-canceled-refund.js
//
// Sent by cancelOvernightReservation (functions/index.js) when the
// reservation had already been charged and has since been refunded in Stripe.
// request-declined.js covers every other cancel/decline, and says nothing was
// charged, which would be wrong here.
//
// data: {
//   firstName: string,
//   petNames: string[],
//   serviceLabel: string,      // e.g. "Drop-In Visit" | "Overnight Stay"
//   startDateStr: string|null, // 'YYYY-MM-DD'
//   endDateStr: string|null,   // 'YYYY-MM-DD'
//   refundedCents: number,     // what Stripe shows as refunded, not the price
// }

const {
  escapeHtml, formatDateRange, joinNames, TEAM_SIGNOFF,
  renderBlockHtml, renderBlockText, renderSignoffHtml, wrapHtml, wrapText,
} = require('./_layout');

function content(data) {
  const names = joinNames(data.petNames) || 'your pets';
  const dateRange = formatDateRange(data.startDateStr, data.endDateStr);
  const refund = `$${(data.refundedCents / 100).toFixed(2)}`;
  return {
    greeting: `Hi ${data.firstName || 'there'},`,
    intro: `Your reservation for ${names} has been canceled, and we've refunded ${refund} to your card.`,
    closing: 'Refunds usually take 5 to 10 business days to show up on your statement. If you have any questions, just reply to this email.',
    rows: [
      { label: 'Service', value: data.serviceLabel || '' },
      ...(dateRange ? [{ label: 'Dates', value: dateRange }] : []),
      { label: 'Refund', value: refund },
    ],
  };
}

function subject(data) {
  return `Your reservation for ${joinNames(data.petNames) || 'your pets'} has been canceled`;
}

function html(data) {
  const c = content(data);
  const block = renderBlockHtml({
    eyebrow: 'Canceled reservation',
    rows: c.rows.map((r) => ({ label: r.label, value: escapeHtml(r.value) })),
  });
  const body = `
    <p style="margin:0 0 20px;">${escapeHtml(c.greeting)}</p>
    <p style="margin:0 0 20px;">${escapeHtml(c.intro)}</p>
    ${block}
    <p style="margin:20px 0 0;">${escapeHtml(c.closing)}</p>
    ${renderSignoffHtml(TEAM_SIGNOFF)}
  `;
  return wrapHtml({ preheader: c.intro, bodyHtml: body });
}

function text(data) {
  const c = content(data);
  const lines = [
    c.greeting,
    '',
    c.intro,
    '',
    renderBlockText({ eyebrow: 'Canceled reservation', rows: c.rows }),
    '',
    c.closing,
    '',
    TEAM_SIGNOFF,
  ];
  return wrapText({ bodyText: lines.join('\n') });
}

module.exports = { subject, html, text };
