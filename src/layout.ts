import type { LoomNode } from './store';

/*
 * Where the nodes go
 * ------------------
 * The fork tree already says which nodes belong together, so the distances are chosen to show it:
 *  - branches slide together until their outlines nearly touch (a "tidy tree", after Reingold &
 *    Tilford), and parents sit centred over their children;
 *  - the gap between two branches grows with how much conversation hangs below the fork they split
 *    from, so one-off siblings sit close together and bigger branches stand further apart.
 *
 * A node you drag keeps its offset from the place it would have had (`ox`, `oy`), and its whole
 * branch comes with it. `x`/`y` are always the final positions.
 */

export const NODE_W = 236;
export const NODE_H = 108;
export const ROOT_W = 150; // the robot drawing is 494 x 317
export const ROOT_H = 96;
export const GAP_X = 44;
export const GAP_Y = 84;

/** extra gap per level of conversation below a fork, up to GAP_LEVELS of them */
const GAP_STEP = 24;
const GAP_LEVELS = 3;
/** how much room a dragged branch is given when something would land on it */
const CLEAR = 16;

export type Nodes = Record<string, LoomNode>;
export type Kids = Record<string, string[]>;
type Pt = { x: number; y: number };

const heightOf = (n: LoomNode) => (n.isRoot ? ROOT_H : NODE_H);
const widthOf = (n: LoomNode) => (n.isRoot ? ROOT_W : NODE_W);
const shownKids = (nodes: Nodes, children: Kids, id: string) => (children[id] ?? []).filter((k) => nodes[k] && !nodes[k].hidden);

/** `id` and everything showing below it, parents before children */
function branch(nodes: Nodes, children: Kids, id: string): string[] {
  const out = [id];
  for (let i = 0; i < out.length; i++) for (const k of shownKids(nodes, children, out[i])) out.push(k);
  return out;
}

/** The left and right edge of a branch on each row, deepest row first (so a parent is a push). */
interface Outline {
  l: number[];
  r: number[];
}

/** How far apart the centres of two neighbouring branches must be, on the rows they share. */
function apart(a: Outline, b: Outline, gap: number) {
  let d = -Infinity;
  for (let i = a.r.length - 1, j = b.l.length - 1; i >= 0 && j >= 0; i--, j--) d = Math.max(d, a.r[i] - b.l[j] + gap);
  return d;
}

/** Grow `into` (in place) to cover `o` moved sideways by `dx`. */
function cover(into: Outline, o: Outline, dx: number): Outline {
  const deeper = o.l.length - into.l.length;
  if (deeper > 0) {
    into.l.unshift(...new Array<number>(deeper).fill(Infinity));
    into.r.unshift(...new Array<number>(deeper).fill(-Infinity));
  }
  for (let i = into.l.length - 1, j = o.l.length - 1; j >= 0; i--, j--) {
    into.l[i] = Math.min(into.l[i], o.l[j] + dx);
    into.r[i] = Math.max(into.r[i], o.r[j] + dx);
  }
  return into;
}

const moved = (o: Outline, dx: number): Outline => ({ l: o.l.map((v) => v + dx), r: o.r.map((v) => v + dx) });

/** Each node's sideways distance from its parent, before any dragging. */
function pack(nodes: Nodes, children: Kids, order: string[]): Map<string, number> {
  const off = new Map<string, number>();
  const outline = new Map<string, Outline>();
  const levels = new Map<string, number>();
  // children before parents; a loop rather than recursion so long chains don't blow the stack
  for (let n = order.length - 1; n >= 0; n--) {
    const id = order[n];
    const half = widthOf(nodes[id]) / 2;
    const kids = shownKids(nodes, children, id);
    let o: Outline = { l: [], r: [] };
    if (kids.length === 1) {
      off.set(kids[0], 0);
      o = outline.get(kids[0])!;
    } else if (kids.length) {
      const below = Math.max(...kids.map((k) => levels.get(k)!));
      const gap = GAP_X + Math.min(below, GAP_LEVELS) * GAP_STEP;
      const outs = kids.map((k) => outline.get(k)!);
      // packing from the left bunches small branches up against the left one, and from the right
      // against the right one; halfway between the two is still clear and spreads them evenly
      const fromLeft = [0];
      let edge = moved(outs[0], 0);
      for (let i = 1; i < outs.length; i++) {
        fromLeft[i] = apart(edge, outs[i], gap);
        edge = cover(edge, outs[i], fromLeft[i]);
      }
      const last = outs.length - 1;
      const fromRight: number[] = [];
      fromRight[last] = 0;
      edge = moved(outs[last], 0);
      for (let i = last - 1; i >= 0; i--) {
        fromRight[i] = -apart(outs[i], edge, gap);
        edge = cover(edge, outs[i], fromRight[i]);
      }
      const at = fromLeft.map((x, i) => (x - fromLeft[last] / 2 + (fromRight[i] - fromRight[0] / 2)) / 2);
      const mid = (at[0] + at[last]) / 2;
      o = { l: [], r: [] };
      kids.forEach((k, i) => {
        off.set(k, at[i] - mid);
        cover(o, outs[i], at[i] - mid);
      });
    }
    levels.set(id, kids.length ? 1 + Math.max(...kids.map((k) => levels.get(k)!)) : 0);
    o.l.push(-half);
    o.r.push(half);
    outline.set(id, o);
    for (const k of kids) outline.delete(k);
  }
  return off;
}

