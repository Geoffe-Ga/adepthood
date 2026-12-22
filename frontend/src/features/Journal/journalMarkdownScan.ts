/**
 * What every inline pass of the journal's dialect reads and writes.
 *
 * The passes run in order over one {@link InlineScan}. A pass never removes a
 * character: it hides delimiters, sets styles, and records the span it matched.
 * It may also claim characters as LITERAL -- a code span, a web address -- and
 * no later pass opens or closes on a claimed character, which is what keeps
 * ``*`` inside `` `*x*` `` and ``_`` inside a URL as the text they are.
 */
import type { CharacterFormat, InlineSpan } from './journalMarkdownTypes';

/** The state the inline passes share over one document. */
export interface InlineScan {
  readonly chars: readonly string[];
  readonly formats: readonly CharacterFormat[];
  readonly spans: InlineSpan[];
  /** Source positions no later pass may read as a delimiter. */
  readonly literal: Set<number>;
}

/** True when a marker is escaped by an odd run of immediately preceding slashes. */
export function isEscaped(chars: readonly string[], index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && chars[cursor] === '\\'; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/** Whitespace, or past either end of the body. */
export function isWhitespace(char: string | undefined): boolean {
  return char == null || /\s/u.test(char);
}

/** True when ``text`` is spelled out in ``chars`` starting at ``index``. */
export function spellsAt(chars: readonly string[], index: number, text: string): boolean {
  return index >= 0 && Array.from(text).every((char, offset) => chars[index + offset] === char);
}

/** Whether a character can be read as syntax: neither escaped nor claimed as literal. */
export function isSyntax(scan: InlineScan, index: number): boolean {
  return !scan.literal.has(index) && !isEscaped(scan.chars, index);
}

/** Claim ``[start, end)`` as literal text. */
export function claimLiteral(scan: InlineScan, start: number, end: number): void {
  for (let index = start; index < end; index += 1) scan.literal.add(index);
}

/** Hide a matched span's delimiters, style its content, and record it. */
export function markSpan(scan: InlineScan, span: InlineSpan): void {
  const { formats, spans } = scan;
  for (let index = span.start; index < span.end; index += 1) {
    const format = formats[index]!;
    if (index < span.contentStart || index >= span.contentEnd) {
      format.visible = false;
      continue;
    }
    format[span.style] = true;
    if (span.href != null) format.href = span.href;
  }
  spans.push(span);
}
