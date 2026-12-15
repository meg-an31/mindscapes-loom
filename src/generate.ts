import { generate, type GenerateOpts } from './api';
import type { Piece } from './store';

/* The model: the Loom API's engine (see api.ts). The engines are base models: they carry plain
   text on, so the conversation goes to them as the one text it is, nothing added. */

export interface StreamHandle {
  cancel(): void;
}

/** The text the engine carries on: the pieces, one after the other. */
export function contextOf(pieces: Pick<Piece, 'text'>[]): string {
  return pieces.map((p) => p.text).join('');
}

/** Streams the engine's continuation of the text. */
export function streamCompletion(pieces: Piece[], onChunk: (chunk: string) => void, onDone: (failed: boolean) => void, opts: GenerateOpts = {}): StreamHandle {
  const text = contextOf(pieces);
  // Base models (BPE) degrade sharply on a trailing space (left behind when forking at a word): normal
  // English words are leading-space tokens, so a trailing space forces spaceless digits / quiz templates.
  // The trailing spaces are left off on the wire; the engine is told whether its words need a space before them.
  const sent = /\S[ \t]+$/.test(text) ? text.replace(/[ \t]+$/, '') : text;
  const leadingSpace = text ? !/\s$/.test(text) : undefined;
  return generate(sent, onChunk, onDone, { ...opts, leadingSpace });
}
