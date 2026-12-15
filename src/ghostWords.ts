/**
 * Client-side Ghost Words preview for J++ word-list steering.
 *
 * Computes top predicted logit-boost words directly from W_U · (J · v_inv)
 * (or W_U · (J · J^T w) when comparing plain transpose) using a precomputed
 * low-rank int8 projection of OLMo-3-1025-7B's J++ lens across layers 8, 12, 16, 20.
 * Zero GPU forward pass — runs in ~2 ms in the browser even when the engine is asleep.
 */

export type GhostMode = 'inv_s100' | 'transpose';
export type GhostLensKey = 'olmo3-7b' | 'qwen3-8b';

const LENS_URLS: Record<GhostLensKey, string> = {
  'olmo3-7b': './ghost-words-olmo3-7b.bin',
  'qwen3-8b': './ghost-words-qwen3-8b.bin',
};

/** Pick the matching precomputed J-lens table for the active engine model. */
export function ghostLensForModel(model: string): { key: GhostLensKey; exact: boolean; label: string } {
  if (/qwen|zero/i.test(model)) return { key: 'qwen3-8b', exact: true, label: 'Qwen3-8B' };
  if (/olmo/i.test(model)) return { key: 'olmo3-7b', exact: true, label: 'OLMo-7B' };
  const isDev = !model || /stand-in|dev|mock|fake/i.test(model);
  return { key: 'olmo3-7b', exact: isDev, label: 'OLMo-7B' };
}

export interface GhostTable {
  model: string;
  layers: number[];
  n: number;
  dimInv: number;
  dimTr: number;
  words: string[];
  wordToIdx: Map<string, number>;
  show: Uint8Array;
  muInv: Float32Array;
  scalesInv: Float32Array;
  qInv: Int8Array;
  muTr: Float32Array;
  scalesTr: Float32Array;
  qTr: Int8Array;
}

export interface GhostResult {
  words: string[];
  matchedPos: number;
  matchedNeg: number;
}

interface BinaryMeta {
  v: number;
  model: string;
  layers: number[];
  n: number;
  dim_inv: number;
  dim_tr: number;
  words: string;
}

const cachedTables: Partial<Record<GhostLensKey, GhostTable>> = {};
const loadPromises: Partial<Record<GhostLensKey, Promise<GhostTable>>> = {};

function parseGhostBinary(buf: ArrayBuffer): GhostTable {
  const view = new DataView(buf);
  const metaLen = view.getUint32(0, true);
  const metaText = new TextDecoder('utf-8').decode(new Uint8Array(buf, 4, metaLen));
  const meta = JSON.parse(metaText) as BinaryMeta;
  const n = meta.n;
  const dimInv = meta.dim_inv;
  const dimTr = meta.dim_tr;
  const words = meta.words.split('\n');
  const wordToIdx = new Map<string, number>();
  for (let i = 0; i < words.length; i++) wordToIdx.set(words[i], i);

  let off = 4 + metaLen;
  const show = new Uint8Array(buf, off, n);
  off += n;
  off = (off + 3) & ~3;

  const muInv = new Float32Array(buf, off, dimInv);
  off += dimInv * 4;
  const scalesInv = new Float32Array(buf, off, n);
  off += n * 4;
  const qInv = new Int8Array(buf, off, n * dimInv);
  off += n * dimInv;
  off = (off + 3) & ~3;

  const muTr = new Float32Array(buf, off, dimTr);
  off += dimTr * 4;
  const scalesTr = new Float32Array(buf, off, n);
  off += n * 4;
  const qTr = new Int8Array(buf, off, n * dimTr);

  return {
    model: meta.model,
    layers: meta.layers,
    n,
    dimInv,
    dimTr,
    words,
    wordToIdx,
    show,
    muInv,
    scalesInv,
    qInv,
    muTr,
    scalesTr,
    qTr,
  };
}

