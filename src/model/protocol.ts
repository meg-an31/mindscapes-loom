/* What the page and the model worker say to each other. */

export interface ModelConfig {
  /** a Hugging Face repo with ONNX weights; they go from Hugging Face straight into this browser */
  model: string;
  /** which weight file (q4f16, q4, q8, fp32...); left out, the worker picks one for the device */
  dtype?: string;
  /** left out: WebGPU when the browser has it, else WASM */
  device?: 'webgpu' | 'wasm';
  /** left out: the model's own default system prompt; 'none': no system turn; anything else: that text */
  system?: string;
  /** 0 = always the likeliest token */
  temperature: number;
  maxNewTokens: number;
  /** after loading, ask the model one easy question: some graphics cards run it and get the numbers wrong */
  check: boolean;
  /** send each prompt back to the page, as text and as token ids */
  debug: boolean;
  /** ask the model file for one layer's state, and a way to push on it (false: load the file as it is) */
  inner: boolean;
  /** which layer is read and pushed, counted from 0 */
  layer: number;
}

/** What the loaded model lets us do with its inside. */
export interface Inner {
  layer: number;
  /** how many numbers a layer's state has */
  width: number;
  /** the state of that layer can be read */
  states: boolean;
  /** a push can be added to it while the model writes */
  steer: boolean;
  /** why not, when not */
  note: string;
}

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  /** 0..100 while the weights download */
  progress: number;
  device: string;
  dtype: string;
  /** why loading failed, or why the last reply stopped short */
  error: string;
  /** the model loaded but failed its check: what it answered */
  wrong: string;
  /** set once the model is loaded */
  inner: Inner | null;
}

/** How one reply is written. */
export interface GenOpts {
  /** 0 = always the likeliest token */
  temperature: number;
  /** 1 = off; above 1 the model is held back from repeating itself */
  repetition: number;
  maxNewTokens: number;
  /** a fixed number of tokens is asked for: the model does not stop at the end of its turn, and may start the next one itself */
  count: boolean;
}

export type ToWorker =
  | { type: 'init'; config: ModelConfig }
  | { type: 'load' }
  | { type: 'generate'; id: number; turns: ChatTurn[]; opts?: GenOpts; /** added to the layer's state at every token (its length = the layer's width) */ steer?: Float32Array }
  /** read the conversation once, writing nothing: the layer's state at every token */
  | { type: 'read'; id: number; turns: ChatTurn[] }
  | { type: 'cancel'; id: number };

export type FromWorker =
  | { type: 'status'; status: ModelStatus }
  | { type: 'prompt'; id: number; text: string; ids: number[]; templated: boolean }
  | { type: 'chunk'; id: number; text: string }
  | { type: 'done'; id: number; failed: boolean }
  /** the model ended its turn and started another one itself, in this voice (the template's word for it: assistant, user…) */
  | { type: 'turn'; id: number; role: string }
  /**
   * text: the prompt as the model read it. spans: per token, where it sits in that text [start, end).
   * states: per token, `width` numbers (width 0: this model does not give its states).
   * alts: per token, the ALTS tokens the model thought likeliest there, with their odds (altP), and
   * the odds it gave the token that is there (ownP). The first token has none (-1).
   */
  | { type: 'read'; id: number; ok: boolean; text: string; spans: Int32Array; states: Float32Array; width: number; alts: string[]; altP: Float32Array; ownP: Float32Array };

/** how many likeliest tokens a read hands back for each place */
export const ALTS = 6;
