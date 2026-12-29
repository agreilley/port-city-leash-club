// Shows admin phone notifications and opens admin when one is tapped. The
// messages come from "Admin phone notifications" in functions/index.js.
//
// Deliberately has no fetch handler: it never saves copies of pages, so the
// admin app always loads the current version.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let msg = {};
  try { msg = event.data ? event.data.json() : {}; } catch { /* show the fallback */ }
  // Always show something: iPhones cancel the subscription of an app that
  // receives a push without showing a notification.
  event.waitUntil(self.registration.showNotification(msg.title || 'Port City Leash Club', {
    body: msg.body || 'Open admin to see what’s new.',
    icon: '/images/admin-icon-192.png',
    tag: msg.tag || undefined,
    data: { url: msg.url || '/admin/dashboard' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/admin/dashboard', self.location.origin);
  event.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .find((c) => /^\/admin\/dashboard(\.html)?$/.test(new URL(c.url).pathname));
    if (!open) return self.clients.openWindow(url.href);
    // Already open: switch views in place, so nothing half-typed is lost.
    open.postMessage({ type: 'open-view', view: url.hash.slice(1) });
    return open.focus();
  })());
});
