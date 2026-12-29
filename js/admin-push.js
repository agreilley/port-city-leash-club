// Turning admin phone notifications on and off for THIS device. Used by the
// Phone Notifications window in admin/dashboard.html; the server side is
// adminPushSettings in functions/index.js.
//
// iPhones only allow this from the app saved to the Home Screen, never from a
// Safari tab, so deviceState() tells those two apart.

const FLAG = 'pclc-admin-push'; // '1' once turned on here, so a dropped setup can be repaired

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const remember = (on) => { try { on ? localStorage.setItem(FLAG, '1') : localStorage.removeItem(FLAG); } catch { /* private mode */ } };
const remembered = () => { try { return localStorage.getItem(FLAG) === '1'; } catch { return false; } };

const register = () => navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/', updateViaCache: 'none' });

async function currentSubscription() {
  const reg = await navigator.serviceWorker.getRegistration('/admin/');
  return reg ? reg.pushManager.getSubscription() : null;
}

const toBytes = (b64url) => Uint8Array.from(
  atob(b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=')),
  (c) => c.charCodeAt(0),
);
const sameKey = (buf, bytes) => !buf || (buf.byteLength === bytes.length && new Uint8Array(buf).every((b, i) => b === bytes[i]));

// Resolves once this registration's worker is running; subscribing before
// that fails.
async function activeRegistration() {
  const reg = await register();
  if (reg.active) return reg;
  const worker = reg.installing || reg.waiting;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('This took too long. Please try again.')), 15000);
    worker.addEventListener('statechange', () => {
      if (worker.state === 'activated') { clearTimeout(timer); resolve(); }
      if (worker.state === 'redundant') { clearTimeout(timer); reject(new Error('Setup was interrupted. Please try again.')); }
    });
  });
  return reg;
}

async function subscribeAndSave(call) {
  const [{ publicKey }, reg] = await Promise.all([call({ action: 'key' }), activeRegistration()]);
  const key = toBytes(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options?.applicationServerKey, key)) { await sub.unsubscribe(); sub = null; }
  sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await call({ action: 'subscribe', subscription: sub.toJSON() });
  remember(true);
}

// 'needs-install' | 'unsupported' | 'blocked' | 'on' | 'off'
export async function deviceState() {
  if (isIos() && !isInstalled()) return 'needs-install';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return Notification.permission === 'granted' && remembered() && await currentSubscription() ? 'on' : 'off';
}

// call = the adminPushSettings function. Must run straight from a tap: phones
// ignore a permission request that doesn't.
export async function turnOn(call) {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return false;
  await subscribeAndSave(call);
  return true;
}

export async function turnOff(call) {
  const sub = await currentSubscription();
  if (sub) {
    // Server first: if that fails, this device still shows as on and can retry.
    await call({ action: 'unsubscribe', endpoint: sub.endpoint });
    await sub.unsubscribe();
  }
  remember(false);
}

export async function sendTest(call) {
  const sub = await currentSubscription();
  if (!sub) throw new Error('This device isn’t set up for notifications. Turn them on again.');
  await call({ action: 'test', endpoint: sub.endpoint });
}

// On each load: phones sometimes replace or drop a subscription on their own,
// which would otherwise stop notifications without a word.
export async function keepAlive(call) {
  if (!remembered() || !('serviceWorker' in navigator) || !('PushManager' in window)) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  await subscribeAndSave(call);
}
