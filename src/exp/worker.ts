/* The tone test's model, off the page's thread. It reads each text once (nothing is written) and
   hands back inner numbers: the cached attention "values" of every layer, and, when the model file
   lets us, the running state after every layer. The weights stay in this browser. */
import { AutoModelForCausalLM, AutoTokenizer, env } from '@huggingface/transformers';
import type { PreTrainedModel } from '@huggingface/transformers';
import { layerStates, moreOutputs, readGraph } from '../model/onnxgraph';
import type { FromWorker, GraphInfo, RunRequest } from './protocol';

const ctx = self as unknown as { postMessage(m: FromWorker, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<RunRequest>) => void) | null };
const say = (text: string) => ctx.postMessage({ type: 'status', text });
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

env.allowLocalModels = false;

const graph: GraphInfo = { read: false, bytes: 0, nodes: 0, ops: {}, sample: [], states: [], on: false, note: '' };
let wantStates = true;
/** the model file was not in the cache yet: it is being fetched as it is, and can be asked for states on a second load */
let missed = false;

/* The library's file cache, with one change: when the model file comes out of it, a few bytes are
   put after it that name the layer states as outputs (see moreOutputs). The cached file itself is
   never changed, and the changed copy is never put back. */
const browser = () => caches.open('transformers-cache');
env.useCustomCache = true;
env.customCache = {
  async match(key: string) {
    const hit = await (await browser()).match(key);
    if (!/\.onnx$/.test(String(key))) return hit;
    if (!hit) {
      if (/^https?:/.test(String(key))) missed = true;
      return hit;
    }
    if (!wantStates) return hit;
    const blob = await hit.blob();
    const plain = () => new Response(blob, { status: 200, headers: { 'content-length': String(blob.size), 'content-type': 'application/octet-stream' } });
    try {
      say('reading the model file for its layer names…');
      const g = readGraph(new Uint8Array(await blob.arrayBuffer()));
      const counts: Record<string, number> = {};
      for (const n of g.nodes) counts[n.op] = (counts[n.op] ?? 0) + 1;
      graph.read = true;
      graph.bytes = blob.size;
      graph.nodes = g.nodes.length;
      graph.ops = Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 12));
      graph.sample = g.nodes.filter((n) => /layers\.0\b/.test(n.name) && /Add|add/.test(n.op + n.name)).map((n) => `${n.op} ${n.name} -> ${n.outputs[0]}`).slice(0, 40);
      graph.states = layerStates(g.nodes).filter((n) => !g.outputs.includes(n));
      if (!graph.states.length) {
        graph.note = 'no layer states found under the usual names';
        return plain();
      }
      const extra = moreOutputs(graph.states);
      const both = new Blob([blob, extra]);
      return new Response(both, { status: 200, headers: { 'content-length': String(both.size), 'content-type': 'application/octet-stream' } });
    } catch (e) {
      graph.note = `could not read the model file: ${why(e)}`;
      return plain();
    }
  },
  async put(key: string, response: Response) {
    await (await browser()).put(key, response);
  },
} as unknown as typeof env.customCache;

type Gpu = { requestAdapter(): Promise<object | null> };
async function pickDevice(req: RunRequest): Promise<{ device: 'webgpu' | 'wasm'; dtype: string }> {
  if (req.device !== 'wasm') {
    try {
      const adapter = await (navigator as unknown as { gpu?: Gpu }).gpu?.requestAdapter();
      if (adapter) return { device: 'webgpu', dtype: req.dtype ?? 'q4' };
    } catch {
      /* no usable adapter */
    }
    if (req.device === 'webgpu') throw new Error('this browser has no WebGPU');
  }
  return { device: 'wasm', dtype: req.dtype ?? 'q8' };
}

/** what a run hands back, as far as this file needs it */
interface Out {
  dims: number[];
  location?: string;
  data: ArrayLike<number>;
  ort_tensor?: { getData?(): Promise<ArrayLike<number>> };
  dispose?(): void;
}

const half = (h: number) => {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  return s * (e === 0 ? f * 2 ** -24 : e === 31 ? (f ? NaN : Infinity) : (1 + f / 1024) * 2 ** (e - 15));
};
/** a tensor's numbers as 32-bit floats, fetched from the graphics card when they live there */
async function numbers(t: Out): Promise<Float32Array> {
  const raw = t.location === 'gpu-buffer' && t.ort_tensor?.getData ? await t.ort_tensor.getData() : t.data;
  if (raw instanceof Float32Array) return raw;
  // 16-bit floats come as their bit patterns in some browsers
  if (raw instanceof Uint16Array) return Float32Array.from(raw, half);
  return Float32Array.from(raw as ArrayLike<number>);
}

