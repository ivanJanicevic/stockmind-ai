// PWA install prompt (E12-T1). Chrome on Android fires beforeinstallprompt
// once, often before any page has mounted, so the event is captured when this
// module loads and kept until a page offers the install button. iOS Safari
// has no such event: there the page shows the "Share → Add to Home Screen"
// hint instead. An app already running installed (standalone) offers neither.

import { useEffect, useState } from 'react';

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

let deferred: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault(); // we show our own button
    deferred = event as InstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    notify();
  });
}

const standalone = () =>
  (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

const iosSafari = () => /iPad|iPhone|iPod/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent);

export type Install = { kind: 'prompt'; install: () => Promise<void> } | { kind: 'ios' } | { kind: 'none' };

export function useInstall(): Install {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  if (standalone()) return { kind: 'none' };
  if (deferred) {
    const event = deferred;
    return {
      kind: 'prompt',
      install: async () => {
        await event.prompt();
        await event.userChoice;
        deferred = null; // the event can be used only once
        notify();
      },
    };
  }
  return iosSafari() ? { kind: 'ios' } : { kind: 'none' };
}
