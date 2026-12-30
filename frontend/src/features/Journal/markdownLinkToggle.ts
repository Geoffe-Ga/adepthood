/**
 * The Link action over the journal's source: ``[text](url)``, on and off.
 *
 * A selection becomes ``[selection](|)`` with the caret waiting where the
 * address goes, a caret in a link takes the link off and keeps its text, and a
 * caret in prose opens an empty ``[|]()``. Every edit is proved against a
 * re-parse of the whole body, like the paired styles' (``markdownInlineToggle``).
 * An empty address is not a link yet, so a new link is judged with a stand-in
 * address between its parentheses.
 *
 * A bare ``https://`` address is a link to the reader, but not one this action
 * wrote: it has no brackets to take off, so it does not press the control.
 */
import {
  isLinkHref,
  parseJournalMarkdown,
  utf16ToSource,
  type InlineSpan,
  type JournalMarkdownDocument,
} from './journalMarkdown';
import { spellsAt } from './journalMarkdownScan';
import type { MarkdownEdit, MarkdownSelection } from './markdownEditing';
import {
  NOTHING_ACTS,
  applyEdits,
  commit,
  contentPoints,
  edit,
  holds,
  inAny,
  insertedHidden,
  lineSegments,
  sourceRange,
  stepOutOfDelimiters,
  textOf,
  unwrapSpan,
  type Expectation,
  type SourceEdit,
  type SourceRange,
} from './markdownInlineToggle';

const TEXT_OPEN = '[';
const HREF_OPEN = '](';
const HREF_CLOSE = ')';
const EMPTY_TAIL = `${HREF_OPEN}${HREF_CLOSE}`;

/** Stands in for the address the writer has yet to type, while a new link is judged. */
const STAND_IN_HREF = 'https://x';

/** Every link written with brackets. */
function writtenLinks(document: JournalMarkdownDocument): InlineSpan[] {
  return document.inlineSpans.filter(
    (span) => span.style === 'link' && span.contentStart > span.start,
  );
}

function contentOf(span: InlineSpan): SourceRange {
  return { start: span.contentStart, end: span.contentEnd };
}

/** The written link a caret is in or at the edge of; the later one where two abut. */
function linkAtCaret(document: JournalMarkdownDocument, caret: number): InlineSpan | null {
  const touching = writtenLinks(document).filter(
    (span) => span.start <= caret && caret <= span.end,
  );
  return touching.at(-1) ?? null;
}

/** Whether every selected character is the text of a written link. */
function isLinked(document: JournalMarkdownDocument, points: number[]): boolean {
  const contents = writtenLinks(document).map(contentOf);
  return points.length > 0 && points.every((index) => inAny(contents, index));
}

/** What taking links off promises: the text stays, and an address among it links itself. */
function unlinkExpectation(links: InlineSpan[]): Expectation {
  const contents = links.map(contentOf);
  return {
    style: 'link',
    wanted: null,
    acts: (index) => inAny(contents, index),
    inserted: insertedHidden,
  };
}

/** Whether an empty ``[]()`` holds the caret between its brackets. */
function inEmptyLink(chars: string[], caret: number): boolean {
  return spellsAt(chars, caret - TEXT_OPEN.length, TEXT_OPEN) && spellsAt(chars, caret, EMPTY_TAIL);
}

/** A caret in prose: open an empty link, if a link typed there would be read as one. */
function openLink(document: JournalMarkdownDocument, caret: number): MarkdownEdit | null {
  const at = stepOutOfDelimiters(document, caret);
  const probe = `${TEXT_OPEN}x${HREF_OPEN}${STAND_IN_HREF}${HREF_CLOSE}`;
  const expectation: Expectation = {
    style: 'link',
    wanted: true,
    acts: NOTHING_ACTS,
    inserted: (position, format) =>
      position === TEXT_OPEN.length ? format.visible && format.link : !format.visible,
  };
  const judged = applyEdits(document.chars, [{ at, remove: 0, insert: probe }]);
  if (!holds(document, judged, expectation)) return null;
  const empty = [{ at, remove: 0, insert: `${TEXT_OPEN}${EMPTY_TAIL}` }];
  const inside = at + TEXT_OPEN.length;
  return edit(textOf(applyEdits(document.chars, empty)), inside, inside);
}

function toggleAtCaret(document: JournalMarkdownDocument, caret: number): MarkdownEdit | null {
  if (inEmptyLink(document.chars, caret)) {
    const edits: SourceEdit[] = [
      { at: caret - TEXT_OPEN.length, remove: TEXT_OPEN.length, insert: '' },
      { at: caret, remove: EMPTY_TAIL.length, insert: '' },
    ];
    return commit(document, edits, { ...unlinkExpectation([]), acts: NOTHING_ACTS }, caret);
  }
  const link = linkAtCaret(document, caret);
  return link == null
    ? openLink(document, caret)
    : commit(document, unwrapSpan(link), unlinkExpectation([link]), caret);
}

