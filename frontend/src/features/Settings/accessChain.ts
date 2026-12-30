/**
 * The device's own check of "Who has read your Corpus" (#3886).
 *
 * The vault's access log is hash-chained: each row's ``prev`` is the SHA-256 of
 * the previous row's canonical JSON -- sorted keys, no whitespace, non-ASCII
 * escaped as ``\uXXXX`` (Python's ``ensure_ascii``), and ``operator_reason``
 * present only on a row written under an operator grant (Creek-Vault#2210,
 * #2213). The app keeps a copy; this device remembers the head it was last
 * shown. On the next view the server sends that head's own row and the rows
 * after it, and the device re-hashes them here, itself, so neither the vault
 * nor the app can change history this writer already saw without the device
 * noticing.
 *
 * No dependency: a small, standard SHA-256 over the line's bytes (every
 * canonical line is ASCII, by construction).
 */

/** One row in exactly the fields Creek hashes. */
export interface ChainRow {
  readonly seq: number;
  readonly at: string;
  readonly consumer: string;
  readonly tool: string;
  readonly outcome: string;
  readonly returns_content: boolean;
  readonly on_behalf_of: string | null;
  readonly prev: string;
  readonly operator_reason: string | null;
}

/** The head a device remembers: the last row's ``seq`` and the hash of its line. */
export interface ChainHead {
  readonly seq: number;
  readonly hash: string;
}

/** What the server sends for a check: the head's own row and the rows after it. */
export interface ChainCheck {
  readonly since: number;
  readonly link: ChainRow | null;
  readonly tail: readonly ChainRow[];
}

/** The outcome of one check: the head to remember next, or a changed history. */
export type ChainVerdict =
  | { readonly kind: 'ok'; readonly head: ChainHead }
  | { readonly kind: 'changed'; readonly reason: ChainChangeReason };

/** Why the check failed, for the "copy details" block support reads. */
export type ChainChangeReason = 'head_row_missing' | 'head_row_differs' | 'rows_do_not_continue';

/** The SHA-256 round constants. */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** The SHA-256 initial hash values. */
const H0 = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const BLOCK_BYTES = 64;
const LENGTH_BYTES = 8;
const PADDING_MARKER = 0x80;
const BITS_PER_BYTE = 8;
const WORDS_PER_SCHEDULE = 64;
const WORDS_PER_BLOCK = 16;
const BYTES_PER_WORD = 4;
const TWO_POW_32 = 0x1_0000_0000;
const HEX_RADIX = 16;
const HEX_WIDTH = 8;
const MAX_ASCII = 0x7e;
const MIN_PRINTABLE = 0x20;
const ESCAPE_WIDTH = 4;
/** A hex SHA-256 of nothing at all: the ``prev`` of the first row. */
export const GENESIS_HASH = '0'.repeat(64);

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

const ONE_BYTE_LIMIT = 0x80;
const TWO_BYTE_LIMIT = 0x800;
const THREE_BYTE_LIMIT = 0x10000;
const CONTINUATION = 0x80;
const CONTINUATION_MASK = 0x3f;
const LEAD_TWO = 0xc0;
const LEAD_THREE = 0xe0;
const LEAD_FOUR = 0xf0;

/** The UTF-8 bytes of one code point. */
function utf8(point: number): number[] {
  const tail = (shift: number): number => CONTINUATION | ((point >> shift) & CONTINUATION_MASK);
  if (point < ONE_BYTE_LIMIT) return [point];
  if (point < TWO_BYTE_LIMIT) return [LEAD_TWO | (point >> 6), tail(0)];
  if (point < THREE_BYTE_LIMIT) return [LEAD_THREE | (point >> 12), tail(6), tail(0)];
  return [LEAD_FOUR | (point >> 18), tail(12), tail(6), tail(0)];
}

/**
 * UTF-8 bytes of ``text``, by hand rather than through ``TextEncoder``, so the
 * check runs on every engine the app ships to.
 */
function encode(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const character of text) bytes.push(...utf8(character.codePointAt(0) ?? 0));
  return Uint8Array.from(bytes);
}

/** UTF-8 bytes of ``text``, padded and length-suffixed as SHA-256 requires. */
function paddedBytes(text: string): Uint8Array {
  const bytes = encode(text);
  const total = Math.ceil((bytes.length + 1 + LENGTH_BYTES) / BLOCK_BYTES) * BLOCK_BYTES;
  const padded = new Uint8Array(total);
  padded.set(bytes);
  padded[bytes.length] = PADDING_MARKER;
  const view = new DataView(padded.buffer);
  const bitLength = bytes.length * BITS_PER_BYTE;
  view.setUint32(total - LENGTH_BYTES, Math.floor(bitLength / TWO_POW_32));
  view.setUint32(total - BYTES_PER_WORD, bitLength >>> 0);
  return padded;
}

/** One word of an array that is always long enough; ``0`` only to satisfy the index type. */
const word = (words: ArrayLike<number>, index: number): number => words[index] ?? 0;

