/**
 * Where each drawn word of a chapter sits in its Markdown (#3661).
 *
 * The chapter renderer keeps no source positions, so words highlighted on the
 * page could not be told apart from the same words elsewhere. This parser rule
 * reads them off while the parser still holds the text as typed, and leaves
 * each piece of text its place, in code points, for the ``text`` render rule to
 * draw as ``data-src-start``. Nothing is searched for once the page is drawn.
 *
 * Text and source differ in three known ways, each followed exactly: marks and
 * addresses the page hides are stepped over; an escape or an entity (``\*``,
 * ``&amp;``) is drawn as the character it stands for; and the typographer turns
 * ``...`` into one character and ``"`` into a curly quote. A piece drawn from
 * more or fewer characters than it shows also carries its end, and is taken
 * whole. Text that can't be followed is marked as unplaced, so a passage that
 * reaches it is refused rather than guessed at.
 */

import { sourcePlaceProps, type SourcePlace } from '../Journal/renderedSourceSpan';

/** The parts of a markdown-it token read and written here. */
interface SourceToken {
  type: string;
  content: string;
  markup: string;
  level: number;
  nesting: number;
  map: [number, number] | null;
  meta: unknown;
  children: SourceToken[] | null;
}

interface CoreState {
  src: string;
  tokens: SourceToken[];
  Token: new (_type: string, _tag: string, _nesting: number) => SourceToken;
}

interface CoreRuler {
  after: (_name: string, _added: string, _rule: (_state: CoreState) => void) => void;
  at: (_name: string, _rule: (_state: CoreState) => void) => void;
}

/** What the first rule leaves on an inline token: the text as typed, and its place. */
interface TypedText {
  raw: string;
  at: number;
}

const BRACKET_DEPTH: Readonly<Record<string, number>> = { '(': 1, ')': -1 };

/** Curly quotes the typographer draws, and the straight one each was typed as. */
const TYPED_QUOTE: Readonly<Record<string, string>> = { '“': '"', '”': '"', '‘': "'", '’': "'" };
/** What the typographer draws as one character: ``...``, ``--``, ``+-``, ``(c)``. */
const TYPED_SEQUENCE = /^(?:\.{2,}|-{2,3}|\+-|\((?:c|r|p|tm)\))/iu;

/** Reads the source forward, never past the block being read, so a miss can't run on. */
class SourceReader {
  private cursor = 0;
  private limit = 0;
  private readonly lineStarts = [0];

  constructor(private readonly src: string) {
    for (const { index } of src.matchAll(/\n/gu)) this.lineStarts.push(index + 1);
  }

  private lineStart(line: number): number {
    return this.lineStarts[line] ?? this.src.length;
  }

  enterLines([from, to]: [number, number]): void {
    this.cursor = Math.max(this.cursor, this.lineStart(from));
    this.limit = this.lineStart(to);
  }

  /** Step past the next ``raw`` in this block and answer where it began, or null. */
  take(raw: string): number | null {
    const at = this.src.indexOf(raw, this.cursor);
    if (at < 0 || at + raw.length > this.limit) return null;
    this.cursor = at + raw.length;
    return at;
  }

  /** Step past what closes a link or a picture: ``](address "title")`` or ``][name]``. */
  leaveLink(): void {
    if (this.take(']') === null) return;
    const opener = this.src[this.cursor];
    if (opener === '(') this.leaveAddress();
    else if (opener === '[') this.take(']');
  }

  /** The address may hold balanced brackets of its own. */
  private leaveAddress(): void {
    let depth = 0;
    for (let at = this.cursor; at < this.limit; at += 1) {
      depth += BRACKET_DEPTH[this.src[at] ?? ''] ?? 0;
      if (depth === 0) {
        this.cursor = at + 1;
        return;
      }
    }
  }
}

/** The text of ``token`` as it stands in the source, or null when it draws none. */
function typedAs(token: SourceToken): string | null {
  if (token.type === 'text_special') return token.markup;
  return token.type === 'text' || token.type === 'code_inline' ? token.content : null;
}

/** Whether an address follows in the source: a picture's or a link's, but not a bare one's. */
function hidesAddress({ type, markup }: SourceToken): boolean {
  return type === 'image' || (type === 'link_close' && markup === '');
}

function typedText(raw: string, reader: SourceReader): TypedText | null {
  const at = raw === '' ? null : reader.take(raw);
  return at === null ? null : { raw, at };
}

function placeInline(children: SourceToken[], reader: SourceReader): void {
  for (const child of children) {
    const raw = typedAs(child);
    if (raw !== null) child.meta = typedText(raw, reader);
    else if (hidesAddress(child)) reader.leaveLink();
  }
}

/** First rule, before the typographer: note where each text was typed. */
function placeText({ src, tokens }: CoreState): void {
  const reader = new SourceReader(src);
  for (const token of tokens) {
    if (token.map !== null && token.nesting >= 0) reader.enterLines(token.map);
    if (token.type === 'inline') placeInline(token.children ?? [], reader);
  }
}