/** The edits that put a link around ``segment``, leading to ``href``. */
function linkEdits(segment: SourceRange, href: string): SourceEdit[] {
  return [
    { at: segment.start, remove: 0, insert: TEXT_OPEN },
    { at: segment.end, remove: 0, insert: `${HREF_OPEN}${href}${HREF_CLOSE}` },
  ];
}

/** Link one line's selected text, leaving the caret where its address goes. */
function linkSegment(document: JournalMarkdownDocument, segment: SourceRange): MarkdownEdit | null {
  // Linking across a link would throw away the address it already has.
  const overlaps = writtenLinks(document).some(
    (span) => span.start < segment.end && segment.start < span.end,
  );
  if (overlaps) return null;
  const expectation: Expectation = {
    style: 'link',
    wanted: true,
    acts: (index) => inAny([segment], index),
    inserted: insertedHidden,
  };
  const judged = applyEdits(document.chars, linkEdits(segment, STAND_IN_HREF));
  if (!holds(document, judged, expectation)) return null;
  const caret = segment.end + TEXT_OPEN.length + HREF_OPEN.length;
  return edit(textOf(applyEdits(document.chars, linkEdits(segment, ''))), caret, caret);
}

/** Take the links off a selection of their text, keeping the text selected. */
function unlinkRange(document: JournalMarkdownDocument, points: number[]): MarkdownEdit | null {
  const links = writtenLinks(document).filter((span) =>
    points.some((index) => inAny([contentOf(span)], index)),
  );
  const cells = applyEdits(document.chars, links.flatMap(unwrapSpan));
  if (!holds(document, cells, unlinkExpectation(links))) return null;
  const kept = links.map(contentOf);
  const landed = cells.flatMap((cell, index) =>
    cell.origin != null && inAny(kept, cell.origin) ? [index] : [],
  );
  return edit(textOf(cells), landed[0]!, landed.at(-1)! + 1);
}

/** {@link linkActive} over a body already parsed, at a range in source positions. */
export function linkActiveAt(document: JournalMarkdownDocument, range: SourceRange): boolean {
  if (range.start === range.end) return linkAtCaret(document, range.start) != null;
  return isLinked(document, contentPoints(document, lineSegments(document, range, 'link')));
}

/** Whether the Link control is on at a UTF-16 selection: in, or wholly over, a written link. */
export function linkActive(body: string, selection: MarkdownSelection): boolean {
  return linkActiveAt(parseJournalMarkdown(body), sourceRange(body, selection));
}

/**
 * Toggle a link at a UTF-16 selection, or return null when there is nothing a
 * link can go around: blank space, text on more than one line, or text that
 * already holds part of another link.
 */
export function toggleLink(body: string, selection: MarkdownSelection): MarkdownEdit | null {
  const document = parseJournalMarkdown(body);
  const range = sourceRange(body, selection);
  if (range.start === range.end) return toggleAtCaret(document, range.start);
  const segments = lineSegments(document, range, 'link');
  const points = contentPoints(document, segments);
  if (isLinked(document, points)) return unlinkRange(document, points);
  const [only] = segments;
  return only == null || segments.length > 1 ? null : linkSegment(document, only);
}

/** Whether a UTF-16 caret is in a link still waiting for its address. */
export function awaitsLinkHref(body: string, caret: number): boolean {
  return fillLinkHref(body, caret, STAND_IN_HREF) != null;
}

/** The characters that would end the address early, as an address spells them. */
const HREF_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '(': '%28',
  ')': '%29',
  '\\': '%5C',
});

/**
 * Put ``href`` into the empty link at a UTF-16 caret, or return null when the
 * caret is not in one or ``href`` is not somewhere a link may lead.
 *
 * With the text already written the caret moves past the finished link; with
 * the text still to come it stays between the brackets.
 */
export function fillLinkHref(body: string, caret: number, href: string): MarkdownEdit | null {
  if (!isLinkHref(href)) return null;
  const chars = Array.from(body);
  const at = utf16ToSource(body, caret);
  const insert = href.replace(/[()\\]/gu, (char) => HREF_ESCAPES[char]!);
  if (inEmptyLink(chars, at)) {
    const filled = applyEdits(chars, [{ at: at + HREF_OPEN.length, remove: 0, insert }]);
    return edit(textOf(filled), at, at);
  }
  if (!spellsAt(chars, at - HREF_OPEN.length, HREF_OPEN) || !spellsAt(chars, at, HREF_CLOSE)) {
    return null;
  }
  const past = at + Array.from(insert).length + HREF_CLOSE.length;
  return edit(textOf(applyEdits(chars, [{ at, remove: 0, insert }])), past, past);
}