/** Lazy-load and cache the J-lens Ghost Words binary for the selected model. */
export function loadGhostTable(key: GhostLensKey = 'olmo3-7b'): Promise<GhostTable> {
  const hit = cachedTables[key];
  if (hit) return Promise.resolve(hit);
  let p = loadPromises[key];
  if (!p) {
    p = fetch(LENS_URLS[key])
      .then((res) => {
        if (!res.ok) throw new Error(`ghost-words(${key}) HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((buf) => {
        const parsed = parseGhostBinary(buf);
        cachedTables[key] = parsed;
        return parsed;
      })
      .catch((err) => {
        delete loadPromises[key];
        throw err;
      });
    loadPromises[key] = p;
  }
  return p;
}

export function getCachedGhostTable(key: GhostLensKey = 'olmo3-7b'): GhostTable | null {
  return cachedTables[key] ?? null;
}

function resolveWordToken(table: GhostTable, raw: string, allowPrefix: boolean): number {
  const clean = raw.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
  if (!clean) return -1;
  const exact = table.wordToIdx.get(clean);
  if (exact !== undefined) return exact;
  if (allowPrefix && clean.length >= 4) {
    // Words are ordered by BPE frequency (most common first), so first prefix match is best.
    for (let i = 0; i < table.n; i++) {
      if (table.show[i] && table.words[i].startsWith(clean)) return i;
    }
  }
  return -1;
}

function resolveWordList(
  table: GhostTable,
  entries: string[],
  allowLastPrefix: boolean,
): { indices: number[]; exclude: Set<string> } {
  const indices: number[] = [];
  const exclude = new Set<string>();
  for (let ei = 0; ei < entries.length; ei++) {
    const parts = entries[ei].trim().split(/\s+/).filter(Boolean);
    const isLastEntry = ei === entries.length - 1;
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi];
      const lower = part.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
      if (lower) exclude.add(lower);
      const allowPref = allowLastPrefix && isLastEntry && pi === parts.length - 1;
      const idx = resolveWordToken(table, part, allowPref);
      if (idx >= 0) {
        indices.push(idx);
        exclude.add(table.words[idx]);
      }
    }
  }
  return { indices, exclude };
}

/**
 * Compute top Ghost Words predicted by J·v_inv (or J·J^T w for transpose).
 * Pure CPU dot products over int8 projections (~2 ms).
 */
export function queryGhostWords(
  table: GhostTable,
  posWords: string[],
  negWords: string[],
  mode: GhostMode,
  limit = 8,
  allowLastPosPrefix = true,
): GhostResult {
  const pos = resolveWordList(table, posWords, allowLastPosPrefix);
  if (pos.indices.length === 0) {
    return { words: [], matchedPos: 0, matchedNeg: 0 };
  }
  const neg = resolveWordList(table, negWords, false);
  const exclude = new Set<string>([...pos.exclude, ...neg.exclude]);

  const isInv = mode === 'inv_s100';
  const dim = isInv ? table.dimInv : table.dimTr;
  const qMat = isInv ? table.qInv : table.qTr;
  const scales = isInv ? table.scalesInv : table.scalesTr;
  const mu = isInv ? table.muInv : table.muTr;

  // Build query vector q = mean(pos) - (mean(neg) ?? mu)
  const qVec = new Float32Array(dim);
  const invPosN = 1 / pos.indices.length;
  for (let p = 0; p < pos.indices.length; p++) {
    const idx = pos.indices[p];
    const sc = scales[idx] * invPosN;
    const base = idx * dim;
    for (let d = 0; d < dim; d++) qVec[d] += qMat[base + d] * sc;
  }

  if (neg.indices.length > 0) {
    const invNegN = 1 / neg.indices.length;
    for (let j = 0; j < neg.indices.length; j++) {
      const idx = neg.indices[j];
      const sc = scales[idx] * invNegN;
      const base = idx * dim;
      for (let d = 0; d < dim; d++) qVec[d] -= qMat[base + d] * sc;
    }
  } else {
    for (let d = 0; d < dim; d++) qVec[d] -= mu[d];
  }

  // Keep top-K via tiny sorted insertion array (avoids sorting 21k entries)
  const topScores = new Float32Array(limit);
  const topIdx = new Int32Array(limit);
  topScores.fill(-Infinity);
  topIdx.fill(-1);
  let minTop = -Infinity;

  const n = table.n;
  const show = table.show;
  const words = table.words;

  for (let i = 0; i < n; i++) {
    if (!show[i]) continue;
    const base = i * dim;
    let dot = 0;
    for (let d = 0; d < dim; d++) dot += qMat[base + d] * qVec[d];
    const score = dot * scales[i];
    if (score <= minTop) continue;
    const w = words[i];
    if (exclude.has(w)) continue;

    // Insert into descending top-K
    let posIns = limit - 1;
    while (posIns > 0 && score > topScores[posIns - 1]) {
      topScores[posIns] = topScores[posIns - 1];
      topIdx[posIns] = topIdx[posIns - 1];
      posIns--;
    }
    topScores[posIns] = score;
    topIdx[posIns] = i;
    minTop = topScores[limit - 1];
  }

  const out: string[] = [];
  for (let k = 0; k < limit; k++) {
    if (topIdx[k] >= 0) out.push(words[topIdx[k]]);
  }
  return { words: out, matchedPos: pos.indices.length, matchedNeg: neg.indices.length };
}
