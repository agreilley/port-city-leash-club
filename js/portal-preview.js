// Admin "Preview Member Portal" support shared by the portal pages that can
// be previewed (PREVIEW_PAGES). admin/dashboard.html opens
// portal-dashboard.html?memberId=<id> in an iframe; from there the admin can
// move between the previewable pages, each opened with the same ?memberId=.
//
// How it works (same approach portal-dashboard.html has always used, see its
// ADMIN PREVIEW MODE comment): the member pages sign in on a named
// 'member-app' Firebase app, while the admin is signed in on the DEFAULT app.
// resolveAdminPreview() opens the default app, reads the admin's own existing
// session, and confirms admins/{uid} exists. Only then does a page switch to
// preview mode and read the member's data with the ADMIN's Firestore and
// Functions instances. ?memberId= alone never does anything — every other
// outcome returns null and the page falls back to its normal sign-in guard.
//
// READ-ONLY IS ON THE PAGE, NOT THE RULES: firestore.rules lets an admin
// write any member doc, so a previewing page must never run a write.
// lockPageForPreview() disables every control and swallows every click in
// .main-content, and each page's write handlers also return early when in
// preview mode, as a second guard.
import { initializeApp, getApps } from 'https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js';
import { getAuth, initializeAuth, browserLocalPersistence, browserSessionPersistence, inMemoryPersistence, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js';
import { getFirestore, doc, getDoc } from 'https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js';
import { getFunctions } from 'https://www.gstatic.com/firebasejs/10.7.1/firebase-functions.js';

export const PREVIEW_PAGES = ['portal-dashboard.html', 'portal-pet-profile.html', 'portal-walk-history.html', 'portal-extras.html', 'portal-referrals.html', 'portal-account.html'];
export const previewMemberId = new URLSearchParams(location.search).get('memberId');

// { memberId, db, functions } bound to the verified admin's own session, or
// null (no ?memberId=, nobody signed in on the default app, not an admin,
// or any error — fail closed).
export async function resolveAdminPreview(firebaseConfig) {
  if (!previewMemberId) return null;
  try {
    const defaultApp = getApps().find(a => a.name === '[DEFAULT]') || initializeApp(firebaseConfig);
    // MUST match admin/dashboard.html's persistence exactly — with plain
    // getAuth() Firebase moves the admin's session into IndexedDB and signs
    // admin/dashboard.html out (see portal-dashboard.html getDefaultAuth).
    let auth;
    try {
      auth = initializeAuth(defaultApp, { persistence: [browserLocalPersistence, browserSessionPersistence, inMemoryPersistence] });
    } catch (e) {
      auth = getAuth(defaultApp); // already initialized on this page
    }
    const user = await new Promise((resolve) => {
      const unsubscribe = onAuthStateChanged(auth, (u) => { unsubscribe(); resolve(u); });
    });
    if (!user) return null;
    const db = getFirestore(defaultApp);
    const adminSnap = await getDoc(doc(db, 'admins', user.uid));
    if (!adminSnap.exists()) return null;
    return { memberId: previewMemberId, db, functions: getFunctions(defaultApp) };
  } catch (e) {
    console.error('admin preview verification failed:', e.message);
    return null;
  }
}

function pageOf(href) {
  try { return new URL(href, location.href).pathname.split('/').pop().replace(/\.html$/, '') + '.html'; }
  catch (e) { return ''; }
}

// Banner + nav. Nav links to other previewable pages keep ?memberId= so the
// admin stays in preview; every other nav item (and Log Out) is disabled,
// since those pages would open as the admin, not the member.
export function applyPreviewNav(memberId, memberName) {
  let banner = document.getElementById('previewBanner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'previewBanner';
    banner.style.cssText = 'background:#D4A843;color:#0D1B2A;padding:10px 16px;border-radius:8px;margin-bottom:20px;font-size:13px;font-weight:600;text-align:center;letter-spacing:0.01em;';
    document.querySelector('.main-content')?.prepend(banner);
  }
  banner.textContent = `Admin preview — ${memberName || memberId} (read-only)`;
  banner.style.display = '';

  document.querySelectorAll('.sidebar-nav .nav-item, .pn-drawer .pn-item').forEach(el => {
    const href = el.getAttribute('href');
    if (href && PREVIEW_PAGES.includes(pageOf(href))) {
      el.setAttribute('href', `${pageOf(href)}?memberId=${encodeURIComponent(memberId)}`);
      return;
    }
    el.style.pointerEvents = 'none';
    el.style.opacity = '0.5';
    el.setAttribute('aria-disabled', 'true');
    el.removeAttribute('href');
    if (el.tagName === 'BUTTON') el.setAttribute('disabled', '');
    el.addEventListener('click', e => e.preventDefault());
  });
  document.querySelectorAll('.btn-signout').forEach(el => el.setAttribute('disabled', ''));
}

// Nothing in the main content can be typed into or clicked. Capture phase,
// so it runs before any inline onclick, including buttons rendered after
// this call. allow: a selector for view-only controls that must keep
// working (e.g. Care History's month filters) — never anything that saves.
export function lockPageForPreview({ allow = '' } = {}) {
  const main = document.querySelector('.main-content');
  if (!main) return;
  const allowed = (el) => !!allow && !!el.closest?.(allow);
  const disableAll = () => main.querySelectorAll('button, input, select, textarea').forEach(el => { if (!allowed(el)) el.disabled = true; });
  disableAll();
  new MutationObserver(disableAll).observe(main, { childList: true, subtree: true });
  const block = (e) => {
    if (!main.contains(e.target) || allowed(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  ['click', 'submit', 'keydown'].forEach(type => document.addEventListener(type, block, true));
}