/** The 64-word message schedule of one block. */
function schedule(view: DataView, offset: number): Uint32Array {
  const w = new Uint32Array(WORDS_PER_SCHEDULE);
  for (let i = 0; i < WORDS_PER_BLOCK; i += 1) w[i] = view.getUint32(offset + i * BYTES_PER_WORD);
  for (let i = WORDS_PER_BLOCK; i < WORDS_PER_SCHEDULE; i += 1) {
    const back15 = word(w, i - 15);
    const back2 = word(w, i - 2);
    const s0 = rotr(back15, 7) ^ rotr(back15, 18) ^ (back15 >>> 3);
    const s1 = rotr(back2, 17) ^ rotr(back2, 19) ^ (back2 >>> 10);
    w[i] = (word(w, i - 16) + s0 + word(w, i - 7) + s1) >>> 0;
  }
  return w;
}

/** Fold one block into the running state. */
function compress(state: Uint32Array, w: Uint32Array): void {
  const v = Uint32Array.from(state);
  for (let i = 0; i < WORDS_PER_SCHEDULE; i += 1) {
    const a = word(v, 0);
    const b = word(v, 1);
    const c = word(v, 2);
    const d = word(v, 3);
    const e = word(v, 4);
    const f = word(v, 5);
    const g = word(v, 6);
    const h = word(v, 7);
    const choose = (e & f) ^ (~e & g);
    const t1 =
      (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + choose + word(K, i) + word(w, i)) >>> 0;
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
    v.set([(t1 + t2) >>> 0, a, b, c, (d + t1) >>> 0, e, f, g]);
  }
  for (let n = 0; n < state.length; n += 1) state[n] = (word(state, n) + word(v, n)) >>> 0;
}

/** The hex SHA-256 of ``text``'s UTF-8 bytes. */
export function sha256Hex(text: string): string {
  const padded = paddedBytes(text);
  const view = new DataView(padded.buffer);
  const state = Uint32Array.from(H0);
  for (let offset = 0; offset < padded.length; offset += BLOCK_BYTES) {
    compress(state, schedule(view, offset));
  }
  return Array.from(state, (value) => value.toString(HEX_RADIX).padStart(HEX_WIDTH, '0')).join('');
}

/** ``JSON.stringify`` of a string, then every non-printable-ASCII unit escaped as Python does. */
function asciiJson(value: string): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (unit) => {
    const code = unit.charCodeAt(0);
    if (code < MIN_PRINTABLE || code > MAX_ASCII) {
      return `\\u${code.toString(HEX_RADIX).padStart(ESCAPE_WIDTH, '0')}`;
    }
    return unit;
  });
}

/** One field's value as Creek's canonical JSON spells it. */
function spell(value: string | number | boolean | null): string {
  if (typeof value === 'string') return asciiJson(value);
  return JSON.stringify(value);
}

/** The one spelling of ``row`` that Creek writes and hashes. */
export function canonicalLine(row: ChainRow): string {
  const fields: [string, string | number | boolean | null][] = [
    ['at', row.at],
    ['consumer', row.consumer],
    ['on_behalf_of', row.on_behalf_of],
    ['outcome', row.outcome],
    ['prev', row.prev],
    ['returns_content', row.returns_content],
    ['seq', row.seq],
    ['tool', row.tool],
  ];
  if (row.operator_reason !== null) fields.push(['operator_reason', row.operator_reason]);
  fields.sort(([left], [right]) => (left < right ? -1 : 1));
  return `{${fields.map(([key, value]) => `"${key}":${spell(value)}`).join(',')}}`;
}

/** The hex SHA-256 of ``row``'s canonical line: the next row's ``prev``. */
export function rowHash(row: ChainRow): string {
  return sha256Hex(canonicalLine(row));
}

/** Whether ``rows`` continue ``head`` with no gap and no foreign ``prev``. */
function continues(head: ChainHead, rows: readonly ChainRow[]): ChainHead | null {
  let current = head;
  for (const row of rows) {
    if (row.seq !== current.seq + 1 || row.prev !== current.hash) return null;
    current = { seq: row.seq, hash: rowHash(row) };
  }
  return current;
}

/** Whether the server's row at the remembered head is the one this device saw. */
function headRowVerdict(head: ChainHead, check: ChainCheck): ChainChangeReason | null {
  if (check.since !== head.seq) return 'head_row_differs';
  if (head.seq === 0) return null;
  if (check.link === null) return 'head_row_missing';
  return check.link.seq === head.seq && rowHash(check.link) === head.hash
    ? null
    : 'head_row_differs';
}

/**
 * Check the server's answer against the head this device remembers.
 *
 * ``ok`` carries the head to remember from now on; ``changed`` means history
 * this device was already shown is not what the server now holds.
 */
export function checkChain(head: ChainHead, check: ChainCheck): ChainVerdict {
  const differs = headRowVerdict(head, check);
  if (differs !== null) return { kind: 'changed', reason: differs };
  const next = continues(head, check.tail);
  return next === null
    ? { kind: 'changed', reason: 'rows_do_not_continue' }
    : { kind: 'ok', head: next };
}
