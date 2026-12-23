// home-address.js — joins the street, unit, city, and ZIP boxes on the public
// request forms (service-request.html, membership-request.html) into the one
// `address` string everything else already reads: the portals, the emails, the
// calendar feed, and the Maps links.
//
//   window.formatHomeAddress('12 Oak St', '4', 'Wilmington', '28401')
//     -> "12 Oak St, Unit 4, Wilmington, NC 28401"
(function () {
  function clean(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().replace(/[\s,]+$/, '');
  }

  window.formatHomeAddress = function (street, unit, city, zip) {
    street = clean(street);
    unit = clean(unit);
    city = clean(city);
    zip = clean(zip);

    // "Wilmington, NC" typed or autofilled into the city box.
    city = city.replace(/,?\s+(?:NC|N\.C\.|North Carolina)$/i, '') || city;

    // Someone who typed the whole address into the street box still filled in
    // city and ZIP below it, so drop the repeat. Only an exact match on their
    // own city is removed, so "100 Wilmington Ave" is left alone.
    var escapedCity = city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var repeat = new RegExp('[,\\s]+' + escapedCity + ',?(?:\\s+(?:NC|N\\.C\\.|North Carolina))?,?(?:\\s+\\d{5}(?:-\\d{4})?)?(?:,?\\s+(?:USA|United States))?$', 'i');
    if (city) street = clean(street.replace(repeat, '')) || street;

    // A bare "4" or "2B" next to the street reads as part of it.
    if (/^#?\s*[a-z]?-?\d*[a-z]?$/i.test(unit)) unit = unit.replace(/^#\s*/, '');
    if (unit && /^[a-z]?-?\d*[a-z]?$/i.test(unit)) unit = 'Unit ' + unit.toUpperCase();

    // Only a North Carolina ZIP (27xxx, 28xxx) gets "NC", so an out-of-state
    // address isn't saved as something it isn't.
    var state = /^2[78]/.test(zip) ? 'NC ' : '';
    return [street, unit, city, state + zip].filter(Boolean).join(', ');
  };
})();
