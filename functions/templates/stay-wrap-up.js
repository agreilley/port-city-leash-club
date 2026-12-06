// functions/templates/stay-wrap-up.js
//
// Sent the second morning after a pet-sitting reservation (overnight stay OR drop-in
// visits, both live on overnights/{id}) ends — see sendStayWrapUpEmails,
// functions/index.js. A thank-you that closes the booking out: points to
// the stay's card in the portal (notes/photos, review, tip) and invites a
// reply with any questions or thoughts.
//
// Signed by Alison personally (SIGNOFF_NAME), unlike the other automated
// member emails that sign as the team: this is written in her voice as the
// owner's own thank-you, by her decision (2026-09-29).
//
// The copy never says "stay" (2026-11-25): it doesn't fit drop-in visits,
// and it sounds like the pet is staying with us rather than at home.
//
// Two asks, each with its own button (2026-12-05):
//   1. The portal paragraph + button, as before: review and tip live in
//      the same card in the portal, so they're asked together. The tip is
//      a passing mention; anything already done is thanked, not re-asked.
//   2. A Google review paragraph + button. Portal reviews are only seen by
//      us, so they never help anyone new find us. Everyone gets this ask
//      whatever they rated: asking only happy clients ("review gating") is
//      against Google's policy. Someone who already reviewed in the portal
//      is asked to share that review on Google.
// Copy says "our team" rather than "walkers": pet sitting clients may
// have a cat, and the email goes to them too.
//
// data: {
//   firstName: string,
//   petNames: string[],
//   hasFeedback: boolean,   // overnights/{id}.feedback already set
//   hasTip: boolean,        // overnights/{id}.tip already set
//   walkerNames: string[],  // first names, default walker first, then any per-visit covers
//   portalUrl: string,      // deep link to this stay's card in portal-walk-history
// }

const {
  escapeHtml, joinNames, SIGNOFF_NAME,
  renderButtonHtml, renderSignoffHtml,
  wrapHtml, wrapText, CORAL, BODY_FONT,
} = require('./_layout');

const GOOGLE_REVIEW_URL = 'https://g.page/r/CfdQ8d4SETedEAI/review';

function subject(data) {
  return `Thank you for trusting us with ${joinNames(data.petNames) || 'your pets'}`;
}

// Plain-text paragraphs, shared by html() and text() so the two can't
// drift. html() escapes each one.
function paragraphs(data) {
  const names = joinNames(data.petNames) || 'your pets';
  const walkers = joinNames(data.walkerNames) || 'our team';

  const opening = `I wanted to take a minute to thank you for letting us take care of ${names} this week. All of the notes and photos are saved in your portal if you ever want to look back through them.`;

  let review;
  if (!data.hasFeedback) {
    review = "If you have a moment, I'd really appreciate it if you'd leave a review in your portal. Your feedback helps us keep getting better, and it means a lot to me and our team.";
    if (!data.hasTip) review += ` You can also leave a tip for ${walkers} there. Tips are never expected, but always appreciated.`;
    else review += ` Thank you, too, for the tip you left ${walkers}.`;
  } else if (!data.hasTip) {
    // No tip mention here: the tip option sits next to the review in the
    // portal, so someone who reviewed without tipping has already passed
    // on it (decided 2026-12-05).
    review = 'Thank you so much for your review. It means a lot to me and our team.';
  } else {
    review = `Thank you so much for your review and for the tip you left ${walkers}. Both mean a lot to me and our team.`;
  }

  const google = data.hasFeedback
    ? "If you're willing, sharing your review on Google too would mean so much. It helps others feel comfortable welcoming us into their home."
    : `If you've been happy with how we've cared for ${names}, a few sentences on Google would also mean so much. It helps others feel comfortable welcoming us into their home.`;

  const reachOut = "If you have any questions, or anything you'd like to share, just reply to this email. I'd love to hear from you.";
  const closing = `We hope to see ${names} again soon.`;

  return { opening, review, google, reachOut, closing };
}

function buttonLabel(data) {
  return data.hasFeedback ? 'View Notes and Photos' : 'Leave a Review';
}

const GOOGLE_BUTTON_LABEL = 'Leave a Google Review';

// Outlined twin of renderButtonHtml (same size and font), for the portal
// button, so the Google button below it is the one that stands out
// (2026-12-05). The border sits on the <a> so it shows even where a client
// drops the cell styling.
function renderOutlineButtonHtml({ href, label }) {
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;">
      <tr>
        <td style="border-radius:6px;">
          <a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 27px;font-family:${BODY_FONT};font-size:14px;font-weight:500;color:${CORAL};text-decoration:none;border:1px solid ${CORAL};border-radius:6px;">${escapeHtml(label)}</a>
        </td>
      </tr>
    </table>
  `;
}

function html(data) {
  const names = joinNames(data.petNames) || 'your pets';
  const p = paragraphs(data);

  const body = `
    <p style="margin:0 0 20px;">Hi ${escapeHtml(data.firstName || 'there')},</p>
    <p style="margin:0 0 20px;">${escapeHtml(p.opening)}</p>
    <p style="margin:0 0 20px;">${escapeHtml(p.review)}</p>
    ${renderOutlineButtonHtml({ href: data.portalUrl, label: buttonLabel(data) })}
    <p style="margin:0 0 20px;">${escapeHtml(p.google)}</p>
    ${renderButtonHtml({ href: GOOGLE_REVIEW_URL, label: GOOGLE_BUTTON_LABEL })}
    <p style="margin:0 0 20px;">${escapeHtml(p.reachOut)}</p>
    <p style="margin:0;">${escapeHtml(p.closing)}</p>
    ${renderSignoffHtml(SIGNOFF_NAME)}
  `;

  return wrapHtml({
    preheader: `Thank you for letting us take care of ${names}.`,
    bodyHtml: body,
  });
}

function text(data) {
  const p = paragraphs(data);
  const lines = [
    `Hi ${data.firstName || 'there'},`,
    '',
    p.opening,
    '',
    p.review,
    '',
    `${buttonLabel(data)}: ${data.portalUrl}`,
    '',
    p.google,
    '',
    `${GOOGLE_BUTTON_LABEL}: ${GOOGLE_REVIEW_URL}`,
    '',
    p.reachOut,
    '',
    p.closing,
    '',
    SIGNOFF_NAME,
  ];
  return wrapText({ bodyText: lines.join('\n') });
}

module.exports = { subject, html, text, GOOGLE_REVIEW_URL };