/** [1, tokens, width] -> the mean over tokens and the last token's row */
function poolState(x: Float32Array, dims: number[]) {
  const [, T, W] = dims;
  const mean = new Float32Array(W);
  for (let t = 0; t < T; t++) for (let j = 0; j < W; j++) mean[j] += x[t * W + j] / T;
  return { mean, last: x.slice((T - 1) * W, T * W) };
}
/** [1, heads, tokens, width] -> per head, the mean over tokens and the last token's row, side by side */
function poolValues(x: Float32Array, dims: number[]) {
  const [, H, T, W] = dims;
  const mean = new Float32Array(H * W);
  const last = new Float32Array(H * W);
  for (let h = 0; h < H; h++)
    for (let t = 0; t < T; t++)
      for (let j = 0; j < W; j++) {
        const v = x[(h * T + t) * W + j];
        mean[h * W + j] += v / T;
        if (t === T - 1) last[h * W + j] = v;
      }
  return { mean, last };
}

async function load(req: RunRequest, device: string, dtype: string): Promise<PreTrainedModel> {
  let last = -1;
  return AutoModelForCausalLM.from_pretrained(req.model, {
    device: device as 'webgpu' | 'wasm',
    dtype: dtype as 'q4',
    progress_callback: (p: { status?: string; progress?: number; file?: string }) => {
      const pct = Math.floor(p.progress ?? 0);
      if (p.status === 'progress' && /\.onnx/.test(p.file ?? '') && pct !== last && pct % 25 === 0) say(`loading the model: ${(last = pct)}%`);
    },
  });
}

ctx.onmessage = async (e) => {
  const req = e.data;
  if (req.type !== 'run') return;
  try {
    wantStates = req.states;
    const { device, dtype } = await pickDevice(req);
    say(`loading the tokenizer and the model (${device}, ${dtype})…`);
    const t0 = performance.now();
    const tok = await AutoTokenizer.from_pretrained(req.model);
    const names = (m: PreTrainedModel) => (m as unknown as { sessions: Record<string, { outputNames: string[] }> }).sessions.model.outputNames;
    let model: PreTrainedModel;
    try {
      model = await load(req, device, dtype);
    } catch (err) {
      if (!wantStates || !graph.states.length) throw err;
      // the model would not load with the extra outputs: once more, as it is
      graph.note = `with the layer states asked for, the model did not load (${why(err).slice(0, 300)}); loaded as it is`;
      wantStates = false;
      model = await load(req, device, dtype);
    }
    if (wantStates && missed && !graph.read) {
      // first visit: the file was fetched as it is. It is in the cache now, so load once more with the states
      say('the model file is in the cache now; loading it once more with the layer states…');
      await (model as unknown as { dispose(): Promise<unknown> }).dispose();
      try {
        model = await load(req, device, dtype);
      } catch (err) {
        graph.note = `second load failed (${why(err).slice(0, 300)}); loaded as it is`;
        wantStates = false;
        model = await load(req, device, dtype);
      }
    }
    const outNames = names(model);
    const stateNames = graph.states.filter((n) => outNames.includes(n));
    graph.on = stateNames.length > 0;
    ctx.postMessage({ type: 'graph', info: { ...graph } });
    const loadMs = performance.now() - t0;
    const layers = outNames.filter((n) => /^present\.\d+\.value$/.test(n)).length;
    say(`model ready: ${layers} layers; layer states ${graph.on ? 'on' : 'off'}. Reading ${req.texts.length} texts…`);
    for (let i = 0; i < req.texts.length; i++) {
      const s0 = performance.now();
      const enc = tok(req.texts[i]) as { input_ids: { data: ArrayLike<bigint | number> }; attention_mask: unknown };
      const out = (await (model as unknown as { forward(x: object): Promise<Record<string, Out>> }).forward({ input_ids: enc.input_ids, attention_mask: enc.attention_mask })) as Record<string, Out>;
      const valMean: Float32Array[] = [];
      const valLast: Float32Array[] = [];
      const stateMean: Float32Array[] = [];
      const stateLast: Float32Array[] = [];
      for (let l = 0; l < layers; l++) {
        const t = out[`present.${l}.value`];
        const p = poolValues(await numbers(t), t.dims);
        valMean.push(p.mean);
        valLast.push(p.last);
      }
      for (const n of stateNames) {
        const p = poolState(await numbers(out[n]), out[n].dims);
        stateMean.push(p.mean);
        stateLast.push(p.last);
      }
      for (const t of Object.values(out)) t.dispose?.();
      const ids = Array.from(enc.input_ids.data, Number);
      ctx.postMessage({ type: 'text', i, ids, ms: performance.now() - s0, valMean, valLast, stateMean, stateLast });
    }
    ctx.postMessage({ type: 'done', device, dtype, loadMs, outputs: outNames.filter((n) => !/^present\./.test(n)) });
  } catch (err) {
    ctx.postMessage({ type: 'graph', info: { ...graph } });
    ctx.postMessage({ type: 'error', text: why(err) });
  }
};
