// heard-about.js — the optional "How did you hear about us?" question on the
// public request forms (service-request.html, membership-request.html).
//
// Ad tags (js/attribution.js) only see a visitor who books in the same
// browser they arrived in. Someone who taps a Meta ad inside the Instagram
// app and comes back days later in Safari shows up untagged, and word of
// mouth and partner referrals never carry tags at all. This question asks
// the person directly, so those requests still get a source.
//
// One list of choices for both forms. The answer is stored on the
// submission as `heardAbout`: the choice itself, or "Other: <their words>".
// firestore.rules (validService / validMembership) allows it as an optional
// string of at most 200 characters.
(function () {
  var OPTIONS = [
    'Instagram',
    'Facebook',
    'Google search',
    'Nextdoor',
    'A friend, family member or neighbor',
    'An event',
    'My apartment community or real estate agent',
    'Other',
  ];

  function init() {
    var select = document.getElementById('heardAbout');
    var other = document.getElementById('heardAboutOther');
    if (!select) return;
    OPTIONS.forEach(function (label) {
      var opt = document.createElement('option');
      opt.value = label;
      opt.textContent = label;
      select.appendChild(opt);
    });
    if (other) {
      select.addEventListener('change', function () {
        other.style.display = select.value === 'Other' ? '' : 'none';
        if (select.value === 'Other') other.focus();
      });
    }
  }

  // Returns the answer to store, or null when nothing was chosen. Never
  // throws: this question must never block a request from going through.
  window.pclcReadHeardAbout = function () {
    var select = document.getElementById('heardAbout');
    if (!select || !select.value) return null;
    if (select.value !== 'Other') return select.value;
    var other = document.getElementById('heardAboutOther');
    var words = other ? other.value.trim() : '';
    return (words ? 'Other: ' + words : 'Other').slice(0, 200);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
