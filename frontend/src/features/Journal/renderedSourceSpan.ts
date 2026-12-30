/**
 * From words selected on the rendered page back to the source they were drawn
 * from (#3661).
 *
 * On the web a reader can drag across the page itself. The browser reports that
 * as two (node, offset) points in the DOM; the anchor API wants code-point
 * offsets into the stored text. Nothing is searched for: every piece of text a
 * surface draws from its source says where it starts there
 * (``sourceStartProps``, a ``data-src-start`` attribute), so the span is read
 * off the pieces the selection covers. A repeated sentence is therefore never
 * mistaken for its twin.
 *
 * Text with no source position is passed over: a bullet or a number the
 * renderer drew, and the line feeds between lines. So is any end that lands on
 * an element rather than in its text, as a triple-click's does. What is hidden
 * between two selected words (``**``, a link's address, ``- ``) lies inside the
 * span, because the span is a stretch of the source.
 *
 * Never logs: what is selected is the writer's journal.
 */
import { Platform } from 'react-native';

import { trimAnchorSpan, type AnchorSpan } from './anchorSpan';
import { utf16ToCodePoint } from './codePoints';
import { parseJournalMarkdown } from './journalMarkdown';
import type { InlineSpan } from './journalMarkdownTypes';

/** As much of a DOM ``Node`` as the mapper reads. */
export interface RenderedNode {
  readonly nodeType: number;
  readonly nodeValue: string | null;
  readonly childNodes: ArrayLike<RenderedNode>;
  getAttribute?: (_name: string) => string | null;
}

/** As much of a DOM ``Range``: its start never follows its end, whichever way the drag went. */
export interface RenderedRange {
  readonly startContainer: RenderedNode;
  readonly startOffset: number;
  readonly endContainer: RenderedNode;
  readonly endOffset: number;
}

/** Maps a selection inside ``root`` to a source span, or null when it holds no source text. */
export type RenderedSpanMapper = (_root: RenderedNode, _range: RenderedRange) => AnchorSpan | null;

const TEXT_NODE = 3;
const SOURCE_START_ATTRIBUTE = 'data-src-start';
const SOURCE_END_ATTRIBUTE = 'data-src-end';
/** What an element drawn from the source says when where it was is not known. */
const UNPLACED = 'unplaced';

/**
 * Mark a ``<Text>`` as drawn from the source starting at code point ``start``.
 * ``dataSet`` is react-native-web's, absent from React Native's own prop types,
 * and native has no rendered selection to map, so it is attached on web only.
 */
export function sourceStartProps(start: number): { dataSet?: { srcStart: number } } {
  return Platform.OS === 'web' ? { dataSet: { srcStart: start } } : {};
}

/** Where a ``<Text>`` came from when it may not read character for character (a chapter's). */
export interface SourcePlace {
  /** Null when it is not known: a passage reaching this text is refused. */
  srcStart: number | null;
  /** Set when this text stands for the whole of ``srcStart``..``srcEnd``, taken or left as one. */
  srcEnd?: number;
}

/** {@link sourceStartProps} for a text that says how it was placed. */
export function sourcePlaceProps({ srcStart, srcEnd }: SourcePlace): {
  dataSet?: Record<string, number | string>;
} {
  if (Platform.OS !== 'web') return {};
  if (srcStart === null) return { dataSet: { srcStart: UNPLACED } };
  return { dataSet: srcEnd === undefined ? { srcStart } : { srcStart, srcEnd } };
}

/** The source position the next character of a marked element will have. */
interface SourceCursor {
  /** NaN in a text whose place is not known. */
  at: number;
  /** Where the source ends when the element is taken whole, else null. */
  wholeEnd: number | null;
}

/** One pass over the tree in document order: whether it is in the range, and what it has met. */
interface Walk {
  range: RenderedRange;
  inside: boolean;
  done: boolean;
  start: number | null;
  end: number;
  /** Set once the range takes in text whose place is not known. */
  unplaced: boolean;
}

function cursorOf(node: RenderedNode, inherited: SourceCursor | null): SourceCursor | null {
  const start = node.getAttribute?.(SOURCE_START_ATTRIBUTE) ?? null;
  if (start === null) return inherited;
  const end = node.getAttribute?.(SOURCE_END_ATTRIBUTE) ?? null;
  return { at: Number(start), wholeEnd: end === null ? null : Number(end) };
}

/** Note that the range covers ``text`` from ``from`` to ``to``, drawn at ``cursor``. */
function cover(text: string, from: number, to: number, cursor: SourceCursor, walk: Walk): void {
  const { at, wholeEnd } = cursor;
  walk.unplaced ||= Number.isNaN(at);
  walk.start ??= wholeEnd === null ? at + utf16ToCodePoint(text, from) : at;
  walk.end = wholeEnd ?? at + utf16ToCodePoint(text, to);
}

