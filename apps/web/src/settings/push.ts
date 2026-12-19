// Web push on this browser (E12-T3): permission, the PushSubscription from
// the service worker (public/sw.js) and storing it through the API. The
// application server key is the API's VAPID_PUBLIC_KEY. Sending is not built
// yet (apps/worker/src/notify/seams.ts PushSender); the subscription is
// stored so it is ready when it is.
//
// The service worker is registered only in production builds (main.tsx), so
// in the dev server subscribing waits for a worker that never comes: test
// push with `vite build && vite preview`. iOS delivers push only to an
// installed PWA.

import { removePushSubscription, savePushSubscription } from './api';

export class PushDeniedError extends Error {
  constructor() {
    super('notification permission denied');
  }
}

export const pushSupported = (): boolean => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// A base64url VAPID key as the bytes pushManager.subscribe wants.
export function vapidKeyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export async function subscribePush(publicKey: string): Promise<void> {
  if ((await Notification.requestPermission()) !== 'granted') throw new PushDeniedError();
  const registration = await navigator.serviceWorker.ready;
  const subscription =
    (await registration.pushManager.getSubscription()) ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes(publicKey) }));
  await savePushSubscription(subscription.toJSON());
}

export async function unsubscribePush(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await removePushSubscription(subscription.endpoint);
  await subscription.unsubscribe();
}
