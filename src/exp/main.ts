/* The tone test: can a tone be told from this small model's inner numbers, in this browser?
   The page reads 192 short texts once each (pairs: the same thing said two ways), builds one
   direction per tone, scores it on pairs it was not built from, and offers the results as a file. */
import { TONES } from './pairs';
import type { Features, FromWorker, GraphInfo, RunRequest } from './protocol';
import { cross, cv, luck, wordCounts, type Item, type Score } from './stats';

/** where results are also sent while the test runs ('' = nowhere: the file is the way back) */
const STREAM_URL = '';

const q = new URLSearchParams(location.search);
const MODEL = q.get('model') || 'onnx-community/Qwen2.5-0.5B-Instruct';
const N_PAIRS = Math.max(6, Math.min(24, Number(q.get('n')) || 24));
const dev = q.get('device');

const items: Item[] = [];
const texts: string[] = [];
TONES.forEach((tone, t) =>
  tone.pairs.slice(0, N_PAIRS).forEach((pair, p) =>
    pair.forEach((text, side) => {
      items.push({ tone: t, pair: p, side: side as 0 | 1 });
      texts.push(text);
    }),
  ),
);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = (tag: string, text = '', cls = '') => {
  const e = document.createElement(tag);
  if (text) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
const pct = (x: number) => (Number.isNaN(x) ? '–' : `${Math.round(x * 100)}%`);
const log = (text: string) => {
  const line = el('div', `${new Date().toLocaleTimeString()}  ${text}`);
  $('log').append(line);
  $('log').scrollTop = 1e9;
  $('status').textContent = text;
  send({ kind: 'log', text });
};

const run = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
function send(body: object) {
  if (!STREAM_URL) return;
  fetch(STREAM_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ run, ...body }), keepalive: true }).catch(() => undefined);
}

type Kind = 'stateMean' | 'stateLast' | 'valMean' | 'valLast';
const KINDS: { kind: Kind; name: string }[] = [
  { kind: 'stateMean', name: 'layer state, mean over the text' },
  { kind: 'stateLast', name: 'layer state, last token' },
  { kind: 'valMean', name: 'attention cache, mean over the text' },
  { kind: 'valLast', name: 'attention cache, last token' },
];

const feats: (Features | undefined)[] = [];
let graph: GraphInfo | null = null;
let results: Record<string, unknown> | null = null;

interface ToneResult {
  id: string;
  a: string;
  b: string;
  pairs: number;
  words: Score;
  length: Score;
  kinds: Partial<Record<Kind, { layers: Score[]; best: number; luck: { mean: number; max: number } }>>;
}

const pause = () => new Promise((r) => setTimeout(r));

async function analyse({ device, dtype, loadMs, outputs }: { device: string; dtype: string; loadMs: number; outputs: string[] }) {
  const all = feats as Features[];
  const ids = all.map((f) => f.ids);
  const words = wordCounts(ids);
  const length = ids.map((t) => Float32Array.of(t.length));
  const sets: Partial<Record<Kind, Float32Array[][]>> = {};
  for (const { kind } of KINDS) {
    const L = all[0][kind].length;
    if (L) sets[kind] = Array.from({ length: L }, (_, l) => all.map((f) => f[kind][l]));
  }
  const tones: ToneResult[] = [];
  for (let t = 0; t < TONES.length; t++) {
    log(`scoring ${TONES[t].id}…`);
    await pause();
    const idx = items.map((_, i) => i).filter((i) => items[i].tone === t);
    const r: ToneResult = { id: TONES[t].id, a: TONES[t].a, b: TONES[t].b, pairs: N_PAIRS, words: cv(words, items, idx), length: cv(length, items, idx), kinds: {} };
    for (const { kind } of KINDS) {
      const s = sets[kind];
      if (!s) continue;
      const layers = s.map((vecs) => cv(vecs, items, idx));
      let best = 0;
      layers.forEach((x, l) => {
        if (x.paired > layers[best].paired || (x.paired === layers[best].paired && x.single > layers[best].single)) best = l;
      });
      r.kinds[kind] = { layers, best, luck: luck(s, items, idx, 10, 1000 + t) };
      await pause();
    }
    tones.push(r);
  }
  // does a tone's direction also light the other tones? (the best layer of the main kind, made from all its pairs)
  const main: Kind = sets.stateMean ? 'stateMean' : 'valMean';
  const crossTable = TONES.map((_, from) => {
    const layer = tones[from].kinds[main]!.best;
    const fromIdx = items.map((_, i) => i).filter((i) => items[i].tone === from);
    return TONES.map((__, to) => cross(sets[main]![layer], items, fromIdx, items.map((_, i) => i).filter((i) => items[i].tone === to)));
  });
  results = {
    what: 'loomz-tags tone test v1',
    run,
    when: new Date().toISOString(),
    model: MODEL,
    device,
    dtype,
    loadMs: Math.round(loadMs),
    outputs,
    tried,
    agent: navigator.userAgent,
    textMs: Math.round(all.reduce((a, f) => a + f.ms, 0) / all.length),
    pairsPerTone: N_PAIRS,
    graph,
    tones,
    crossKind: main,
    cross: crossTable,
  };
  send({ kind: 'results', results });
  render(tones, crossTable, main);
}

