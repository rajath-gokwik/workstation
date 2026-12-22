// Installed as an app (Chrome › Install Workstation): the Dock icon shows how many things need you, and a new one
// raises a Mac notification while the window is in the background. In a normal tab both stay quiet.
import { useEffect, useRef } from 'react';
import type { HomeRow } from '../home/HomePage.tsx';

const installed = () => matchMedia('(display-mode: standalone)').matches;

export function registerApp(): void {
  if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});
  // Chrome only lets a click ask for notification permission: the first click in the app asks once.
  if (installed() && 'Notification' in window && Notification.permission === 'default') {
    window.addEventListener('click', () => void Notification.requestPermission(), { once: true });
  }
}

export function useAppBadge(rows: HomeRow[] | undefined): void {
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!rows || !installed()) return;
    void navigator.setAppBadge?.(rows.length).catch(() => {});
    const keys = new Set(rows.map((r) => r.key));
    if (seen.current && document.hidden && Notification.permission === 'granted') {
      for (const r of rows.filter((x) => !seen.current!.has(x.key))) {
        const n = new Notification(r.title, { body: r.sub ?? undefined, tag: r.key });
        n.onclick = () => { window.focus(); location.hash = r.href.replace(/^#/, ''); };
      }
    }
    seen.current = keys;
  }, [rows]);
}