/** A stretch of drawn text and the UTF-16 range it was typed in; ``whole`` when they differ. */
interface Piece {
  text: string;
  start: number | null;
  end: number;
  whole: boolean;
}

/** How many typed characters the drawn character at the front of ``raw`` stands for, or 0. */
function typedLength(drawn: string, raw: string): number {
  if (raw.startsWith(drawn) || raw.startsWith(TYPED_QUOTE[drawn] ?? drawn)) return drawn.length;
  return TYPED_SEQUENCE.exec(raw)?.[0].length ?? 0;
}

/** Add ``next`` to ``pieces``, joined to the one before when both read straight on. */
function append(pieces: Piece[], next: Piece): void {
  const last = pieces[pieces.length - 1];
  const joins =
    last !== undefined &&
    !last.whole &&
    !next.whole &&
    (last.start === null ? next.start === null : last.end === next.start);
  if (!joins) {
    pieces.push({ ...next });
    return;
  }
  last.text += next.text;
  last.end = next.end;
}

/** The typographer shortens a run (``?????`` to ``???``): what it dropped belongs to the run. */
function droppedRun(raw: string, read: number): number {
  let more = read;
  while (read > 0 && more < raw.length && raw[more] === raw[read - 1]) more += 1;
  return more;
}

/** ``drawn`` cut into pieces placed in the source it was typed as, or null if it can't be. */
function follow(drawn: string, { raw, at }: TypedText): Piece[] | null {
  const pieces: Piece[] = [];
  let read = 0;
  for (const char of drawn) {
    let length = typedLength(char, raw.slice(read));
    if (length === 0) {
      const resumed = droppedRun(raw, read);
      const last = pieces[pieces.length - 1];
      length = typedLength(char, raw.slice(resumed));
      if (length === 0 || resumed === read || last === undefined) return null;
      read = resumed;
    }
    const start = at + read;
    read += length;
    append(pieces, { text: char, start, end: at + read, whole: length !== char.length });
  }
  return droppedRun(raw, read) === raw.length ? pieces : null;
}

/** The pieces ``token`` is drawn in; one unplaced piece when it can't be followed. */
function piecesOf(token: SourceToken): Piece[] {
  const { content, meta } = token;
  const unplaced = [{ text: content, start: null, end: 0, whole: false }];
  if (meta === null || meta === undefined) return unplaced;
  const typed = meta as TypedText;
  if (token.type === 'text') return follow(content, typed) ?? unplaced;
  const end = typed.at + typed.raw.length;
  return [{ text: content, start: typed.at, end, whole: content !== typed.raw }];
}

/** Turns UTF-16 positions, asked for in rising order, into code points. */
function codePointCounter(src: string): (_utf16: number) => number {
  let seen = 0;
  let count = 0;
  return (utf16) => {
    if (utf16 < seen) [seen, count] = [0, 0];
    count += Array.from(src.slice(seen, utf16)).length;
    seen = utf16;
    return count;
  };
}

function markOf(piece: Piece, codePoints: (_utf16: number) => number): SourcePlace {
  if (piece.start === null) return { srcStart: null };
  const srcStart = codePoints(piece.start);
  return piece.whole ? { srcStart, srcEnd: codePoints(piece.end) } : { srcStart };
}

/**
 * Second rule, in place of the parser's own ``text_join``: adjacent texts are
 * still drawn as one, except where the source does not read straight on.
 */
function joinText(state: CoreState): void {
  const codePoints = codePointCounter(state.src);
  const drawn = (piece: Piece, level: number): SourceToken => {
    const token = new state.Token('text', '', 0);
    return Object.assign(token, { content: piece.text, level, meta: markOf(piece, codePoints) });
  };
  const joined = (children: SourceToken[]): SourceToken[] => {
    const out: SourceToken[] = [];
    let run: Piece[] = [];
    let level = 0;
    const flush = (): void => {
      out.push(...run.map((piece) => drawn(piece, level)));
      run = [];
    };
    for (const child of children) {
      if (child.type === 'text' || child.type === 'text_special') {
        level = child.level;
        for (const piece of piecesOf(child)) append(run, piece);
        continue;
      }
      flush();
      const [code] = child.type === 'code_inline' ? piecesOf(child) : [];
      if (code !== undefined) child.meta = markOf(code, codePoints);
      out.push(child);
    }
    flush();
    return out;
  };
  for (const token of state.tokens) {
    if (token.type === 'inline' && token.children !== null) token.children = joined(token.children);
  }
}

/** Add both rules to a markdown-it parser. */
export function markSourcePlaces(parser: { core: { ruler: unknown } }): void {
  const ruler = parser.core.ruler as CoreRuler;
  ruler.after('inline', 'source_places', placeText);
  ruler.at('text_join', joinText);
}

/** What a text node's ``<Text>`` says of where it was typed (web only). */
export function placeOf(node: object): ReturnType<typeof sourcePlaceProps> {
  const { sourceMeta } = node as { sourceMeta?: SourcePlace | null };
  return sourcePlaceProps(sourceMeta ?? { srcStart: null });
}
