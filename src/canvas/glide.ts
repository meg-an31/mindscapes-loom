import { create } from 'zustand';

/*
 * When the layout changes, nodes slide to their new places instead of jumping. The store always
 * holds the final positions; while a slide is running, `pos` says where each moving node is drawn.
 */

type Pt = { x: number; y: number };

const MS = 260;

export const useGlide = create<{ pos: Map<string, Pt> | null }>(() => ({ pos: null }));

/** where a node is drawn right now */
export const drawnAt = (n: Pt & { id: string }): Pt => useGlide.getState().pos?.get(n.id) ?? n;

let raf = 0;

export function stopGlide() {
  cancelAnimationFrame(raf);
  if (useGlide.getState().pos) useGlide.setState({ pos: null });
}

/** Slide from where the nodes are drawn now to `to`. Call just before storing `to`. */
export function glide(from: Record<string, Pt & { id: string }>, to: Record<string, Pt>) {
  const moves: { id: string; a: Pt; b: Pt }[] = [];
  for (const [id, b] of Object.entries(to)) {
    if (!from[id]) continue; // a new node just appears in its place
    const a = drawnAt(from[id]);
    if (Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5) moves.push({ id, a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y } });
  }
  cancelAnimationFrame(raf);
  if (!moves.length || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return stopGlide();
  const at = (t: number) => {
    const k = 1 - Math.pow(1 - t, 3);
    useGlide.setState({ pos: new Map(moves.map(({ id, a, b }) => [id, { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k }])) });
  };
  at(0);
  let start: number | undefined;
  const step = (now: number) => {
    start ??= now;
    const t = (now - start) / MS;
    if (t >= 1) return stopGlide();
    at(t);
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
}
