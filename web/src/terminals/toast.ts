// One short-lived message at the bottom of the page (copied, errors from actions).
let el: HTMLDivElement | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

export function toast(text: string, tone: 'info' | 'danger' = 'info'): void {
  el?.remove();
  if (timer) clearTimeout(timer);
  el = document.createElement('div');
  el.className = 'oc-toast';
  el.setAttribute('role', tone === 'danger' ? 'alert' : 'status');
  el.textContent = text;
  if (tone === 'danger') el.style.color = '#F59A9A';
  document.body.appendChild(el);
  const mine = el;
  timer = setTimeout(() => { mine.remove(); if (el === mine) el = null; }, tone === 'danger' ? 6000 : 2600);
}
