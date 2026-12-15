/* Messages between the tone test's page and its worker. */

export interface RunRequest {
  type: 'run';
  model: string;
  device?: 'webgpu' | 'wasm';
  dtype?: string;
  texts: string[];
  /** try to read the model's running state after each layer (asks the model file for more outputs) */
  states: boolean;
}

export interface GraphInfo {
  /** the model file was found in this browser's cache and read */
  read: boolean;
  bytes: number;
  nodes: number;
  /** how many nodes of each kind (the 12 commonest) */
  ops: Record<string, number>;
  /** names of the "add" nodes of the first layer, to find the states by hand if the usual names are missing */
  sample: string[];
  /** the tensors asked for as layer states */
  states: string[];
  /** the loaded model really hands them back */
  on: boolean;
  note: string;
}

export interface Features {
  type: 'text';
  i: number;
  ids: number[];
  ms: number;
  /** per layer, the cached "value" numbers: mean over the text's tokens, and at its last token */
  valMean: Float32Array[];
  valLast: Float32Array[];
  /** per layer, the running state (empty when the model file would not give it) */
  stateMean: Float32Array[];
  stateLast: Float32Array[];
}

export type FromWorker =
  | { type: 'status'; text: string }
  | { type: 'graph'; info: GraphInfo }
  | Features
  | { type: 'done'; device: string; dtype: string; loadMs: number; outputs: string[] }
  | { type: 'error'; text: string };
