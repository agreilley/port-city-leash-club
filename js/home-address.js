// home-address.js — the street, unit, city, and ZIP boxes used wherever a home
// address is typed: the public request forms, the client portal
// (portal-account.html, portal-pet-profile.html), and the admin Add Member and
// Add Meet & Greet forms. They're joined into the one `address` string
// everything else already reads: the portals, the emails, the calendar feed,
// and the Maps links.
//
//   formatHomeAddress('12 Oak St', '4', 'Wilmington', '28401')
//     -> "12 Oak St, Unit 4, Wilmington, NC 28401"
//   parseHomeAddress(thatString)          -> the four parts again
//   fillHomeAddress(prefix, address)      -> puts them in the boxes
//   readHomeAddress(prefix, { strict })   -> { address, error, field }
//
// fill/read look for inputs named `${prefix}-street`, -unit, -city, and -zip.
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
    // address isn't saved as something it isn't. The admin forms allow no ZIP;
    // those are local, so they get "NC" too.
    var state = /^2[78]/.test(zip) || (!zip && city && !/,/.test(city)) ? 'NC' : '';
    return [street, unit, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  };

  // For older addresses typed in one box with no comma before the city.
  var LOCAL_CITIES = /^(.*\d.*[a-z].*?)[,\s]+(Wilmington|Leland|Hampstead|Wrightsville Beach|Carolina Beach|Kure Beach|Castle Hayne|Belville|Southport|Surf City|Topsail Beach|Rocky Point|Burgaw)$/i;

  // Best effort. Whatever can't be placed stays in the street box, so nothing
  // the client typed is ever dropped.
  window.parseHomeAddress = function (address) {
    var rest = clean(address).replace(/,?\s+(?:USA|United States)$/i, '');
    var out = { street: '', unit: '', city: '', zip: '' };
    // Needs something before it, so a 5-digit house number isn't taken as a ZIP.
    var zip = rest.match(/^(.*[a-z].*?)[,\s]+(\d{5}(?:-\d{4})?)$/i);
    if (zip) { rest = clean(zip[1]); out.zip = zip[2]; }
    rest = clean(rest.replace(/[,\s]+(?:NC|N\.C\.|North Carolina)$/i, ''));

    var parts = rest.split(',').map(clean).filter(Boolean);
    var last = parts[parts.length - 1] || '';
    if (parts.length > 1 && !/\d/.test(last) && !/^(?:apt|unit|suite|ste|building|bldg|floor)\b/i.test(last)) {
      out.city = parts.pop();
      // "New York, NY": keep an out-of-state abbreviation with its city.
      if (/^[A-Z]{2}$/.test(out.city) && parts.length > 1) out.city = parts.pop() + ', ' + out.city;
    } else {
      var local = last.match(LOCAL_CITIES);
      if (local) { parts[parts.length - 1] = clean(local[1]); out.city = local[2]; }
    }
    // "12 Oak St, Apt 4" splits; "Landfall, 12 Oak St" stays together.
    if (parts.length > 1 && /\d/.test(parts[0])) {
      out.street = parts[0];
      out.unit = parts.slice(1).join(', ');
    } else {
      out.street = parts.join(', ');
    }
    return out;
  };

  var KEYS = ['street', 'unit', 'city', 'zip'];
  var filled = {}; // prefix -> { address, values } as last put in the boxes

  function box(prefix, key) { return document.getElementById(prefix + '-' + key); }

  window.fillHomeAddress = function (prefix, address) {
    var parts = window.parseHomeAddress(address);
    KEYS.forEach(function (key) { box(prefix, key).value = parts[key]; });
    filled[prefix] = { address: String(address || ''), values: KEYS.map(function (key) { return box(prefix, key).value; }) };
  };

  // Untouched boxes hand back the saved address exactly as it was, with no
  // checks: someone updating their phone number shouldn't have their address
  // reworded, or be stopped because an old one has no ZIP. Once a box changes,
  // the whole address has to be complete. strict (the client portal) also asks
  // for a house number and ZIP; the admin forms only need street and city.
  window.readHomeAddress = function (prefix, options) {
    var strict = !!(options && options.strict);
    var values = KEYS.map(function (key) { return box(prefix, key).value.trim(); });
    var was = filled[prefix];
    if (was && values.every(function (v, i) { return v === was.values[i].trim(); })) return { address: was.address, error: '', field: null };
    var street = values[0], city = values[2], zip = values[3];
    var bad = strict && !(/\d/.test(street) && /[a-z]/i.test(street)) ? ['street', 'Please enter your street address, including the house number.']
      : !street ? ['street', 'Please enter the street address.']
      : !/[a-z]/i.test(city) ? ['city', strict ? 'Please enter your city.' : 'Please enter the city.']
      : (strict || zip) && !/^\d{5}(-\d{4})?$/.test(zip) ? ['zip', 'Please enter a 5-digit ZIP code.']
      : null;
    if (bad) return { address: '', error: bad[1], field: box(prefix, bad[0]) };
    return { address: window.formatHomeAddress.apply(null, values), error: '', field: null };
  };
})();
