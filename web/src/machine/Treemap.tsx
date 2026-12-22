// Memory as a treemap: one block per app, sized by memory; Quit on a block (1 GB or more, behind the page's confirm).
// Layout: split the list where the weight halves, across the longer side, until one item is left.

export interface Block { key: string; label: string; mb: number; quit?: () => void; href?: string; tone: string }
interface Box { b: Block; x: number; y: number; w: number; h: number }

export function layout(blocks: Block[], x = 0, y = 0, w = 100, h = 100): Box[] {
  if (!blocks.length) return [];
  if (blocks.length === 1) return [{ b: blocks[0], x, y, w, h }];
  const total = blocks.reduce((n, b) => n + b.mb, 0);
  let i = 0, acc = 0;
  while (i < blocks.length - 1 && acc + blocks[i].mb <= total / 2) acc += blocks[i++].mb;
  if (i === 0) { acc = blocks[0].mb; i = 1; }
  const f = acc / total;
  return w >= h
    ? [...layout(blocks.slice(0, i), x, y, w * f, h), ...layout(blocks.slice(i), x + w * f, y, w * (1 - f), h)]
    : [...layout(blocks.slice(0, i), x, y, w, h * f), ...layout(blocks.slice(i), x, y + h * f, w, h * (1 - f))];
}

const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);

export function Treemap({ blocks }: { blocks: Block[] }) {
  return (
    <div className="treemap" role="list" aria-label="Memory by app">
      {layout(blocks.filter((b) => b.mb > 0).sort((a, b) => b.mb - a.mb)).map(({ b, x, y, w, h }) => (
        <div key={b.key} role="listitem" className="tm-block" title={`${b.label}: ${gb(b.mb)}`} style={{ left: `${x}%`, top: `${y}%`, width: `${w}%`, height: `${h}%` }}>
          <div className="tm-in" style={{ background: b.tone }}>
            {b.href ? <a href={b.href} className="tm-name">{b.label}</a> : <span className="tm-name">{b.label}</span>}
            <span className="tm-mb">{gb(b.mb)}</span>
            {b.quit && <button className="tm-quit" onClick={b.quit} aria-label={`Quit ${b.label}`}>Quit</button>}
          </div>
        </div>
      ))}
    </div>
  );
}
