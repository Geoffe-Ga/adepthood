/**
 * Links, bare web addresses and ``#tags`` in the journal's dialect.
 *
 * ``[text](url)`` hides its brackets and its address and styles ``text``; a bare
 * ``https://`` address is its own text; a tag hides nothing. Only the schemes
 * in {@link isLinkHref} ever become a link: anything else a writer (or a pasted
 * page) puts between the parentheses stays the prose it was typed as, so no
 * ``javascript:`` or ``data:`` address can reach a press handler.
 *
 * Reference links (``[text][1]``) and ``<https://...>`` are not in the dialect.
 */
import {
  claimLiteral,
  isEscaped,
  isSyntax,
  isWhitespace,
  markSpan,
  spellsAt,
  type InlineScan,
} from './journalMarkdownScan';
import type { JournalMarkdownLine } from './journalMarkdownTypes';

/** The schemes a link may lead to, each followed by something to lead to. */
const LINK_HREF = /^(?:https?:\/\/[^\s/?#]|mailto:[^\s?])\S*$/iu;

/** The scheme of a mail address, which has no host. */
const MAILTO = /^mailto:/iu;

/** Whether an address may be a link: ``http:``, ``https:`` or ``mailto:`` only. */
export function isLinkHref(href: string): boolean {
  return LINK_HREF.test(href);
}

/**
 * Where a link really goes, for a reader deciding whether to follow it: the
 * host of a web address, or the address a ``mailto:`` writes to.
 *
 * The host is what follows any ``user@`` part, so an address dressed up as
 * ``https://bank.example@elsewhere.example`` is named for ``elsewhere``. A
 * backslash ends the host because browsers read it as a slash.
 */
export function linkDestination(href: string): string {
  if (MAILTO.test(href)) return href.replace(MAILTO, '').split('?', 1)[0]!;
  const authority = href.slice(href.indexOf('//') + 2).split(/[/?#\\]/u, 1)[0]!;
  return authority.slice(authority.lastIndexOf('@') + 1);
}

/** Where a line's brackets are, leaving out the escaped and the literal. */
function bracketsOn(scan: InlineScan, line: JournalMarkdownLine): number[] {
  const found: number[] = [];
  for (let index = line.contentStart; index < line.end; index += 1) {
    const char = scan.chars[index];
    if ((char === '[' || char === ']') && isSyntax(scan, index)) found.push(index);
  }
  return found;
}

/**
 * The ``]`` that closes each ``[`` on a line, for those that can open a link.
 *
 * Brackets inside a link's text must balance, and a nested ``](`` gives up
 * every bracket still open around it: links do not nest, and the inner one is
 * the one the writer finished. Read in one pass, so a line of nothing but
 * brackets costs no more than any other.
 */
function matchBrackets(scan: InlineScan, line: JournalMarkdownLine): Map<number, number> {
  const closes = new Map<number, number>();
  const open: number[] = [];
  /** How many of the outermost open brackets hold a link already. */
  let givenUp = 0;
  for (const index of bracketsOn(scan, line)) {
    if (scan.chars[index] === '[') {
      open.push(index);
      continue;
    }
    const start = open.pop();
    if (start == null) continue;
    if (open.length >= givenUp) closes.set(start, index);
    givenUp = scan.chars[index + 1] === '(' ? open.length : Math.min(givenUp, open.length);
  }
  return closes;
}

/** The ``)`` that closes a link's address, balanced and with no whitespace before it, or null. */
function closingParenthesis(scan: InlineScan, start: number, end: number): number | null {
  let depth = 0;
  for (let index = start; index < end; index += 1) {
    const char = scan.chars[index];
    if (isWhitespace(char) || scan.literal.has(index)) return null;
    if (char === '(') depth += 1;
    if (char !== ')' || isEscaped(scan.chars, index)) continue;
    if (depth === 0) return index;
    depth -= 1;
  }
  return null;
}

/** The parts of the ``[text](url)`` whose text is between two brackets, or null when it is not one. */
function readLink(scan: InlineScan, start: number, contentEnd: number, end: number) {
  const { chars } = scan;
  const contentStart = start + 1;
  if (chars[contentEnd + 1] !== '(') return null;
  if (chars.slice(contentStart, contentEnd).every(isWhitespace)) return null;
  const hrefStart = contentEnd + 2;
  const hrefEnd = closingParenthesis(scan, hrefStart, end);
  if (hrefEnd == null) return null;
  const href = chars.slice(hrefStart, hrefEnd).join('');
  return isLinkHref(href) ? { start, contentStart, contentEnd, end: hrefEnd + 1, href } : null;
}

/** ``[text](url)``: its text may carry other styles, its address is literal. */
export function applyLinks(scan: InlineScan, line: JournalMarkdownLine): void {
  const closes = matchBrackets(scan, line);
  let index = line.contentStart;
  while (index < line.end) {
    const close = closes.get(index);
    const link = close == null ? null : readLink(scan, index, close, line.end);
    if (link == null) {
      index += 1;
      continue;
    }
    markSpan(scan, { ...link, style: 'link' });
    claimLiteral(scan, link.start, link.contentStart);
    claimLiteral(scan, link.contentEnd, link.end);
    index = link.end;
  }
}

/** The two ways a bare address starts. */
const ADDRESS_OPENINGS = ['https://', 'http://'] as const;

/** Sentence punctuation that follows an address rather than ending it. */
const TRAILING_PUNCTUATION: ReadonlySet<string | undefined> = new Set(['.', ',', ')']);

/**
 * The delimiters that may sit flush against a bare address, opener and closer.
 * An address runs to the next whitespace, so without these ``**https://...**``
 * would swallow its own closing ``**``.
 */
const FLUSH_DELIMITERS = [
  ['*', '*'],
  ['_', '_'],
  ['~~', '~~'],
  ['==', '=='],
  ['<u>', '</u>'],
] as const;

/** Whether an address may start here: at a line start or whitespace, delimiters aside. */
function startsAddress(chars: readonly string[], index: number, lineStart: number): boolean {
  if (index === lineStart || isWhitespace(chars[index - 1])) return true;
  return FLUSH_DELIMITERS.some(([open]) => {
    const before = index - open.length;
    return before >= lineStart && spellsAt(chars, before, open)
      ? startsAddress(chars, before, lineStart)
      : false;
  });
}

/** Whether ``text`` is spelled anywhere in ``[start, end)``. */
function occursIn(chars: readonly string[], text: string, start: number, end: number): boolean {
  return chars.slice(start, end).join('').includes(text);
}

/** Take back the punctuation and closing delimiters that follow an address. */
function trimAddress(
  chars: readonly string[],
  start: number,
  end: number,
  lineStart: number,
): number {
  let trimmed = end;
  while (trimmed > start) {
    const at = trimmed;
    if (TRAILING_PUNCTUATION.has(chars[at - 1])) {
      trimmed -= 1;
      continue;
    }
    const pair = FLUSH_DELIMITERS.find(
      ([open, close]) =>
        spellsAt(chars, at - close.length, close) && occursIn(chars, open, lineStart, start),
    );
    if (pair == null) return trimmed;
    trimmed -= pair[1].length;
  }
  return trimmed;
}

/** Where the bare address that opens at ``start`` ends, or null when none does. */
function readAddress(scan: InlineScan, start: number, line: JournalMarkdownLine): number | null {
  const { chars, formats, literal } = scan;
  const isOpen = (index: number): boolean => !literal.has(index) && !formats[index]!.link;
  if (!isOpen(start) || !ADDRESS_OPENINGS.some((opening) => spellsAt(chars, start, opening))) {
    return null;
  }
  if (!startsAddress(chars, start, line.contentStart)) return null;
  let end = start;
  while (end < line.end && isOpen(end) && !isWhitespace(chars[end])) end += 1;
  end = trimAddress(chars, start, end, line.contentStart);
  return isLinkHref(chars.slice(start, end).join('')) ? end : null;
}

/** A bare ``https://`` address is a link to itself, and literal throughout. */
export function applyBareAddresses(scan: InlineScan, line: JournalMarkdownLine): void {
  let index = line.contentStart;
  while (index < line.end) {
    const end = readAddress(scan, index, line);
    if (end == null) {
      index += 1;
      continue;
    }
    const href = scan.chars.slice(index, end).join('');
    markSpan(scan, {
      start: index,
      contentStart: index,
      contentEnd: end,
      end,
      style: 'link',
      href,
    });
    claimLiteral(scan, index, end);
    index = end;
  }
}

/** What a tag's name may start with, and what it may go on with. */
const TAG_START = /\p{L}/u;
const TAG_REST = /[\p{L}\p{M}\p{N}_\-/]/u;

/** Where the ``#tag`` at ``start`` ends: ``start`` itself when no name follows the ``#``. */
function tagEnd({ chars, formats, literal }: InlineScan, start: number, end: number): number {
  const reads = (index: number, pattern: RegExp): boolean =>
    index < end && formats[index]!.visible && !literal.has(index) && pattern.test(chars[index]!);
  if (!reads(start + 1, TAG_START)) return start;
  let index = start + 2;
  while (reads(index, TAG_REST)) index += 1;
  return index;
}

/**
 * ``#tag``, at the line start or after whitespace.
 *
 * Runs last, and reads the line as read mode shows it: a hidden delimiter
 * before the ``#`` does not count, so ``**#grief**`` is still a tag, and one
 * after it ends the name, so ``_#grief_`` keeps its closing ``_``.
 */
export function applyTags(scan: InlineScan, line: JournalMarkdownLine): void {
  let previous: string | undefined;
  let index = line.contentStart;
  while (index < line.end) {
    const char = scan.chars[index]!;
    const opens = char === '#' && !scan.literal.has(index) && isWhitespace(previous);
    const end = opens ? tagEnd(scan, index, line.end) : index;
    if (end > index) {
      markSpan(scan, { start: index, contentStart: index, contentEnd: end, end, style: 'tag' });
    }
    if (scan.formats[index]!.visible) previous = char;
    index = Math.max(end, index + 1);
  }
}