function touching(nodes: Nodes, a: string, A: Pt, b: string, B: Pt, pad: number) {
  return (
    Math.abs(A.x - B.x) < (widthOf(nodes[a]) + widthOf(nodes[b])) / 2 + pad &&
    A.y < B.y + heightOf(nodes[b]) + pad &&
    B.y < A.y + heightOf(nodes[a]) + pad
  );
}

/**
 * Lay out every showing node. `anchor` stays exactly where it is and the rest moves around it, so
 * the node you are working from never slides out from under you. `fresh` nodes have no position yet.
 */
export function layoutTree(nodes: Nodes, children: Kids, rootId: string, anchor: string = rootId, fresh: string[] = []): Nodes {
  const order = branch(nodes, children, rootId);
  const off = pack(nodes, children, order);
  const pos = new Map<string, Pt>();
  const root = nodes[rootId];
  pos.set(rootId, { x: 0, y: 0 });
  for (const id of order) {
    const p = pos.get(id)!;
    for (const k of shownKids(nodes, children, id)) {
      const n = nodes[k];
      pos.set(k, { x: p.x + off.get(k)! + (n.ox ?? 0), y: p.y + heightOf(nodes[id]) + GAP_Y + (n.oy ?? 0) });
    }
  }
  // dragging the root moves only the root
  pos.set(rootId, { x: root.ox ?? 0, y: root.oy ?? 0 });

  // A dragged branch is out of the packing, so something new may land on it: step it aside, further
  // the way you dragged it. Nodes that already overlapped were put like that on purpose.
  const unplaced = new Set(fresh);
  const nudges = new Map<string, number>();
  for (const top of order) {
    const n = nodes[top];
    if (!n.ox && !n.oy) continue;
    const own = top === rootId ? [top] : branch(nodes, children, top);
    const mine = new Set(own);
    // everything else, bucketed by node-sized squares so only near neighbours get compared
    const grid = new Map<string, string[]>();
    const cell = (p: Pt) => [Math.floor(p.x / NODE_W), Math.floor(p.y / NODE_H)];
    for (const id of order) {
      if (mine.has(id)) continue;
      const key = cell(pos.get(id)!).join();
      const at = grid.get(key);
      if (at) at.push(id);
      else grid.set(key, [id]);
    }
    const near = (p: Pt) => {
      const [cx, cy] = cell(p);
      const out: string[] = [];
      for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) out.push(...(grid.get(`${x},${y}`) ?? []));
      return out;
    };
    const dir = (n.ox ?? 0) < 0 ? -1 : 1;
    for (let guard = 0; guard < 200; guard++) {
      let push = 0;
      for (const a of own) {
        const A = pos.get(a)!;
        for (const b of near(A)) {
          const B = pos.get(b)!;
          if (!touching(nodes, a, A, b, B, 0)) continue;
          if (!unplaced.has(a) && !unplaced.has(b) && touching(nodes, a, nodes[a], b, nodes[b], 0)) continue;
          push = Math.max(push, (widthOf(nodes[a]) + widthOf(nodes[b])) / 2 + CLEAR - dir * (A.x - B.x));
        }
      }
      if (push <= 0) break;
      for (const a of own) pos.get(a)!.x += dir * push;
      nudges.set(top, (nudges.get(top) ?? 0) + dir * push);
    }
  }

  const held = pos.has(anchor) ? anchor : rootId;
  const dx = nodes[held].x - pos.get(held)!.x;
  const dy = nodes[held].y - pos.get(held)!.y;
  const next: Nodes = { ...nodes };
  for (const [id, p] of pos) next[id] = { ...nodes[id], x: p.x + dx, y: p.y + dy };
  for (const id of order) if (nodes[id].nudge || nudges.has(id)) next[id].nudge = nudges.get(id) ?? 0;
  return next;
}

/** Forget every drag. */
export function clearOffsets(nodes: Nodes): Nodes {
  const next: Nodes = {};
  for (const [id, n] of Object.entries(nodes)) next[id] = n.ox || n.oy ? { ...n, ox: 0, oy: 0, nudge: 0 } : n;
  return next;
}

/**
 * The nodes a drag takes along: each picked node that isn't already inside another picked one
 * (`tops`), and everything below them. The root is dragged on its own.
 */
export function dragGroup(nodes: Nodes, children: Kids, rootId: string, ids: string[]) {
  const picked = new Set(ids);
  const tops = ids.filter((id) => {
    for (let p = nodes[id]?.parentId; p && p !== rootId; p = nodes[p]?.parentId) if (picked.has(p)) return false;
    return !!nodes[id];
  });
  const all = new Set(tops.flatMap((id) => (id === rootId ? [id] : branch(nodes, children, id))));
  return { tops, all: [...all] };
}
