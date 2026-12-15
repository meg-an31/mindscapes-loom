/* The model, off the page's thread. transformers.js loads a small chat model (the weights come
   from Hugging Face into this browser's cache, never from our server) and streams one
   completion at a time; more requests wait in line. */
import { AutoModelForCausalLM, AutoTokenizer, InterruptableStoppingCriteria, Tensor, TextStreamer, env } from '@huggingface/transformers';
import type { PreTrainedModel, PreTrainedTokenizer } from '@huggingface/transformers';
import { STEER, layerStates, moreOutputs, readGraph, steerPatch } from './onnxgraph';
import { buildPrompt } from './prompt';
import { TurnStream } from './turnstream';
import { ALTS, type ChatTurn, type FromWorker, type GenOpts, type Inner, type ModelConfig, type ModelStatus, type ToWorker } from './protocol';

const ctx = self as unknown as { postMessage(m: FromWorker, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<ToWorker>) => void) | null };
const post = (m: FromWorker, transfer?: Transferable[]) => ctx.postMessage(m, transfer);

env.allowLocalModels = false;

let config: ModelConfig = { model: '', temperature: 0.7, maxNewTokens: 320, check: false, debug: false, inner: false, layer: 0 };
let tokenizing: Promise<PreTrainedTokenizer> | null = null;
let model: PreTrainedModel | null = null;
let loading: Promise<void> | null = null;

const status: ModelStatus = { state: 'idle', progress: 0, device: '', dtype: '', error: '', wrong: '', inner: null };
const say = (patch: Partial<ModelStatus>) => {
  Object.assign(status, patch);
  post({ type: 'status', status: { ...status } });
};
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/* ---- the model's inside: one layer's state as an output, and a push as an input ----
   The model file is never changed. When the library takes it out of this browser's cache, a few
   bytes are overwritten and a few are put after it on the way (see onnxgraph.ts): that asks the same
   weights for the state of one layer and lets a vector be added to it. If the model will not load
   that way it is tried with the state only, then as it is. */

/** 2: state + push, 1: state only, 0: the file as it is */
let level = 2;
/** the name the layer's state comes out under ('' = not asked for) */
let stateName = '';
let innerNote = '';
/** the model file was not in the cache: it is being fetched as it is (a second load can then ask for more) */
let missed = false;
let patched = false;
/** added to the layer's state at every token of the run in hand (null: nothing) */
let steerNow: Float32Array | null = null;

const browserCache = () => caches.open('transformers-cache');
env.useCustomCache = true;
env.customCache = {
  async match(key: string) {
    const hit = await (await browserCache()).match(key);
    if (!/\.onnx$/.test(String(key))) return hit;
    if (!hit) {
      if (/^https?:/.test(String(key))) missed = true;
      return hit;
    }
    if (!config.inner || level === 0) return hit;
    const blob = await hit.blob();
    const whole = (parts: BlobPart[]) => {
      const b = new Blob(parts);
      return new Response(b, { status: 200, headers: { 'content-length': String(b.size), 'content-type': 'application/octet-stream' } });
    };
    try {
      const g = readGraph(new Uint8Array(await blob.arrayBuffer()));
      const states = layerStates(g.nodes);
      if (!states.length) {
        innerNote = "the model file names its layers in a way this page does not know";
        return whole([blob]);
      }
      const layer = Math.min(config.layer, states.length - 1);
      const p = level === 2 ? steerPatch(g.nodes, layer) : null;
      patched = true;
      if (p) {
        stateName = p.state;
        return whole([blob.slice(0, p.at), p.bytes, blob.slice(p.at + p.bytes.length), p.tail]);
      }
      level = 1;
      stateName = states[layer];
      return whole([blob, moreOutputs([stateName])]);
    } catch (e) {
      innerNote = `the model file could not be read: ${why(e)}`;
      return whole([blob]);
    }
  },
  async put(key: string, response: Response) {
    await (await browserCache()).put(key, response);
  },
} as unknown as typeof env.customCache;

