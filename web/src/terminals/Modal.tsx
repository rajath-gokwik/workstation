import { useEffect, useRef, type ReactNode } from 'react';

/** Centered dialog over a dimmed page. Escape or a click outside closes it; focus returns to where it was. */
/** `keepFocus.current = true` before closing skips returning focus (the dialog navigated somewhere new). */
export function Modal({ title, subtitle, onClose, children, width = 520, keepFocus }: { title: string; subtitle?: ReactNode; onClose: () => void; children: ReactNode; width?: number; keepFocus?: { current: boolean } }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const keep = useRef(keepFocus);
  keep.current = keepFocus;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); close.current(); }
      if (e.key === 'Tab' && ref.current) {
        // Keep Tab inside the dialog.
        const f = [...ref.current.querySelectorAll<HTMLElement>('button,input,textarea,select,[tabindex]:not([tabindex="-1"])')].filter((x) => !x.hasAttribute('disabled'));
        if (!f.length) return;
        const [first, last] = [f[0], f[f.length - 1]];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', onKey, true);
    if (!ref.current?.contains(document.activeElement)) (ref.current?.querySelector<HTMLElement>('[data-autofocus]') ?? ref.current?.querySelector<HTMLElement>('input,textarea'))?.focus();
    return () => { window.removeEventListener('keydown', onKey, true); if (!keep.current?.current) before?.focus?.(); };
  }, []);
  return (
    <div onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(5,5,7,.62)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '10vh 16px 24px', boxSizing: 'border-box', overflowY: 'auto', animation: 'oc-fade .12s ease-out' }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title} className="card"
        style={{ width: '100%', maxWidth: width, padding: 24, display: 'flex', flexDirection: 'column', gap: 20, boxSizing: 'border-box', boxShadow: 'inset 0 1px 0 rgba(255,255,255,.04), 0 24px 64px -16px rgba(0,0,0,.9)' }}>
        <header style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <h2 style={{ margin: 0, fontSize: 16, lineHeight: '24px', fontWeight: 600, letterSpacing: '-.012em' }}>{title}</h2>
            <button className="icon-btn" aria-label="Close" onClick={onClose} style={{ marginLeft: 'auto' }}>
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          </div>
          {subtitle && <p style={{ margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--t3)' }}>{subtitle}</p>}
        </header>
        {children}
      </div>
    </div>
  );
}

/** Label + control stacked, as in the mockup's forms. */
export function Field({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <label htmlFor={htmlFor} className="label">{label}</label>
      {children}
      {hint && <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--t3)' }}>{hint}</div>}
    </div>
  );
}
