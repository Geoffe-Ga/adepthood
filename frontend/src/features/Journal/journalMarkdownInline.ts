/**
 * The dialect's inline styles, applied without consuming the source.
 *
 * The dialect is deliberately not CommonMark: a single ``*`` is bold, ``__`` is
 * bold, and ``_`` alone is italic -- a shape three existing suites and one
 * browser journey pin. Underline is spelled ``<u>x</u>`` (the owner's ruling on
 * #2889), the HTML tag Obsidian also renders as underline. That left ``==x==``
 * free for what Obsidian draws it as, a highlight (#3253), beside ``~~x~~`` for
 * a strikethrough and `` `x` `` for code. Links and tags are read in
 * ``journalMarkdownLinks.ts``.
 */
import { applyBareAddresses, applyLinks, applyTags } from './journalMarkdownLinks';
import {
  claimLiteral,
  isSyntax,
  isWhitespace,
  markSpan,
  spellsAt,
  type InlineScan,
} from './journalMarkdownScan';
import type {
  CharacterFormat,
  InlineSpan,
  InlineStyle,
  InlineStyleFlags,
  InlineStyling,
  JournalMarkdownBlock,
  JournalMarkdownLine,
} from './journalMarkdownTypes';

/** Every inline style, in one place, so nothing that walks them can miss one. */
export const INLINE_STYLES: readonly InlineStyle[] = Object.freeze([
  'bold',
  'italic',
  'underline',
  'strike',
  'highlight',
  'code',
  'link',
  'tag',
] as const);

/** No inline style in force. */
export const NO_INLINE_STYLES: Readonly<InlineStyleFlags> = Object.freeze({
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  highlight: false,
  code: false,
  link: false,
  tag: false,
});

/** Whether two characters or runs are drawn the same way. */
export function sameStyling(a: InlineStyling, b: InlineStyling): boolean {
  return a.href === b.href && INLINE_STYLES.every((style) => a[style] === b[style]);
}

/** Only the styling of a character or run, whatever else it carries. */
export function stylingOf(source: InlineStyling): InlineStyling {
  return INLINE_STYLES.reduce<InlineStyling>(
    (styling, style) => (source[style] ? { ...styling, [style]: true } : styling),
    { ...NO_INLINE_STYLES, href: source.href },
  );
}

/** The styles written as one delimiter pair around their content. */
export type DelimitedStyle = Exclude<InlineStyle, 'link' | 'tag'>;

/** An opening and a closing delimiter, as the writer types them. */
export interface InlineDelimiterPair {
  readonly open: string;
  readonly close: string;
}

/**
 * The ONE spelling of underline. The parser's tag pass and every editor action
 * that emits underline (Cmd+U, the toolbar) read this constant, so the dialect
 * cannot be spelled two ways.
 */
export const UNDERLINE_DELIMITER: InlineDelimiterPair = Object.freeze({
  open: '<u>',
  close: '</u>',
});

/**
 * The delimiter pair each editor action wraps a selection in.
 *
 * Bold and italic each have more than one parsed spelling (``*``, ``**`` and
 * ``__`` are all bold); this is the one the editor EMITS, and every entry is
 * pinned to parse as its own style.
 */
export const INLINE_DELIMITERS: Readonly<Record<DelimitedStyle, InlineDelimiterPair>> =
  Object.freeze({
    bold: Object.freeze({ open: '**', close: '**' }),
    italic: Object.freeze({ open: '_', close: '_' }),
    underline: UNDERLINE_DELIMITER,
    strike: Object.freeze({ open: '~~', close: '~~' }),
    highlight: Object.freeze({ open: '==', close: '==' }),
    code: Object.freeze({ open: '`', close: '`' }),
  });

/** The symmetric inline delimiters, each repeated to a width. */
type InlineMarker = '*' | '_' | '~' | '=' | '`';

/** A letter or a digit: the characters an underscore may not touch to be italic. */
export function isWordChar(char: string | undefined): boolean {
  return char != null && /[\p{L}\p{N}]/u.test(char);
}

/** Underscores inside a word are prose (`snake_case`), not emphasis markers. */
function hasWordBoundary(
  chars: readonly string[],
  index: number,
  width: number,
  opening: boolean,
): boolean {
  if (chars[index] !== '_') return true;
  const outside = opening ? chars[index - 1] : chars[index + width];
  return !isWordChar(outside);
}

function isMarkerRun(
  chars: readonly string[],
  index: number,
  marker: string,
  width: number,
): boolean {
  for (let offset = 0; offset < width; offset += 1) {
    if (chars[index + offset] !== marker) return false;
  }
  return chars[index - 1] !== marker && chars[index + width] !== marker;
}

/** One symmetric delimiter: a marker, how often it repeats, and what it styles. */
interface SymmetricPass {
  readonly marker: InlineMarker;
  readonly width: number;
  readonly style: DelimitedStyle;
}

/** Find the next syntactically usable closing marker on this source line. */
function findClosingMarker(
  scan: InlineScan,
  start: number,
  end: number,
  { marker, width }: SymmetricPass,
): number | null {
  const { chars } = scan;
  for (let index = start; index + width <= end; index += 1) {
    if (!isMarkerRun(chars, index, marker, width) || !isSyntax(scan, index)) continue;
    if (isWhitespace(chars[index - 1])) continue;
    if (!hasWordBoundary(chars, index, width, false)) continue;
    return index;
  }
  return null;
}

