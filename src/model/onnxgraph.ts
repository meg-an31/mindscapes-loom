/* The few parts of an ONNX file this page needs, read straight from its bytes (protobuf) without
   unpacking the weights: the names of the graph's nodes, and a way to ask for more outputs. */

export interface GraphNode {
  op: string;
  name: string;
  inputs: string[];
  outputs: string[];
  /** where the first output's name sits in the file: [start, end) */
  outAt: [number, number];
}

const utf8 = new TextDecoder();

/** One protobuf message's fields, in order: [field number, wire type, start, end, cut] (start..end =
    the payload for length-delimited fields; for the others `end` is where the next field begins).
    `cut`: the payload runs past the bytes we hold (only the start of a file was read); it is the last one. */
function* fields(b: Uint8Array, from: number, to: number): Generator<[number, number, number, number, boolean]> {
  let p = from;
  const varint = () => {
    let v = 0;
    let mul = 1;
    for (;;) {
      const byte = b[p++];
      v += (byte & 0x7f) * mul;
      if (byte < 0x80) return v;
      mul *= 128;
    }
  };
  while (p < to) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      const s = p;
      varint();
      yield [field, wire, s, p, false];
    } else if (wire === 1) {
      yield [field, wire, p, (p += 8), false];
    } else if (wire === 5) {
      yield [field, wire, p, (p += 4), false];
    } else if (wire === 2) {
      const len = varint();
      const s = p;
      p += len;
      if (p > to) {
        yield [field, wire, s, to, true];
        return;
      }
      yield [field, wire, s, p, false];
    } else throw new Error(`not an ONNX file: wire type ${wire} at byte ${p}`);
  }
}

const text = (b: Uint8Array, s: number, e: number) => utf8.decode(b.subarray(s, e));

/**
 * Every node of the model's graph, and the names of the graph's own inputs and outputs. `b` may be
 * only the start of the file: the nodes come first and the weights after them. `complete` says
 * every node was read (the bytes ran out in the weights or later, not in the node list).
 */
export function readGraph(b: Uint8Array): { nodes: GraphNode[]; inputs: string[]; outputs: string[]; complete: boolean } {
  let complete = true;
  const nodes: GraphNode[] = [];
  const inputs: string[] = [];
  const outputs: string[] = [];
  const named = (s: number, e: number) => {
    for (const [f, w, a, z] of fields(b, s, e)) if (f === 1 && w === 2) return text(b, a, z);
    return '';
  };
  // ModelProto.graph = 7; GraphProto: node = 1, input = 11, output = 12 (initializer = 5: the weights, skipped)
  for (const [mf, mw, gs, ge] of fields(b, 0, b.length)) {
    if (mf !== 7 || mw !== 2) continue;
    for (const [f, w, s, e, cut] of fields(b, gs, ge)) {
      if (cut) {
        // a node cut in half, or nothing but nodes so far: there may be more of them
        if (f === 1 || !nodes.length) complete = false;
        break;
      }
      if (w !== 2) continue;
      if (f === 1) {
        const n: GraphNode = { op: '', name: '', inputs: [], outputs: [], outAt: [0, 0] };
        // NodeProto: input = 1, output = 2, name = 3, op_type = 4
        for (const [nf, nw, a, z] of fields(b, s, e)) {
          if (nw !== 2) continue;
          if (nf === 1) n.inputs.push(text(b, a, z));
          else if (nf === 2) {
            if (!n.outputs.length) n.outAt = [a, z];
            n.outputs.push(text(b, a, z));
          }
          else if (nf === 3) n.name = text(b, a, z);
          else if (nf === 4) n.op = text(b, a, z);
        }
        nodes.push(n);
      } else if (f === 11) inputs.push(named(s, e));
      else if (f === 12) outputs.push(named(s, e));
    }
  }
  return { nodes, inputs, outputs, complete };
}

/**
 * The model's running state after each layer: the output of the last "add" directly in a layer
 * (`/model/layers.N/Add_1`: what the layer hands on). [] when the file names its nodes another way.
 */
export function layerStates(nodes: GraphNode[]): string[] {
  const best = new Map<number, { k: number; out: string }>();
  for (const n of nodes) {
    const m = /^\/model\/layers\.(\d+)\/Add(?:_(\d+))?$/.exec(n.name);
    if (!m || n.op !== 'Add' || !n.outputs[0]) continue;
    const layer = Number(m[1]);
    const k = Number(m[2] ?? 0);
    if (!best.has(layer) || best.get(layer)!.k < k) best.set(layer, { k, out: n.outputs[0] });
  }
  return [...best.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v.out);
}

const varintBytes = (v: number) => {
  const out: number[] = [];
  while (v >= 0x80) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
};
const lenField = (field: number, payload: number[]) => [field * 8 + 2, ...varintBytes(payload.length), ...payload];

/**
 * Bytes that, put after an ONNX file, make these inner tensors outputs of the model too. A protobuf
 * reader merges a message that comes twice, so a second small "graph" holding only output names adds
 * to the first one's list: the weights are not read, copied or changed.
 */
export function moreOutputs(names: string[]): Uint8Array {
  const enc = new TextEncoder();
  const graph: number[] = [];
  for (const name of names) graph.push(...lenField(12, lenField(1, [...enc.encode(name)])));
  return new Uint8Array(lenField(7, graph));
}

/**
 * A way to push on one layer's state while the model runs, without rewriting the file: that layer's
 * last "add" is made to write under another name of the same length (so no length in the file
 * changes: `at` and `bytes` say which bytes to overwrite), and the bytes in `tail`, put after the
 * file, add a new input `steer`, one more "add" (the layer's state + steer, written under the old
 * name, which everything after it still reads) and the state before the push as an output.
 */
export function steerPatch(nodes: GraphNode[], layer: number): { at: number; bytes: Uint8Array; tail: Uint8Array; state: string } | null {
  let node: GraphNode | undefined;
  let k = -1;
  for (const n of nodes) {
    const m = /^\/model\/layers\.(\d+)\/Add(?:_(\d+))?$/.exec(n.name);
    if (!m || n.op !== 'Add' || Number(m[1]) !== layer || !n.outputs[0]) continue;
    if (Number(m[2] ?? 0) > k) {
      k = Number(m[2] ?? 0);
      node = n;
    }
  }
  if (!node) return null;
  const enc = new TextEncoder();
  const old = node.outputs[0];
  // same length, and a name nothing else has
  const renamed = `${old.slice(0, -1)}~`;
  const bytes = enc.encode(renamed);
  if (bytes.length !== node.outAt[1] - node.outAt[0] || nodes.some((n) => n.outputs.includes(renamed))) return null;
  const str = (field: number, v: string) => lenField(field, [...enc.encode(v)]);
  // NodeProto: input = 1, output = 2, name = 3, op_type = 4
  const add = [...str(1, renamed), ...str(1, STEER), ...str(2, old), ...str(3, '/loom/steer'), ...str(4, 'Add')];
  // ValueInfoProto: name = 1, type = 2 { tensor_type = 1 { elem_type = 1: FLOAT (1) } }
  const input = [...str(1, STEER), ...lenField(2, lenField(1, [8, 1]))];
  // GraphProto: node = 1, input = 11, output = 12
  const graph = [...lenField(1, add), ...lenField(11, input), ...lenField(12, str(1, renamed))];
  return { at: node.outAt[0], bytes, tail: new Uint8Array(lenField(7, graph)), state: renamed };
}

/** the name of the input a patched model takes its push from */
export const STEER = 'steer';