/** a tensor as far as this file reads one */
interface Out {
  dims: number[];
  location?: string;
  data: ArrayLike<number>;
  ort_tensor?: { getData?(): Promise<ArrayLike<number>> };
  dispose?(): void;
}
const sessionOf = (m: PreTrainedModel) => (m as unknown as { sessions: Record<string, { inputNames: string[]; outputNames: string[] }> }).sessions.model;
const widthOf = (m: PreTrainedModel) => Number((m.config as unknown as { hidden_size?: number }).hidden_size ?? 0);
const innerOf = (m: PreTrainedModel): Inner => {
  const s = sessionOf(m);
  const states = !!stateName && s.outputNames.includes(stateName);
  const m2 = /layers\.(\d+)\//.exec(stateName);
  return { layer: m2 ? Number(m2[1]) : 0, width: widthOf(m), states, steer: states && s.inputNames.includes(STEER) && widthOf(m) > 0, note: states ? '' : innerNote };
};
/** a tensor's numbers as 32-bit floats, fetched from the graphics card when they live there */
async function numbers(t: Out): Promise<Float32Array> {
  const raw = t.location === 'gpu-buffer' && t.ort_tensor?.getData ? await t.ort_tensor.getData() : t.data;
  return raw instanceof Float32Array ? raw : Float32Array.from(raw as ArrayLike<number>);
}

type Gpu = { requestAdapter(): Promise<object | null> };

/** WebGPU when the browser has it, else WASM on the CPU. On WebGPU the 4-bit weights run with 32-bit
    numbers (q4): the smaller 16-bit file (q4f16) wrote nonsense on the first card it met. */
async function pickDevice(): Promise<{ device: 'webgpu' | 'wasm'; dtype: string }> {
  if (config.device !== 'wasm') {
    try {
      const adapter = await (navigator as unknown as { gpu?: Gpu }).gpu?.requestAdapter();
      if (adapter) return { device: 'webgpu', dtype: config.dtype ?? 'q4' };
    } catch {
      /* no usable adapter */
    }
    if (config.device === 'webgpu') throw new Error('this browser has no WebGPU');
  }
  return { device: 'wasm', dtype: config.dtype ?? 'q8' };
}

/** The tokenizer is small and comes first: a prompt can be built (and shown) before the weights are here. */
function loadTokenizer(): Promise<PreTrainedTokenizer> {
  tokenizing ??= AutoTokenizer.from_pretrained(config.model).catch((e) => {
    tokenizing = null;
    throw e;
  });
  return tokenizing;
}

const CHECK: ChatTurn[] = [
  { role: 'user', content: 'What is the capital of France?' },
  { role: 'assistant', content: '' },
];

/** One easy question, likeliest tokens only. '' when the answer names Paris, else what was said:
    a model whose numbers come out wrong still streams text, and nothing else would tell. */
async function misreads(tok: PreTrainedTokenizer, m: PreTrainedModel): Promise<string> {
  const prompt = buildPrompt(tok, CHECK);
  let said = '';
  const streamer = new TextStreamer(tok, { skip_prompt: true, skip_special_tokens: true, callback_function: (t: string) => void (said += t) });
  await m.generate({ ...tok(prompt.text, { add_special_tokens: !prompt.templated }), max_new_tokens: 16, do_sample: false, streamer });
  return /paris/i.test(said) ? '' : said.trim().slice(0, 80) || '(nothing)';
}

