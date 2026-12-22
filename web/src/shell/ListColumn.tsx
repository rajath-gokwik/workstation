// The ~300px list column pages show on the left of their content (Notes).
import { useState, type ReactNode } from 'react';
import { headLabel } from './listHead.ts';
import './shell.css';

/** `action`: a small text button on the group's label row (e.g. Clear done). `folded`: closed until its label is clicked. */
export interface ListGroup { label: string; items: ReactNode[]; action?: { label: string; onClick: () => void }; folded?: boolean }

/** List column + content. Under 900px wide the list sits above the content (see shell.css). */
export function SplitPage({ list, children }: { list: ReactNode; children: ReactNode }) {
  return (
    <div className="oc-split">
      {list}
      <div className="oc-split-main">{children}</div>
    </div>
  );
}

/** The first group's label shares the header row with the "+ New …" button; empty groups are skipped. */
export function ListColumn({ label, groups, add, onAdd, add2, empty, footer }: {
  label: string; groups: ListGroup[]; add?: string; onAdd?: () => void; add2?: { label: string; onClick: () => void }; empty?: ReactNode; footer?: ReactNode;
}) {
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const toggle = (l: string) => setOpened((o) => { const n = new Set(o); if (n.has(l)) n.delete(l); else n.add(l); return n; });
  const shown = groups.filter((g) => g.items.length);
  const head = headLabel(label, groups, [add, add2?.label]);
  const headIsGroup = head === shown[0]?.label;
  return (
    <section className="oc-list" aria-label={label}>
      <div className="oc-list-inner">
        <div className="oc-list-head">
          <span className="label">{head}</span>
          {headIsGroup && shown[0]?.action && <GroupAction a={shown[0].action} />}
          {add2 && <button className="btn btn-ghost oc-list-add" onClick={add2.onClick}>+ {add2.label}</button>}
          {add && onAdd && <button className="btn oc-list-add" style={add2 ? { marginLeft: 6 } : undefined} onClick={onAdd}>+ {add}</button>}
        </div>
        {shown.map((g, i) => (
          <div key={g.label} style={{ display: 'contents' }}>
            {(i > 0 || !headIsGroup) && (g.folded
              ? <div className="label oc-list-group" role="button" tabIndex={0} style={{ cursor: 'pointer' }} aria-expanded={opened.has(g.label)} onClick={() => toggle(g.label)} onKeyDown={(e) => { if (e.key === 'Enter') toggle(g.label); }}>
                  {opened.has(g.label) ? '▾' : '▸'} {g.label} · {g.items.length}{opened.has(g.label) && g.action && <span onClick={(e) => e.stopPropagation()}><GroupAction a={g.action} /></span>}</div>
              : <div className="label oc-list-group">{g.label}{g.action && <GroupAction a={g.action} />}</div>)}
            {(!g.folded || (i === 0 && headIsGroup) || opened.has(g.label)) && g.items}
          </div>
        ))}
        {!shown.length && empty != null && <div className="oc-li-none">{empty}</div>}
        {footer}
      </div>
    </section>
  );
}

const GroupAction = ({ a }: { a: { label: string; onClick: () => void } }) => (
  <button className="oc-list-gact" onClick={a.onClick}>{a.label}</button>
);

/** One two-line row: a small meta line (dot, meta text, right text) over the title. `onDelete` adds a × on hover. */
export function ListItem({ href, active, dim, dot, meta, right, rightColor, title, tip, mono, onDelete, deleteLabel }: {
  href: string; active: boolean; dim?: boolean; dot?: string | null; meta: ReactNode; right?: ReactNode; rightColor?: string;
  title: string; tip?: string; mono?: boolean; onDelete?: () => void; deleteLabel?: string;
}) {
  const row = <Row {...{ href, active, dim, dot, meta, right, rightColor, title, tip, mono }} />;
  if (!onDelete) return row;
  return (
    <div className="oc-li-wrap">
      {row}
      <button className="icon-btn oc-li-del" aria-label={deleteLabel ?? `Delete ${title}`} title={deleteLabel ?? 'Delete'} onClick={onDelete}>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
  );
}

function Row({ href, active, dim, dot, meta, right, rightColor, title, tip, mono }: {
  href: string; active: boolean; dim?: boolean; dot?: string | null; meta: ReactNode; right?: ReactNode; rightColor?: string;
  title: string; tip?: string; mono?: boolean;
}) {
  return (
    <a href={href} className={'oc-li' + (active ? ' active' : '') + (dim ? ' dim' : '')} title={tip} aria-current={active ? 'page' : undefined}>
      <span className="oc-li-meta">
        {dot && <span className="dot" style={{ background: dot }} />}
        <span className={'m' + (mono ? ' mono' : '')}>{meta}</span>
        {right != null && <span className="r" style={{ color: rightColor }}>{right}</span>}
      </span>
      <span className="oc-li-title">{title}</span>
    </a>
  );
}
