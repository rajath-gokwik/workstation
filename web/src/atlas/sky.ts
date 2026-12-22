// Atlas sky: You at the centre, a thread to every topic star (brighter and carrying sparks when the topic was busy this
// week), the crew orbiting you (a member travels the thread when it changes a topic). Focused, it shrinks to a strip of
// all topics above the list. Narrow screens get a stacked column. Plain canvas 2D; the page passes state in.
import type { Area, Crew, Item } from './types.ts';

export const COL: Record<Area, string> = { work: '#8E95FF', skills: '#4FC1C6', memory: '#FF8FA3', data: '#6FA8FF', tools: '#C9A0FF', keys: '#D5D5DC' };
export interface SkyTopic { id: string; name: string; sh: string; sum: string; dates: number[]; items: Item[] }
export interface SkyState { topics: SkyTopic[]; crew: Crew[]; known: number; ask: number; open: string | null }
export interface Sky { set(s: SkyState): void; replay(): Promise<void>; trip(crew: string, topic: string): Promise<void>; zoomTo(topic: string): void; destroy(): void }

interface Pos { px: number; py: number; cx: number; cy: number; ping: number; hit: { x0: number; x1: number; y0: number; y1: number } | null }
interface Orb { x: number; y: number; trip: { topic: string; t0: number } | null }

const F = '-apple-system,BlinkMacSystemFont,Inter,sans-serif';
const DAY = 864e5;
const ORX = 104, ORY = 56; // the crew's ring around You
const SLOTS = [178, -42, -128, 10, 120, 60, -90];
const short = (s: string, m: number) => (s.length > m ? s.slice(0, m - 1).trimEnd() + '…' : s);