function load(): Promise<void> {
  if (!loading) {
    loading = (async () => {
      say({ state: 'loading', progress: 0, error: '', wrong: '' });
      const { device, dtype } = await pickDevice();
      say({ device, dtype });
      const tok = await loadTokenizer();
      // the pill counts the weight files only
      const files = new Map<string, [number, number]>();
      let shown = 0;
      const progress_callback = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
        if (p.status !== 'progress' || !p.file || !p.total || !/\.onnx(_data)?$/.test(p.file)) return;
        files.set(p.file, [p.loaded ?? 0, p.total]);
        let got = 0;
        let all = 0;
        for (const [l, t] of files.values()) {
          got += l;
          all += t;
        }
        const pct = Math.floor((100 * got) / all);
        if (pct !== shown) say({ progress: (shown = pct) });
      };
      const opts = { device, dtype, progress_callback } as Parameters<typeof AutoModelForCausalLM.from_pretrained>[1];
      const fetchModel = async () => {
        for (;;) {
          patched = false;
          try {
            return await AutoModelForCausalLM.from_pretrained(config.model, opts);
          } catch (e) {
            // it would not load with what was asked of its file: ask for less
            if (!patched || level === 0) throw e;
            innerNote = `${level === 2 ? 'the model would not load with a push input' : 'the model would not load with its layer state as an output'} (${why(e).slice(0, 200)})`;
            level--;
            stateName = '';
          }
        }
      };
      let m = await fetchModel();
      if (config.inner && missed && !patched && level > 0) {
        // first visit: the file was fetched as it is and is in the cache now. Once more, with its inside asked for
        await (m as unknown as { dispose(): Promise<unknown> }).dispose();
        m = await fetchModel();
      }
      const inner = innerOf(m);
      const forward = m.forward.bind(m);
      m.forward = async (inputs) => {
        await breathe();
        // a patched model wants its push on every run: nothing (zeros) unless a reply is being pushed
        return forward(inner.steer ? { ...inputs, [STEER]: new Tensor('float32', steerNow ?? new Float32Array(inner.width), [inner.width]) } : inputs);
      };
      model = m;
      const wrong = config.check ? await misreads(tok, model) : '';
      say({ state: 'ready', progress: 100, wrong, inner });
    })().catch((e) => {
      loading = null;
      model = null;
      say({ state: 'error', error: why(e) });
      throw e;
    });
  }
  return loading;
}

/* While it writes, the model's loop waits on nothing but the model, and on wasm that wait lets no
   message in: a "stop" would only be heard after the last word. So one is let in before each token. */
const tick = new MessageChannel();
const breathe = () =>
  new Promise<void>((done) => {
    tick.port1.onmessage = () => done();
    tick.port2.postMessage(0);
  });

interface Job {
  id: number;
  turns: ChatTurn[];
  cancelled: boolean;
  /** a read: the conversation is read once and nothing is written */
  read?: boolean;
  steer?: Float32Array;
  opts?: GenOpts;
}

const RAW = { skip_special_tokens: false, clean_up_tokenization_spaces: false };
/** The two markers a ChatML template (Qwen's) puts around a turn, as token ids; null for other templates. */
function turnMarkers(tok: PreTrainedTokenizer): { start: number; end: number } | null {
  const idOf = (t: string) => {
    const id = (tok as unknown as { convert_tokens_to_ids(t: string): number }).convert_tokens_to_ids(t);
    return typeof id === 'number' && id >= 0 && tok.decode([id], RAW) === t ? id : -1;
  };
  const start = idOf('<|im_start|>');
  const end = idOf('<|im_end|>');
  return start >= 0 && end >= 0 ? { start, end } : null;
}

/** The ALTS likeliest tokens in one row of next-token scores, with their odds, and the odds of token `own`. */
function likeliest(row: Float32Array, own: number): { ids: number[]; p: number[]; ownP: number } {
  const ids: number[] = [];
  let max = -Infinity;
  for (let j = 0; j < row.length; j++) {
    const v = row[j];
    if (v > max) max = v;
    if (ids.length < ALTS || v > row[ids[ids.length - 1]]) {
      let k = ids.length < ALTS ? ids.length : ALTS - 1;
      while (k > 0 && row[ids[k - 1]] < v) k--;
      ids.splice(k, 0, j);
      if (ids.length > ALTS) ids.pop();
    }
  }
  let sum = 0;
  for (let j = 0; j < row.length; j++) sum += Math.exp(row[j] - max);
  return { ids, p: ids.map((j) => Math.exp(row[j] - max) / sum), ownP: own >= 0 && own < row.length ? Math.exp(row[own] - max) / sum : -1 };
}

/** Where each token sits in the text it was cut from: [start, end) pairs. A token whose letters are
    not found where the last one ended (half of a letter, a marker the text does not show) gets an empty span. */
