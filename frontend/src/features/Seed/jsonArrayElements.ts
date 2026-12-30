/**
 * Cuts a JSON array into its elements as the bytes stream past, without ever
 * parsing it or holding more than one element.
 *
 * A conversation export is one enormous array: every ChatGPT conversation, or
 * every message of a Discord channel. `JSON.parse` on a few hundred megabytes
 * is how a phone tab dies, and nothing here needs the values -- only to know
 * where one element ends and the next begins, so they can be regrouped into
 * smaller arrays. That is a question of brackets and quotes, answered a byte
 * at a time.
 *
 * It works on bytes rather than text because every character that matters is
 * ASCII, and no byte of a multi-byte UTF-8 character can be mistaken for one.
 */
import { concatBytes } from './exportZipReader';

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const SPACE = 0x20;
/** The UTF-8 byte-order mark's three bytes, which may open a file. */
const BOM = [0xef, 0xbb, 0xbf];

/**
 * What the bytes have turned out to be so far: nothing decisive yet, an array
 * (still open or closed), or something that does not start with `[`.
 */
export type JsonArrayShape = 'pending' | 'array' | 'not_array';

type Mode = 'start' | 'gap' | 'element' | 'done';

function isBlank(byte: number): boolean {
  return byte <= SPACE || BOM.includes(byte);
}

/** Splits a streamed top-level JSON array into the bytes of each element. */
export class JsonArraySplitter {
  private mode: Mode = 'start';
  private arraySeen = false;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private pieces: Uint8Array[] = [];

  constructor(private readonly onElement: (_element: Uint8Array) => void) {}

  /** What the stream has turned out to be so far. */
  get shape(): JsonArrayShape {
    if (this.arraySeen) return 'array';
    return this.mode === 'done' ? 'not_array' : 'pending';
  }

  /** Whether the array's closing bracket has been read. */
  get closed(): boolean {
    return this.arraySeen && this.mode === 'done';
  }

  /** Feed the next run of bytes; elements completed by it are handed over. */
  push(chunk: Uint8Array): void {
    let at = 0;
    while (at < chunk.length && this.mode !== 'done') {
      if (this.mode === 'start') at = this.readStart(chunk, at);
      else if (this.mode === 'gap') at = this.readGap(chunk, at);
      else at = this.readElement(chunk, at);
    }
  }

  private readStart(chunk: Uint8Array, at: number): number {
    const byte = chunk[at] ?? SPACE;
    if (isBlank(byte)) return at + 1;
    this.arraySeen = byte === OPEN_BRACKET;
    this.mode = this.arraySeen ? 'gap' : 'done';
    return at + 1;
  }

  private readGap(chunk: Uint8Array, at: number): number {
    const byte = chunk[at] ?? SPACE;
    if (isBlank(byte) || byte === COMMA) return at + 1;
    if (byte === CLOSE_BRACKET) {
      this.mode = 'done';
      return at + 1;
    }
    this.mode = 'element';
    this.depth = 0;
    return at;
  }

  /** Read on through one element; returns where the next read starts. */
  private readElement(chunk: Uint8Array, from: number): number {
    let at = from;
    while (at < chunk.length) {
      if (this.inString) {
        at = this.skipString(chunk, at);
      } else {
        const end = this.readStructure(chunk[at] ?? SPACE, at);
        if (end >= 0) {
          this.finishElement(chunk.subarray(from, end));
          return end;
        }
        at += 1;
      }
    }
    this.pieces.push(chunk.slice(from));
    return chunk.length;
  }

  /** Run past the string's closing quote, or to the end of the chunk. */
  private skipString(chunk: Uint8Array, from: number): number {
    let at = from;
    for (; at < chunk.length; at += 1) {
      const byte = chunk[at];
      if (this.escaped) this.escaped = false;
      else if (byte === BACKSLASH) this.escaped = true;
      else if (byte === QUOTE) {
        this.inString = false;
        return at + 1;
      }
    }
    return at;
  }

  /**
   * Account for one byte outside a string. Returns where the element ends when
   * this byte ends it (exclusive), or -1 while it carries on.
   */
  private readStructure(byte: number, at: number): number {
    if (byte === QUOTE) {
      this.inString = true;
    } else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
      this.depth += 1;
    } else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
      // At depth 0 this is the array's own bracket: a bare value just ended.
      if (this.depth === 0) return at;
      this.depth -= 1;
      if (this.depth === 0) return at + 1;
    } else if (byte === COMMA && this.depth === 0) {
      return at;
    }
    return -1;
  }

  private finishElement(last: Uint8Array): void {
    const element = this.pieces.length === 0 ? last.slice() : concatBytes([...this.pieces, last]);
    this.pieces = [];
    this.mode = 'gap';
    this.onElement(element);
  }
}