/** A marker can open only when it is whole, unescaped, and touches content. */
function isOpeningMarker(
  scan: InlineScan,
  index: number,
  { marker, width }: SymmetricPass,
): boolean {
  const { chars } = scan;
  return (
    isMarkerRun(chars, index, marker, width) &&
    isSyntax(scan, index) &&
    !isWhitespace(chars[index + width]) &&
    hasWordBoundary(chars, index, width, true)
  );
}

/**
 * Apply one delimiter width without consuming or changing the stored source.
 *
 * Every pair it matches is also recorded as a span: the hidden flag alone
 * loses which delimiter belongs to which span, and the caret geometry needs
 * exactly that.
 */
function applyDelimitedStyle(
  scan: InlineScan,
  line: JournalMarkdownLine,
  pass: SymmetricPass,
): void {
  const { width, style } = pass;
  let index = line.contentStart;
  while (index + width < line.end) {
    if (!isOpeningMarker(scan, index, pass)) {
      index += 1;
      continue;
    }
    const close = findClosingMarker(scan, index + width + 1, line.end, pass);
    // Nothing left on the line can close this one, so nothing can close a later one.
    if (close == null) return;
    const end = close + width;
    markSpan(scan, { start: index, contentStart: index + width, contentEnd: close, end, style });
    index = end;
  }
}

/** The first usable closing tag in ``[start, end)``, or null. */
function findClosingTag(
  scan: InlineScan,
  start: number,
  end: number,
  close: string,
): number | null {
  const closeLength = Array.from(close).length;
  for (let index = start; index + closeLength <= end; index += 1) {
    if (!spellsAt(scan.chars, index, close) || !isSyntax(scan, index)) continue;
    if (isWhitespace(scan.chars[index - 1])) continue;
    return index;
  }
  return null;
}

/**
 * Apply an asymmetric tag pair (``<u>…</u>``) under the same guards the
 * symmetric passes use: unescaped, opener touching content, closer not preceded
 * by whitespace, at least one content character, and never across a line.
 */
function applyTagStyle(
  scan: InlineScan,
  line: JournalMarkdownLine,
  pair: InlineDelimiterPair,
  style: DelimitedStyle,
): void {
  const openLength = Array.from(pair.open).length;
  const closeLength = Array.from(pair.close).length;
  let index = line.contentStart;
  while (index + openLength < line.end) {
    const opens =
      spellsAt(scan.chars, index, pair.open) &&
      isSyntax(scan, index) &&
      !isWhitespace(scan.chars[index + openLength]);
    if (!opens) {
      index += 1;
      continue;
    }
    const close = findClosingTag(scan, index + openLength + 1, line.end, pair.close);
    if (close == null) return;
    const contentStart = index + openLength;
    const end = close + closeLength;
    markSpan(scan, { start: index, contentStart, contentEnd: close, end, style });
    index = end;
  }
}

/** Code comes first: nothing inside it is read as anything else. */
const CODE_PASS: SymmetricPass = Object.freeze({ marker: '`', width: 1, style: 'code' });

/** Read a line's code spans and claim them, delimiters and content, as literal. */
function applyCode(scan: InlineScan, line: JournalMarkdownLine): void {
  const already = scan.spans.length;
  applyDelimitedStyle(scan, line, CODE_PASS);
  for (const span of scan.spans.slice(already)) claimLiteral(scan, span.start, span.end);
}

/**
 * The dialect's symmetric delimiters, in the order they are applied.
 *
 * Each pass is independent, which is what lets ``*_<u>all</u>_*`` compose.
 */
const EMPHASIS_PASSES: readonly SymmetricPass[] = Object.freeze([
  { marker: '*', width: 2, style: 'bold' },
  { marker: '*', width: 1, style: 'bold' },
  { marker: '_', width: 2, style: 'bold' },
  { marker: '_', width: 1, style: 'italic' },
  { marker: '~', width: 2, style: 'strike' },
  { marker: '=', width: 2, style: 'highlight' },
] as const);

/**
 * Apply inline styles independently so `*_both_*` composes naturally, and hand
 * back the spans that were matched.
 *
 * The order is the precedence. Code and web addresses claim their characters
 * before emphasis looks for its markers, and tags come last so that they see
 * which delimiters are hidden.
 */
export function applyInlineFormatting(
  chars: string[],
  formats: CharacterFormat[],
  blocks: JournalMarkdownBlock[],
): InlineSpan[] {
  const scan: InlineScan = { chars, formats, spans: [], literal: new Set() };
  for (const line of blocks.flatMap((block) => block.lines)) {
    applyCode(scan, line);
    applyLinks(scan, line);
    applyBareAddresses(scan, line);
    for (const pass of EMPHASIS_PASSES) applyDelimitedStyle(scan, line, pass);
    applyTagStyle(scan, line, UNDERLINE_DELIMITER, 'underline');
    applyTags(scan, line);
  }
  return scan.spans;
}