function spansOf(tok: PreTrainedTokenizer, ids: number[], text: string): Int32Array {
  const spans = new Int32Array(ids.length * 2);
  let c = 0;
  for (let i = 0; i < ids.length; i++) {
    const piece = tok.decode([ids[i]], { skip_special_tokens: false, clean_up_tokenization_spaces: false });
    const at = piece ? text.indexOf(piece, c) : -1;
    if (at < 0 || at > c + 4) {
      spans[2 * i] = spans[2 * i + 1] = c;
      continue;
    }
    spans[2 * i] = at;
    spans[2 * i + 1] = c = at + piece.length;
  }
  return spans;
}

/** how many tokens are read in one go: every go hands back the next-word odds of each of its tokens, which is a lot of numbers */
const READ_CHUNK = 48;

/** Reads the conversation as the model would before answering, and hands back the layer's state at every token. */
async function read(job: Job) {
  const none = () => post({ type: 'read', id: job.id, ok: false, text: '', spans: new Int32Array(0), states: new Float32Array(0), width: 0, alts: [], altP: new Float32Array(0), ownP: new Float32Array(0) });
  // a read never starts the download
  if (!loading) return none();
  await loading.catch(() => {});
  const m = model;
  const inner = status.inner;
  if (job.cancelled || !m || !inner) return none();
  const tokenizer = await loadTokenizer();
  const prompt = buildPrompt(tokenizer, job.turns, config.system);
  const ids = Array.from(tokenizer(prompt.text, { add_special_tokens: !prompt.templated }).input_ids.data as BigInt64Array, Number);
  const W = inner.states ? inner.width : 0;
  const states = new Float32Array(ids.length * W);
  const T = ids.length;
  const altIds = new Int32Array(T * ALTS).fill(-1);
  const altP = new Float32Array(T * ALTS);
  const ownP = new Float32Array(T).fill(-1);
  let past: Record<string, Out> = {};
  const drop = (o: Record<string, Out>) => Object.values(o).forEach((t) => t.dispose?.());
  try {
    for (let start = 0; start < ids.length; start += READ_CHUNK) {
      // a reply asked for meanwhile goes first: this read gives way and is asked again later
      if (job.cancelled || queue.some((j) => !j.read)) return none();
      const chunk = ids.slice(start, start + READ_CHUNK);
      const out = (await m.forward({
        input_ids: new Tensor('int64', BigInt64Array.from(chunk, BigInt), [1, chunk.length]),
        attention_mask: new Tensor('int64', new BigInt64Array(start + chunk.length).fill(1n), [1, start + chunk.length]),
        ...(start ? { past_key_values: past } : {}),
      } as unknown as Parameters<PreTrainedModel['forward']>[0])) as unknown as Record<string, Out>;
      if (W) states.set(await numbers(out[stateName]), start * W);
      // the scores at a token are the model's guess at the NEXT one
      const logits = await numbers(out.logits);
      const V = out.logits.dims[2];
      for (let k = 0; k < chunk.length && start + k + 1 < T; k++) {
        const t = start + k + 1;
        const top = likeliest(logits.subarray(k * V, (k + 1) * V), ids[t]);
        altIds.set(top.ids, t * ALTS);
        altP.set(top.p, t * ALTS);
        ownP[t] = top.ownP;
      }
      // what the model keeps of the text so far goes into the next go
      const next: Record<string, Out> = {};
      for (const [name, t] of Object.entries(out)) {
        if (name.startsWith('present.')) next[name.replace('present', 'past_key_values')] = t;
        else t.dispose?.();
      }
      drop(past);
      past = next;
    }
  } finally {
    drop(past);
  }
  const spans = spansOf(tokenizer, ids, prompt.text);
  const alts = Array.from(altIds, (id) => (id < 0 ? '' : tokenizer.decode([id], RAW)));
  post({ type: 'read', id: job.id, ok: true, text: prompt.text, spans, states, width: W, alts, altP, ownP }, [spans.buffer, states.buffer, altP.buffer, ownP.buffer]);
}
const queue: Job[] = [];
let current: Job | null = null;
const stopper = new InterruptableStoppingCriteria();