export function createSky(canvas: HTMLCanvasElement, wrap: HTMLElement, onFocus: (topic: string) => void): Sky {
  const sx = canvas.getContext('2d')!;
  const reduce = matchMedia('(prefers-reduced-motion:reduce)').matches;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, reduce ? 0 : ms));
  let S: SkyState = { topics: [], crew: [], known: 0, ask: 0, open: null };
  let SW = 0, SH = 0, skyT = 1, raf = 0, alive = true;
  const T1 = () => Date.now(), T0 = () => Date.now() - 30 * DAY;
  const pos = new Map<string, Pos>(), orbs = new Map<string, Orb>();
  let hoverT: string | null = null, crewHover: string | null = null;
  let zoom: { t0: number; id: string } | null = null;
  let sparks: { id: string; t0: number; out: boolean }[] = [], lastSpark = 0;
  const bgs = Array.from({ length: 90 }, () => [Math.random(), Math.random(), Math.random() * 0.9 + 0.2]);
  const P = (id: string) => { let p = pos.get(id); if (!p) { p = { px: 0, py: 0, cx: 0, cy: 0, ping: 0, hit: null }; pos.set(id, p); } return p; };
  const O = (id: string) => { let o = orbs.get(id); if (!o) { o = { x: 0, y: 0, trip: null }; orbs.set(id, o); } return o; };

  const narrowH = () => 60 + S.topics.length * 86;
  const size = () => {
    const narrow = wrap.getBoundingClientRect().width < 600;
    wrap.style.height = narrow && !S.open ? `${narrowH()}px` : '';
    const b = wrap.getBoundingClientRect(), d = devicePixelRatio || 1;
    SW = b.width; SH = b.height; canvas.width = SW * d; canvas.height = SH * d; sx.setTransform(d, 0, 0, d, 0, 0);
  };
  const ro = new ResizeObserver(size); ro.observe(wrap);

  const nowT = () => (skyT < 1 ? T0() + skyT * (T1() - T0()) : T1());
  const countAt = (t: SkyTopic) => (skyT >= 1 ? t.dates.length : t.dates.filter((d) => d <= nowT()).length);
  const week = (t: SkyTopic) => t.dates.filter((d) => T1() - d < 7 * DAY).length;
  const ago = (d: number) => { const n = Math.round((nowT() - d) / DAY); return n <= 0 ? 'today' : n === 1 ? 'yesterday' : `${n} d ago`; };
  const rad = (t: SkyTopic, strip: boolean) => { const c = countAt(t); return c ? (strip ? 4 + Math.sqrt(c) * 1.1 : SW < 600 ? 4 + Math.sqrt(c) * 1.6 : 5 + Math.sqrt(c) * 2.5) : 0; };
  const cX = () => SW / 2, cY = () => SH * 0.46;
  // Where each topic sits: its slot on the ring, then a few passes that push overlapping star+label boxes (and You)
  // apart and keep them inside the sky (PM #41). Uses the final sizes, so the layout holds still during Replay and hover.
  let laid: { key: string; at: Map<string, { x: number; y: number }> } = { key: '', at: new Map() };
  const layout = () => {
    const key = `${SW}x${SH}:${S.topics.map((t) => `${t.id}${t.dates.length}`).join(',')}`;
    if (laid.key === key) return laid.at;
    const R = (t: SkyTopic) => 5 + Math.sqrt(t.dates.length) * 2.5;
    const box = S.topics.map((t, i) => {
      const A = (ang(i) * Math.PI) / 180, above = ang(i) < -60 && ang(i) > -120, r = R(t);
      sx.font = `600 15px ${F}`; const nw = sx.measureText(t.name).width; sx.font = `12px ${F}`;
      const w = Math.max(nw, sx.measureText(`${t.dates.length} sessions · ${t.items.length} facts · 30 d ago`).width, 2 * r) + 20;
      return { id: t.id, x: cX() + Math.cos(A) * Math.min(SW / 2 - 140, 330), y: cY() + Math.sin(A) * (SH * 0.5 - 70), w, up: above ? r + 58 : r + 4, down: above ? r + 4 : r + 50 };
    });
    const you = { x: cX(), y: cY(), w: 2 * ORX + 160, up: ORY + 16, down: ORY + 16 }; // You, the crew's ring and their names
    const hit = (a: typeof you, b: typeof you) => {
      const ox = (a.w + b.w) / 2 - Math.abs(a.x - b.x), oy = Math.min(a.y + a.down, b.y + b.down) - Math.max(a.y - a.up, b.y - b.up);
      return ox > 0 && oy > 0 ? { ox, oy } : null;
    };
    for (let k = 0; k < 60; k++) {
      let moved = false;
      for (let i = 0; i < box.length; i++) {
        for (const b of [you, ...box.slice(i + 1)]) {
          const a = box[i], h = hit(a, b); if (!h) continue; moved = true;
          const fix = b === you, sxn = a.x < b.x ? -1 : 1, syn = a.y < b.y ? -1 : 1;
          // Sideways first: the sky is wide, and a push up or down at the edge gets clamped back.
          if (h.ox < h.oy * 1.6) { const d = h.ox / (fix ? 1 : 2) + 1; a.x += sxn * d; if (!fix) b.x -= sxn * d; }
          else { const d = h.oy / (fix ? 1 : 2) + 1; a.y += syn * d; if (!fix) b.y -= syn * d; }
        }
      }
      for (const a of box) { a.x = Math.min(SW - a.w / 2 - 6, Math.max(a.w / 2 + 6, a.x)); a.y = Math.min(SH - 44 - a.down, Math.max(a.up + 6, a.y)); }
      if (!moved) break;
    }
    laid = { key, at: new Map(box.map((b) => [b.id, { x: b.x, y: b.y }])) };
    return laid.at;
  };
  const ang = (i: number) => (S.topics.length <= SLOTS.length ? SLOTS[i] : 180 + (i * 360) / S.topics.length);

  const drawCrew = (now: number) => {
    // The crew circle You on their own ring; the layout keeps every topic and label outside it (PM #41).
    const ux = cX(), uy = cY();
    sx.strokeStyle = 'rgba(255,255,255,.06)'; sx.setLineDash([2, 5]); sx.lineWidth = 1; sx.beginPath(); sx.ellipse(ux, uy, ORX, ORY, 0, 0, 6.283); sx.stroke(); sx.setLineDash([]);
    S.crew.forEach((c, i) => {
      const o = O(c.id), a = -Math.PI / 2 + (i * 2 * Math.PI) / S.crew.length + (reduce ? 0 : now / 70000);
      const ox = ux + Math.cos(a) * ORX, oy = uy + Math.sin(a) * ORY; let x = ox, y = oy;
      const prop = !c.running;
      if (o.trip) {
        const st = P(o.trip.topic), e = (now - o.trip.t0) / 1100, p = e < 1 ? e * e * (3 - 2 * e) : Math.max(0, 1 - (e - 1.8) / 0.9), k = Math.min(1, Math.max(0, p));
        x = ox + (st.px - ox) * k; y = oy + (st.py - 26 - oy) * k;
        sx.strokeStyle = 'rgba(184,188,255,.35)'; sx.setLineDash([3, 4]); sx.beginPath(); sx.moveTo(ox, oy); sx.lineTo(x, y); sx.stroke(); sx.setLineDash([]);
      }
      o.x = x; o.y = y; const on = crewHover === c.id || !!o.trip, r = on ? 12 : 10;
      if (on) { const g = sx.createRadialGradient(x, y, 0, x, y, 26); g.addColorStop(0, prop ? 'rgba(142,149,255,.45)' : 'rgba(91,212,154,.35)'); g.addColorStop(1, 'rgba(0,0,0,0)'); sx.fillStyle = g; sx.beginPath(); sx.arc(x, y, 26, 0, 6.283); sx.fill(); }
      sx.fillStyle = prop ? '#0d0d14' : '#22222E'; sx.strokeStyle = prop ? '#8E95FF' : on ? '#fff' : '#5c5c6c'; sx.lineWidth = 1.3; if (prop) sx.setLineDash([3, 2.5]);
      sx.beginPath(); sx.arc(x, y, r, 0, 6.283); sx.fill(); sx.stroke(); sx.setLineDash([]);
      sx.font = `700 10.5px ${F}`; sx.fillStyle = prop ? '#B8BCFF' : '#F2F2F4'; sx.textAlign = 'center'; sx.textBaseline = 'middle'; sx.fillText(c.ini, x, y + 0.5);
      if (!prop) { sx.fillStyle = '#5BD49A'; sx.beginPath(); sx.arc(x + r * 0.72, y + r * 0.72, 2.6, 0, 6.283); sx.fill(); }
      if (!o.trip) { // the name sits on the outer side of the badge, never over You's ring
        const out = x < ux, lx = out ? x - r - 5 : x + r + 5;
        sx.textAlign = out ? 'right' : 'left'; sx.font = `${on ? 600 : 500} 10.5px ${F}`; sx.fillStyle = on ? '#F2F2F4' : '#7c7c88'; sx.lineWidth = 3; sx.strokeStyle = 'rgba(9,9,11,.55)'; sx.strokeText(c.name, lx, y); sx.fillText(c.name, lx, y);
      }
    });
  };
  // A crew member's card on hover: drawn last, above every topic.
  const crewTip = () => {
    const ux = cX();
    const c = S.crew.find((x) => x.id === crewHover), o = c && O(c.id);
    if (c && o && !o.trip) {
      sx.font = `12px ${F}`; const w = Math.max(200, sx.measureText(c.line).width + 24), bx = o.x < ux ? Math.max(8, o.x - w - 22) : Math.min(SW - w - 8, o.x + 22), by = o.y - 25;
      sx.fillStyle = 'rgba(14,14,17,.96)'; sx.strokeStyle = 'rgba(142,149,255,.35)'; sx.lineWidth = 1; sx.beginPath(); sx.roundRect(bx, by, w, 50, 8); sx.fill(); sx.stroke();
      sx.textAlign = 'left'; sx.font = `600 13px ${F}`; sx.fillStyle = '#F2F2F4'; sx.fillText(c.name, bx + 12, by + 16); const nw = sx.measureText(c.name).width;
      sx.font = `11px ${F}`; sx.fillStyle = c.running ? '#5BD49A' : '#8E95FF'; sx.fillText(c.running ? 'running' : 'proposed', bx + 20 + nw, by + 16);
      sx.font = `12px ${F}`; sx.fillStyle = '#9A9AA4'; sx.fillText(c.line, bx + 12, by + 35);
    }
  };

  const frame = (now: number) => {
    if (!alive) return;
    const strip = !!S.open && !zoom, narrow = SW < 600;
    sx.clearRect(0, 0, SW, SH);
    for (const b of bgs) { sx.fillStyle = `rgba(200,205,255,${0.08 + 0.06 * Math.sin(now / 3000 + b[0] * 9)})`; sx.fillRect(b[0] * SW, b[1] * SH, b[2], b[2]); }
    let zs = 1, za = 1, zx = 0, zy = 0;
    if (zoom) { const e = Math.min(1, (now - zoom.t0) / 450), k = e * e; zs = 1 + k * 1.6; za = 1 - k; const p = pos.get(zoom.id); zx = p ? p.px : SW / 2; zy = p ? p.py : SH - 30; if (e >= 1) { const id = zoom.id; zoom = null; onFocus(id); } }
    sx.save(); if (zs !== 1) { sx.translate(zx, zy); sx.scale(zs, zs); sx.translate(-zx, -zy); } sx.globalAlpha = za;
    const L = !strip && !narrow ? layout() : null;
    S.topics.forEach((t, i) => {
      const p = P(t.id), at = L?.get(t.id);
      const tx = narrow && !strip ? 46 : strip ? 40 + ((i + 0.5) * (SW - 80)) / S.topics.length : at!.x;
      const ty = narrow && !strip ? 50 + i * 86 : strip ? SH * 0.4 : at!.y;
      p.px = p.px ? p.px + (tx - p.px) * 0.14 : tx; p.py = p.py ? p.py + (ty - p.py) * 0.14 : ty;
    });
    if (!strip && !narrow) {
      const ux = cX(), uy = cY();
      S.topics.forEach((t) => {
        if (!countAt(t)) return; const p = P(t.id), heat = Math.min(1, week(t) / 8), on = hoverT === t.id;
        p.cx = (ux + p.px) / 2 + (p.py - uy) * 0.12; p.cy = (uy + p.py) / 2 - (p.px - ux) * 0.12;
        const gr = sx.createLinearGradient(ux, uy, p.px, p.py); gr.addColorStop(0, `rgba(142,149,255,${0.1 + heat * 0.25})`); gr.addColorStop(1, `rgba(142,149,255,${on ? 0.7 : 0.2 + heat * 0.4})`);
        sx.strokeStyle = gr; sx.lineWidth = on ? 2.2 : 0.8 + heat * 2; sx.beginPath(); sx.moveTo(ux, uy); sx.quadraticCurveTo(p.cx, p.cy, p.px, p.py); sx.stroke();
      });
      if (!reduce && skyT >= 1 && now - lastSpark > 450) { const pool = S.topics.flatMap((t) => Array<string>(week(t)).fill(t.id)); const id = pool[Math.floor(Math.random() * pool.length)]; if (id) sparks.push({ id, t0: now, out: Math.random() < 0.5 }); lastSpark = now; }
      sparks = sparks.filter((s) => now - s.t0 < 1800);
      sparks.forEach((s) => {
        const p = pos.get(s.id); if (!p) return; let k = (now - s.t0) / 1800; if (s.out) k = 1 - k;
        const bx = (1 - k) * (1 - k) * ux + 2 * (1 - k) * k * p.cx + k * k * p.px, by = (1 - k) * (1 - k) * uy + 2 * (1 - k) * k * p.cy + k * k * p.py;
        const g = sx.createRadialGradient(bx, by, 0, bx, by, 6); g.addColorStop(0, 'rgba(230,232,255,.95)'); g.addColorStop(1, 'rgba(230,232,255,0)'); sx.fillStyle = g; sx.beginPath(); sx.arc(bx, by, 6, 0, 6.283); sx.fill();
      });
      const ug = sx.createRadialGradient(ux, uy, 0, ux, uy, 70); ug.addColorStop(0, 'rgba(142,149,255,.22)'); ug.addColorStop(1, 'rgba(142,149,255,0)'); sx.fillStyle = ug; sx.beginPath(); sx.arc(ux, uy, 70, 0, 6.283); sx.fill();
      sx.fillStyle = '#131320'; sx.strokeStyle = 'rgba(184,188,255,.75)'; sx.lineWidth = 1.5; sx.beginPath(); sx.arc(ux, uy, 30, 0, 6.283); sx.fill(); sx.stroke();
      sx.textAlign = 'center'; sx.textBaseline = 'middle'; sx.font = `650 14px ${F}`; sx.fillStyle = '#F2F2F4'; sx.fillText('You', ux, uy - 5);
      sx.font = `10.5px ${F}`; sx.fillStyle = '#8C8C96'; sx.fillText(`${S.known} facts`, ux, uy + 10);
      if (S.ask) { sx.fillStyle = '#F0B35A'; sx.beginPath(); sx.arc(ux + 22, uy - 22, 9, 0, 6.283); sx.fill(); sx.font = `700 11px ${F}`; sx.fillStyle = '#1a1206'; sx.fillText(String(S.ask), ux + 22, uy - 21.5); }
    }
    if (!strip && !narrow) drawCrew(now); // under the topics, so a hovered topic's card covers them
    [...S.topics.filter((t) => t.id !== hoverT), ...S.topics.filter((t) => t.id === hoverT)].forEach((t, idx) => {
      const p = P(t.id), R0 = rad(t, strip); if (!R0) { p.hit = null; return; }
      const on = hoverT === t.id || S.open === t.id, dim = strip && S.open !== t.id;
      const heat = Math.min(1, week(t) / 8);
      const g = sx.createRadialGradient(p.px, p.py, 0, p.px, p.py, R0 * 3.2); g.addColorStop(0, `rgba(142,149,255,${dim ? 0.05 : 0.1 + heat * 0.32 + (on ? 0.1 : 0)})`); g.addColorStop(1, 'rgba(142,149,255,0)'); sx.fillStyle = g; sx.beginPath(); sx.arc(p.px, p.py, R0 * 3.2, 0, 6.283); sx.fill();
      const c = sx.createRadialGradient(p.px - R0 * 0.3, p.py - R0 * 0.3, 0, p.px, p.py, R0); c.addColorStop(0, dim ? '#4a4b66' : '#EDEEFF'); c.addColorStop(1, dim ? '#2c2d40' : on ? '#A9AEFF' : `rgba(142,149,255,${0.55 + heat * 0.45})`); sx.fillStyle = c; sx.beginPath(); sx.arc(p.px, p.py, R0, 0, 6.283); sx.fill();
      if (!strip && skyT >= 1) {
        // Facts are moons: one per fact (up to 18), circling the star; a fact from the last day is bigger and brighter.
        const n = Math.min(18, t.items.length);
        for (let k = 0; k < n; k++) {
          const f = t.items[k], fresh = !!f.at && T1() - Date.parse(f.at) < DAY, orbit = R0 + 7 + (k % 2) * 5;
          const a = (k / n) * 6.283 + (reduce ? 0 : (now / (k % 2 ? 26000 : 19000)) * (k % 2 ? -1 : 1));
          sx.globalAlpha = za * (dim ? 0.25 : fresh ? 1 : 0.7); sx.fillStyle = fresh ? '#FFC2CD' : '#FF8FA3';
          sx.beginPath(); sx.arc(p.px + Math.cos(a) * orbit, p.py + Math.sin(a) * orbit, fresh ? 2.3 : 1.5, 0, 6.283); sx.fill();
        }
        sx.globalAlpha = za;
      }
      if (p.ping && now - p.ping < 1600) { const k = (now - p.ping) / 1600; sx.strokeStyle = `rgba(255,255,255,${0.9 * (1 - k)})`; sx.lineWidth = 2; sx.beginPath(); sx.arc(p.px, p.py, R0 + 4 + k * 46, 0, 6.283); sx.stroke(); }
      sx.textBaseline = 'middle';
      if (strip) {
        sx.textAlign = 'center'; sx.font = `${S.open === t.id ? 650 : 500} 12px ${F}`; sx.fillStyle = S.open === t.id ? '#F2F2F4' : '#8C8C96'; sx.fillText(t.sh, p.px, p.py + R0 + 16);
        sx.font = `11px ${F}`; sx.fillStyle = '#6E6E78'; sx.fillText(`${t.dates.length} sessions`, p.px, p.py + R0 + 31);
        p.hit = { x0: p.px - 50, x1: p.px + 50, y0: p.py - 30, y1: p.py + R0 + 38 }; return;
      }
      const cen = !narrow, lx = cen ? p.px : p.px + 40; sx.textAlign = cen ? 'center' : 'left';
      const top = on ? t.items.slice(0, 5) : [];
      const cN = countAt(t), fN = t.items.length, meta = `${cN} session${cN === 1 ? '' : 's'}${fN ? ` · ${fN} fact${fN === 1 ? '' : 's'}` : ''} · `;
      const lastD = t.dates.filter((d) => d <= nowT()).at(-1);
      const rec = lastD ? ago(lastD) : '';
      sx.font = `600 15px ${F}`; const nw = sx.measureText(t.name).width; sx.font = `13px ${F}`; const sw = Math.max(nw, on ? sx.measureText(t.sum).width : 0, top.length ? 250 : 0);
      const i0 = S.topics.indexOf(t), a0 = ang(i0); void idx;
      const above = cen && a0 < -60 && a0 > -120;
      let y = above ? p.py - R0 - 52 : cen ? p.py + R0 + 18 : p.py - 18;
      if (top.length) { const bw = sw + 28, bx = cen ? p.px - bw / 2 : lx - 12; sx.fillStyle = 'rgba(14,14,17,.95)'; sx.strokeStyle = 'rgba(142,149,255,.3)'; sx.lineWidth = 1; sx.beginPath(); sx.roundRect(bx, y - 16, bw, 66 + top.length * 17, 10); sx.fill(); sx.stroke(); }
      // A soft outline: a link line under a label dims instead of showing a hard gap.
      const halo = (txt: string, x: number, yy: number) => { sx.lineWidth = 4; sx.strokeStyle = 'rgba(9,9,11,.55)'; sx.strokeText(txt, x, yy); sx.fillText(txt, x, yy); };
      sx.font = `600 15px ${F}`; sx.fillStyle = dim ? '#55555f' : '#F2F2F4'; halo(t.name, lx, y);
      y += 19; sx.font = `12px ${F}`; const mw = sx.measureText(meta).width, rw = sx.measureText(rec).width, x0 = cen ? lx - (mw + rw) / 2 : lx;
      sx.textAlign = 'left'; sx.fillStyle = '#8C8C96'; halo(meta, x0, y); sx.fillStyle = rec === 'today' ? '#B8BCFF' : '#8C8C96'; halo(rec, x0 + mw, y); sx.textAlign = cen ? 'center' : 'left';
      if (on) { y += 19; sx.font = `13px ${F}`; sx.fillStyle = dim ? '#55555f' : '#C8C8D0'; } let sm = on ? t.sum : ''; if (!cen) while (sm.length > 8 && lx + sx.measureText(sm).width > SW - 8) sm = sm.slice(0, -2).trimEnd() + '…'; if (sm) halo(sm, lx, y);
      sx.textAlign = 'left'; const ix = cen ? p.px - sw / 2 : lx;
      top.forEach((it) => { y += 17; sx.fillStyle = COL[it.area]; sx.beginPath(); sx.arc(ix + 3, y, 2.4, 0, 6.283); sx.fill(); sx.font = `12px ${F}`; sx.fillStyle = '#9A9AA4'; sx.fillText(short(it.title, 40), ix + 11, y); });
      p.hit = cen ? { x0: p.px - Math.max(R0 + 14, sw / 2 + 6), x1: p.px + Math.max(R0 + 14, sw / 2 + 6), y0: (above ? p.py - R0 - 62 : p.py - R0 - 10), y1: above ? p.py + R0 + 10 : y + 10 }
        : { x0: p.px - R0 - 14, x1: lx + sw, y0: p.py - R0 - 22, y1: Math.max(p.py + R0 + 14, y + 10) };
    });
    if (!strip && !narrow) crewTip();
    if (skyT < 1) { sx.textAlign = 'left'; sx.textBaseline = 'middle'; sx.font = `600 13px ${F}`; sx.fillStyle = '#8E95FF'; sx.fillText(new Date(nowT()).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }), 16, 18); }
    sx.restore();
    raf = requestAnimationFrame(frame);
  };

  const at = (e: PointerEvent | MouseEvent) => { const b = canvas.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  const pickT = (x: number, y: number) => S.topics.find((t) => { const h = pos.get(t.id)?.hit; return h && x > h.x0 && x < h.x1 && y > h.y0 && y < h.y1; });
  const move = (e: PointerEvent) => {
    const { x, y } = at(e), narrow = SW < 600;
    crewHover = !S.open && !narrow ? S.crew.find((c) => { const o = orbs.get(c.id); return o && Math.hypot(o.x - x, o.y - y) < 15; })?.id ?? null : null;
    const t = crewHover ? undefined : pickT(x, y); hoverT = t?.id ?? null;
    canvas.style.cursor = t || crewHover ? 'pointer' : 'default';
  };
  const leave = () => { hoverT = null; crewHover = null; };
  const click = (e: MouseEvent) => { const { x, y } = at(e); const t = pickT(x, y); if (t) zoomTo(t.id); };
  canvas.addEventListener('pointermove', move); canvas.addEventListener('pointerleave', leave); canvas.addEventListener('click', click);

  const zoomTo = (id: string) => { if (S.open || reduce) { onFocus(id); return; } zoom = { t0: performance.now(), id }; };
  const trip = async (crew: string, topic: string) => {
    if (S.open || !pos.get(topic)) return;
    const o = O(crew), tr = { topic, t0: performance.now() }; o.trip = tr;
    await wait(1100); P(topic).ping = performance.now();
    setTimeout(() => { if (o.trip === tr) o.trip = null; }, reduce ? 0 : 1900); await wait(400);
  };
  const replay = async () => {
    if (S.open) return;
    const t0 = performance.now(); skyT = 0;
    await new Promise<void>((res) => { const st = () => { skyT = Math.min(1, (performance.now() - t0) / (reduce ? 1 : 2800)); if (skyT < 1 && alive) requestAnimationFrame(st); else res(); }; st(); });
    skyT = 1;
  };

  size(); raf = requestAnimationFrame(frame);
  return {
    set(s) { const was = S.open; S = s; if (!!was !== !!s.open || (!s.open && wrap.style.height !== `${narrowH()}px` && wrap.getBoundingClientRect().width < 600)) size(); },
    replay, trip, zoomTo,
    destroy() { alive = false; cancelAnimationFrame(raf); ro.disconnect(); canvas.removeEventListener('pointermove', move); canvas.removeEventListener('pointerleave', leave); canvas.removeEventListener('click', click); },
  };
}
