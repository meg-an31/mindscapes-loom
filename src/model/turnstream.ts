/* A reply as it comes out of the model, token by token. Most tokens are text. In a counted reply the
   model may also close its turn and open the next one itself: those markers are not text, they are
   read here and reported as a change of voice. */

export interface TokenReader {
  decode(ids: number[], opts: { skip_special_tokens: boolean; clean_up_tokenization_spaces: boolean }): string;
}
const RAW = { skip_special_tokens: false, clean_up_tokenization_spaces: false };

export class TurnStream {
  /** the tokens of the turn being written, and how much of their text has been handed on */
  private turn: number[] = [];
  private sent = 0;
  /** the tokens after a start marker: the name of the voice, up to its line end */
  private header: number[] | null = null;
  /** the turn was closed and the next one has not started: what comes between is not text */
  private closed = false;
  /** how many tokens of text have come */
  words = 0;

  private tok: TokenReader;
  /** the turn markers' token ids (null: this reply stops at the end of its turn, so none can come) */
  private marks: { start: number; end: number } | null;
  private special: Set<number>;
  private on: { text(t: string): void; turn(role: string): void };

  constructor(tok: TokenReader, marks: { start: number; end: number } | null, special: Set<number>, on: { text(t: string): void; turn(role: string): void }) {
    this.tok = tok;
    this.marks = marks;
    this.special = special;
    this.on = on;
  }

  push(id: number) {
    const { marks } = this;
    if (marks && id === marks.end) this.closed = true;
    else if (marks && id === marks.start) this.header = [];
    else if (this.header) {
      this.header.push(id);
      const name = this.tok.decode(this.header, RAW);
      if (!name.includes('\n')) return;
      this.header = null;
      this.closed = false;
      this.turn = [];
      this.sent = 0;
      this.on.turn(name.trim());
    } else if (this.special.has(id) || this.closed) {
      // other markers never show; nor does the line break between the end of one turn and the start of the next
    } else {
      this.turn.push(id);
      const text = this.tok.decode(this.turn, RAW);
      // half a letter (a character made of several tokens) waits for its other half
      if (!text.endsWith('\uFFFD')) {
        this.on.text(text.slice(this.sent));
        this.sent = text.length;
      }
      this.words++;
    }
  }
}