function render(tones: ToneResult[], crossTable: number[][], main: Kind) {
  const out = $('out');
  out.replaceChildren();
  out.append(el('h2', 'Results'));
  out.append(
    el(
      'p',
      'Each number is the share of held-out pairs where the direction put the two texts the right way round (a coin gets 50%). In brackets: texts judged one at a time. "Luck" is what the best layer reaches when the training labels are scrambled.',
      'note',
    ),
  );
  const table = el('table');
  const head = el('tr');
  ['tone', 'words alone', 'length alone', ...KINDS.filter((k) => tones[0].kinds[k.kind]).map((k) => k.name), 'luck'].forEach((h) => head.append(el('th', h)));
  table.append(head);
  for (const t of tones) {
    const row = el('tr');
    row.append(el('td', `${t.a} / ${t.b}`));
    row.append(el('td', `${pct(t.words.paired)} (${pct(t.words.single)})`));
    row.append(el('td', `${pct(t.length.paired)} (${pct(t.length.single)})`));
    let lucky = '';
    for (const { kind } of KINDS) {
      const k = t.kinds[kind];
      if (!k) continue;
      const b = k.layers[k.best];
      row.append(el('td', `${pct(b.paired)} (${pct(b.single)}) · layer ${k.best + 1}`));
      if (kind === main) lucky = `${pct(k.luck.mean)}, at most ${pct(k.luck.max)}`;
    }
    row.append(el('td', lucky));
    table.append(row);
  }
  out.append(table);
  out.append(el('h3', 'By layer (pairs the right way round)'));
  for (const t of tones) {
    const k = t.kinds[main];
    if (!k) continue;
    out.append(el('div', `${t.a} / ${t.b}: ${k.layers.map((x) => Math.round(x.paired * 100)).join(' ')}`, 'mono'));
  }
  out.append(el('h3', "Does one tone's direction also sort the other tones' pairs? (50% = no)"));
  const ct = el('table');
  const ch = el('tr');
  ['direction from ↓, read on →', ...tones.map((t) => t.id)].forEach((h) => ch.append(el('th', h)));
  ct.append(ch);
  crossTable.forEach((r, i) => {
    const row = el('tr');
    row.append(el('td', tones[i].id));
    r.forEach((x) => row.append(el('td', pct(x))));
    ct.append(row);
  });
  out.append(ct);
  $<HTMLButtonElement>('save').disabled = false;
  $<HTMLButtonElement>('copy').disabled = false;
  log('done. Press "download the results file" and send that file back.');
}

