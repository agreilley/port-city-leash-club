// Turns a street address into a link that opens it in a maps app. Shared by
// the admin and walker dashboards.
//
// iPhone, iPad, and Mac default to Apple Maps and can switch to Google Maps
// (mountMapChoice, on the walker Overview). The choice is saved on the device,
// not the account, since it depends on which apps that device has. Everything
// else always gets Google Maps, with no choice shown.
//
// Both are ordinary https links, so a device without the app opens the map
// in the browser instead.

const isApple = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
const CHOICE_KEY = 'pclcMapApp';

// Storage can be blocked (private browsing); the choice then lasts until the
// page is reloaded.
let choice = null;
try { choice = localStorage.getItem(CHOICE_KEY); } catch { /* use the default */ }

const useApple = () => isApple && choice !== 'google';

const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function mapUrl(address) {
  const q = encodeURIComponent(String(address).replace(/\s+/g, ' ').trim());
  return useApple()
    ? `https://maps.apple.com/?q=${q}`
    : `https://www.google.com/maps/search/?api=1&query=${q}`;
}

// Returns escaped, ready-to-insert HTML, or '' when there's no address so
// callers can fall back to their own dash. stopPropagation because several
// of these sit inside cards that open something else when clicked.
export function addressLinkHtml(address) {
  if (!String(address ?? '').trim()) return '';
  return `<a href="${esc(mapUrl(address))}" data-map-address="${esc(address)}" target="_blank" rel="noopener noreferrer" title="Open in Maps" onclick="event.stopPropagation()" style="color:inherit;text-decoration:underline;text-underline-offset:2px;">${esc(address)}</a>`;
}

// Fills el with the Apple/Google picker. Leaves it empty on non-Apple devices.
export function mountMapChoice(el) {
  if (!el || !isApple) return;
  el.innerHTML = `<label style="display:flex;align-items:center;gap:8px;margin-bottom:12px;font-size:13px;color:var(--text-light);">Open addresses in
    <select style="padding:6px 8px;border:1px solid #ddd;border-radius:6px;background:white;color:var(--navy);font-family:inherit;font-size:13px;">
      <option value="apple">Apple Maps</option>
      <option value="google">Google Maps</option>
    </select></label>`;
  const select = el.querySelector('select');
  select.value = useApple() ? 'apple' : 'google';
  select.addEventListener('change', () => {
    choice = select.value;
    try { localStorage.setItem(CHOICE_KEY, choice); } catch { /* lasts until reload */ }
    // Links already on the page were built with the old choice.
    document.querySelectorAll('a[data-map-address]').forEach(a => { a.href = mapUrl(a.dataset.mapAddress); });
  });
}