async function run(job: Job) {
  const loaded = load();
  loaded.catch(() => {}); // it says so itself; the awaits below stop this reply
  const tokenizer = await loadTokenizer();
  const prompt = buildPrompt(tokenizer, job.turns, config.system);
  const inputs = tokenizer(prompt.text, { add_special_tokens: !prompt.templated });
  if (config.debug) post({ type: 'prompt', id: job.id, text: prompt.text, ids: Array.from(inputs.input_ids.data as BigInt64Array, Number), templated: prompt.templated });
  await loaded;
  if (job.cancelled || !model) return;
  if (status.error) say({ error: '' });
  const opts: GenOpts = job.opts ?? { temperature: config.temperature, repetition: 1.1, maxNewTokens: config.maxNewTokens, count: false };
  // A counted reply does not stop at the end of its turn: the model may close the turn and open the
  // next one itself. The markers are not words: they are read here and told to the page as a change of voice.
  const marks = opts.count && prompt.templated ? turnMarkers(tokenizer) : null;
  const special = new Set((tokenizer as unknown as { all_special_ids: number[] }).all_special_ids);
  let first = true;
  const stream = new TurnStream(tokenizer, marks, special, {
    text(text) {
      if (first) {
        // the open turn lost its trailing spaces to the prompt and still has them on the page
        if (prompt.trimmed) text = text.replace(/^[ \t]+/, '');
        if (!text) return;
        first = false;
      }
      if (!job.cancelled) post({ type: 'chunk', id: job.id, text });
    },
    turn(role) {
      first = false;
      if (!job.cancelled) post({ type: 'turn', id: job.id, role });
    },
  });
  const streamer = new TextStreamer(tokenizer, {
    skip_prompt: true,
    callback_function: () => {},
    token_callback_function: (tokens: bigint[]) => {
      for (const big of tokens) stream.push(Number(big));
      // a counted reply stops after that many tokens of text, whatever markers came between
      if (opts.count && stream.words >= opts.maxNewTokens) stopper.interrupt();
    },
  });
  stopper.reset();
  steerNow = job.steer && status.inner?.steer && job.steer.length === status.inner.width ? job.steer : null;
  const endOfText = marks ? [...special].filter((id) => id !== marks.start && id !== marks.end) : [];
  await model.generate({
    ...inputs,
    // (room for the markers of a counted reply, which are not counted)
    max_new_tokens: opts.maxNewTokens + (marks ? 16 : 0),
    // asked to carry on a turn that reads as finished, the model would stop at once: make it say something
    min_new_tokens: prompt.continues ? Math.min(2, opts.maxNewTokens) : 0,
    do_sample: opts.temperature > 0,
    temperature: opts.temperature > 0 ? opts.temperature : 1,
    top_k: 20,
    repetition_penalty: opts.repetition,
    // across turns: only the end of the whole text stops the model, not the end of a turn
    ...(marks && endOfText.length ? { eos_token_id: endOfText } : {}),
    streamer,
    stopping_criteria: stopper,
  });
}

async function pump() {
  if (current) return;
  while ((current = queue.shift() ?? null)) {
    const job = current;
    let failed = false;
    if (job.read) {
      try {
        await read(job);
      } catch (e) {
        if (config.debug) console.warn('[loom] read failed', e);
        post({ type: 'read', id: job.id, ok: false, text: '', spans: new Int32Array(0), states: new Float32Array(0), width: 0, alts: [], altP: new Float32Array(0), ownP: new Float32Array(0) });
      }
      continue;
    }
    try {
      await run(job);
    } catch (e) {
      failed = true;
      // a failed load has already said so
      if (status.state === 'ready') say({ error: why(e) });
    } finally {
      steerNow = null;
    }
    post({ type: 'done', id: job.id, failed });
  }
}

ctx.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') config = m.config;
  else if (m.type === 'load') load().catch(() => {});
  else if (m.type === 'generate') {
    queue.push({ id: m.id, turns: m.turns, cancelled: false, steer: m.steer, opts: m.opts });
    void pump();
  } else if (m.type === 'read') {
    queue.push({ id: m.id, turns: m.turns, cancelled: false, read: true });
    void pump();
  } else if (m.type === 'cancel') {
    const waiting = queue.findIndex((j) => j.id === m.id);
    if (waiting >= 0) queue.splice(waiting, 1);
    else if (current?.id === m.id) {
      current.cancelled = true;
      stopper.interrupt();
    }
  }
};