/** Take the part of one text that lies in the range, if it was drawn from the source. */
function walkText(node: RenderedNode, cursor: SourceCursor | null, walk: Walk): void {
  const text = node.nodeValue ?? '';
  const { range } = walk;
  let from = 0;
  if (node === range.startContainer) {
    walk.inside = true;
    from = range.startOffset;
  }
  walk.done = node === range.endContainer;
  const to = walk.done ? range.endOffset : text.length;
  if (cursor === null) return;
  if (walk.inside && from < to) cover(text, from, to, cursor, walk);
  cursor.at += utf16ToCodePoint(text, text.length);
}

/** An end of the range may sit between two children rather than in a text. */
function passBefore(node: RenderedNode, index: number, walk: Walk): void {
  const { startContainer, startOffset, endContainer, endOffset } = walk.range;
  if (node === startContainer && index === startOffset) walk.inside = true;
  if (node === endContainer && index === endOffset) walk.done = true;
}

function walkNode(node: RenderedNode, inherited: SourceCursor | null, walk: Walk): void {
  if (node.nodeType === TEXT_NODE) {
    walkText(node, inherited, walk);
    return;
  }
  const cursor = cursorOf(node, inherited);
  const children = Array.from(node.childNodes);
  for (const [index, child] of children.entries()) {
    passBefore(node, index, walk);
    if (!walk.done) walkNode(child, cursor, walk);
    if (walk.done) return;
  }
  passBefore(node, children.length, walk);
}

/** The stretch of source from the first to the last source character in the range. */
function coveredSource(root: RenderedNode, range: RenderedRange): AnchorSpan | null {
  const walk: Walk = { range, inside: false, done: false, start: null, end: 0, unplaced: false };
  walkNode(root, null, walk);
  return walk.start === null || walk.unplaced ? null : { start: walk.start, end: walk.end };
}

/** Trim the edges as every promote does; a span of only whitespace is nothing chosen. */
function trimmed(source: string, span: AnchorSpan | null): AnchorSpan | null {
  if (span === null) return null;
  const { start, end } = trimAnchorSpan(source, span);
  return end > start ? { start, end } : null;
}

/**
 * Take in the hidden mark at an edge when the span already holds its partner.
 *
 * Dragging across a line that opens with a bold word starts on the word, past
 * its hidden ``**``, and runs over the closing pair: the quote would read
 * ``Note** this``. Its opening mark is as invisible as its closing one, so
 * taking both chooses nothing the reader did not. A span within one styled
 * word touches no partner and stays the plain words. Marks nest, so an edge
 * moves out until nothing more fits.
 */
function withWholeMarks(spans: readonly InlineSpan[], span: AnchorSpan): AnchorSpan {
  let { start, end } = span;
  const opens = (mark: InlineSpan): boolean => mark.contentStart === start && mark.end <= end;
  const closes = (mark: InlineSpan): boolean => mark.contentEnd === end && mark.start >= start;
  const widened = (mark: InlineSpan): boolean => mark.start < start || mark.end > end;
  let next = spans.find((mark) => (opens(mark) || closes(mark)) && widened(mark));
  while (next !== undefined) {
    start = Math.min(start, next.start);
    end = Math.max(end, next.end);
    next = spans.find((mark) => (opens(mark) || closes(mark)) && widened(mark));
  }
  return { start, end };
}

/** The mapper for a page in read mode, over the body as stored. */
export function journalSourceSpan(
  body: string,
  root: RenderedNode,
  range: RenderedRange,
): AnchorSpan | null {
  const span = trimmed(body, coveredSource(root, range));
  return span === null ? null : withWholeMarks(parseJournalMarkdown(body).inlineSpans, span);
}

/**
 * The mapper for a Course chapter, over the Markdown the reader shows. Its texts
 * are placed by the chapter's own parser (``chapterSourceMarks``), which reads
 * every line ending as one character, so a body with any other kind offers none.
 */
export function chapterSourceSpan(
  markdown: string,
  root: RenderedNode,
  range: RenderedRange,
): AnchorSpan | null {
  return markdown.includes('\r') ? null : journalSourceSpan(markdown, root, range);
}

/** The mapper for a letter, which is drawn as it is written, marks and all. */
export function letterSourceSpan(
  essay: string,
  root: RenderedNode,
  range: RenderedRange,
): AnchorSpan | null {
  return trimmed(essay, coveredSource(root, range));
}