/** numbers as 16-bit steps of each vector's largest value, in base64: small enough to send, plenty for a direction */
function pack(vecs: Float32Array[]) {
  const d = vecs[0].length;
  const ints = new Int16Array(vecs.length * d);
  const scale: number[] = [];
  vecs.forEach((v, i) => {
    let m = 0;
    for (let j = 0; j < d; j++) m = Math.max(m, Math.abs(v[j]));
    scale.push(m);
    for (let j = 0; j < d; j++) ints[i * d + j] = m ? Math.round((v[j] / m) * 32767) : 0;
  });
  const bytes = new Uint8Array(ints.buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { rows: vecs.length, width: d, scale, int16: btoa(s) };
}

function file() {
  const all = feats as Features[];
  const L = all[0].stateMean.length;
  // every third layer of the states, counted from the last one; every layer of the (smaller) attention cache
  const keep = Array.from({ length: L }, (_, l) => l).filter((l) => (L - 1 - l) % 3 === 0);
  return {
    ...results,
    items,
    ids: all.map((f) => f.ids),
    features: {
      note: 'rows = texts in the order of `items`; value = int16 / 32767 * scale[row]',
      stateMean: Object.fromEntries(keep.map((l) => [l, pack(all.map((f) => f.stateMean[l]))])),
      valMean: Object.fromEntries(all[0].valMean.map((_, l) => [l, pack(all.map((f) => f.valMean[l]))])),
    },
  };
}

$('n').textContent = `${texts.length} texts (${N_PAIRS} pairs for each of ${TONES.length} tones), model ${MODEL}`;
/** what went wrong on the way, if a second try was needed */
const tried: string[] = [];

function start(device: RunRequest['device'], dtype: string | undefined) {
  $<HTMLButtonElement>('go').disabled = true;
  feats.length = 0;
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onerror = (e) => log(`worker error: ${e.message}`);
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data;
    if (m.type === 'status') log(m.text);
    else if (m.type === 'graph') {
      graph = m.info;
      log(`model file: ${m.info.read ? `${m.info.nodes} nodes read` : 'not read'}; layer states ${m.info.on ? `on (${m.info.states.length})` : 'off'}${m.info.note ? ` · ${m.info.note}` : ''}`);
      send({ kind: 'graph', graph });
    } else if (m.type === 'text') {
      feats[m.i] = m;
      $<HTMLProgressElement>('bar').value = (m.i + 1) / texts.length;
      if ((m.i + 1) % 16 === 0 || m.i === 0) log(`read ${m.i + 1} of ${texts.length} texts (${Math.round(m.ms)} ms for the last one)`);
    } else if (m.type === 'done') {
      worker.terminate();
      void analyse(m).catch((err) => log(`scoring failed: ${err instanceof Error ? err.message : String(err)}`));
    } else if (m.type === 'error') {
      worker.terminate();
      tried.push(`${device ?? 'auto'}${dtype ? ` ${dtype}` : ''}: ${m.text.slice(0, 400)}`);
      if (device !== 'wasm' && !dev) {
        // the graphics card path failed: the same file once more on the processor (slower, a few seconds a text)
        log(`that did not work (${m.text.slice(0, 200)}). Trying once more on the processor; this is slower…`);
        start('wasm', q.get('dtype') || 'q4');
        return;
      }
      log(`stopped: ${m.text}`);
      results = { what: 'loomz-tags tone test v1', run, failed: m.text, tried, model: MODEL, agent: navigator.userAgent, graph };
      send({ kind: 'failed', results });
      $<HTMLButtonElement>('copy').disabled = false;
      $<HTMLButtonElement>('go').disabled = false;
    }
  };
  const req: RunRequest = { type: 'run', model: MODEL, device, dtype, texts, states: q.get('states') !== '0' };
  worker.postMessage(req);
}
$<HTMLButtonElement>('go').onclick = () => start(dev === 'webgpu' || dev === 'wasm' ? dev : undefined, q.get('dtype') || undefined);
$<HTMLButtonElement>('save').onclick = () => {
  const blob = new Blob([JSON.stringify(file())], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tone-test-${run}.json`;
  a.click();
  log(`saved tone-test-${run}.json (${(blob.size / 1e6).toFixed(1)} MB)`);
};
$<HTMLButtonElement>('copy').onclick = async () => {
  await navigator.clipboard.writeText(JSON.stringify(results));
  log('summary copied (without the raw numbers)');
};
// for the page's own checks
(window as unknown as { __exp: object }).__exp = { results: () => results, file, feats };
