/* Scoring for the tone test. One recipe throughout: the direction is the mean of side A minus the
   mean of side B (each number first put on the training texts' own scale), and it is always scored
   on pairs it was not made from. */

export interface Item {
  tone: number;
  pair: number;
  /** 0 = side A, 1 = side B */
  side: 0 | 1;
}

export interface Score {
  /** share of held-out pairs where side A scores above side B (a coin: .5) */
  paired: number;
  /** share of held-out texts on the right side of the midpoint, each judged alone (a coin: .5) */
  single: number;
  /** held-out pairs */
  n: number;
}

const FOLDS = 6;

/** a small seeded random number maker, so a rerun gives the same shuffles */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The direction from these texts: mean, scale and (mean A - mean B) in scaled numbers. `flip[pair]` swaps a pair's sides. */
export function direction(vecs: Float32Array[], items: Item[], train: number[], flip?: boolean[]) {
  const d = vecs[train[0]].length;
  const mean = new Float64Array(d);
  const sd = new Float64Array(d);
  for (const i of train) for (let j = 0; j < d; j++) mean[j] += vecs[i][j];
  for (let j = 0; j < d; j++) mean[j] /= train.length;
  for (const i of train) for (let j = 0; j < d; j++) sd[j] += (vecs[i][j] - mean[j]) ** 2;
  let avg = 0;
  for (let j = 0; j < d; j++) {
    sd[j] = Math.sqrt(sd[j] / train.length);
    avg += sd[j] / d;
  }
  // a number that hardly moves is not blown up
  const floor = avg * 1e-3 + 1e-12;
  const w = new Float64Array(d);
  let nA = 0;
  let nB = 0;
  for (const i of train) {
    const a = (items[i].side === 0) !== !!flip?.[items[i].pair];
    if (a) nA++;
    else nB++;
  }
  for (const i of train) {
    const a = (items[i].side === 0) !== !!flip?.[items[i].pair];
    const k = a ? 1 / nA : -1 / nB;
    for (let j = 0; j < d; j++) w[j] += (k * (vecs[i][j] - mean[j])) / (sd[j] + floor);
  }
  const read = (v: Float32Array) => {
    let s = 0;
    for (let j = 0; j < d; j++) s += (w[j] * (v[j] - mean[j])) / (sd[j] + floor);
    return s;
  };
  return { read, w, mean, sd };
}

/** Leave-pairs-out score of one tone on one set of numbers. `idx`: that tone's items. */
export function cv(vecs: Float32Array[], items: Item[], idx: number[], flip?: boolean[]): Score {
  let pairsRight = 0;
  let pairs = 0;
  let textsRight = 0;
  let texts = 0;
  for (let f = 0; f < FOLDS; f++) {
    const train = idx.filter((i) => items[i].pair % FOLDS !== f);
    const test = idx.filter((i) => items[i].pair % FOLDS === f);
    if (!train.length || !test.length) continue;
    const { read } = direction(vecs, items, train, flip);
    const byPair = new Map<number, [number, number]>();
    for (const i of test) {
      const s = read(vecs[i]);
      const p = byPair.get(items[i].pair) ?? [NaN, NaN];
      p[items[i].side] = s;
      byPair.set(items[i].pair, p);
      textsRight += (items[i].side === 0 ? s > 0 : s < 0) ? 1 : 0;
      texts++;
    }
    for (const [a, b] of byPair.values()) {
      if (Number.isNaN(a) || Number.isNaN(b)) continue;
      pairsRight += a > b ? 1 : a === b ? 0.5 : 0;
      pairs++;
    }
  }
  return { paired: pairs ? pairsRight / pairs : NaN, single: texts ? textsRight / texts : NaN, n: pairs };
}

/**
 * What luck alone reaches when the best of several sets is picked afterwards: the training pairs'
 * sides are swapped at random, every set is scored, the best is kept; mean and highest over `runs`.
 */
export function luck(sets: Float32Array[][], items: Item[], idx: number[], runs: number, seed: number) {
  const r = rng(seed);
  const nPairs = Math.max(...idx.map((i) => items[i].pair)) + 1;
  const best: number[] = [];
  for (let k = 0; k < runs; k++) {
    const flip = Array.from({ length: nPairs }, () => r() < 0.5);
    // the held-out pairs keep their true sides: cv() only uses `flip` for the training texts
    best.push(Math.max(...sets.map((vecs) => cv(vecs, items, idx, flip).paired)));
  }
  return { mean: best.reduce((a, b) => a + b, 0) / runs, max: Math.max(...best) };
}

/** A direction made from all of one tone's pairs, read on another tone's pairs: share where its side A scores higher. */
export function cross(vecs: Float32Array[], items: Item[], from: number[], to: number[]): number {
  const { read } = direction(vecs, items, from);
  const byPair = new Map<number, [number, number]>();
  for (const i of to) {
    const p = byPair.get(items[i].pair) ?? [NaN, NaN];
    p[items[i].side] = read(vecs[i]);
    byPair.set(items[i].pair, p);
  }
  let right = 0;
  let n = 0;
  for (const [a, b] of byPair.values()) {
    right += a > b ? 1 : 0;
    n++;
  }
  return n ? right / n : NaN;
}

/** The words alone: how often each token is in a text. */
export function wordCounts(ids: number[][]): Float32Array[] {
  const col = new Map<number, number>();
  for (const t of ids) for (const id of t) if (!col.has(id)) col.set(id, col.size);
  return ids.map((t) => {
    const v = new Float32Array(col.size);
    for (const id of t) v[col.get(id)!]++;
    return v;
  });
}
