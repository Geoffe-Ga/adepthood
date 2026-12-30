/**
 * Names where a chapter's quote came from.
 *
 * The course marks a source with a leading tilde (``~ Ram Dass``), written as
 * the quote's last paragraph or as the paragraph straight after it. Markdown
 * sees an ordinary paragraph in both places, so the words of the quote and the
 * name of its author would be drawn alike. This parser gives the source its own
 * node type, always inside the quote, for the reader to style.
 */
import { MarkdownIt } from 'react-native-markdown-display';

import { markSourcePlaces } from './chapterSourceMarks';

/** The node type a source paragraph takes, and its key in rules and styles. */
export const QUOTE_SOURCE_NODE = 'quote_source';

/** The slice of a markdown-it block token this module reads and rewrites. */
interface BlockToken {
  type: string;
  content: string;
}

type Paragraph = [open: BlockToken, words: BlockToken, close: BlockToken];

/** Opening, words and closing: the tokens one paragraph spans. */
const PARAGRAPH_TOKENS = 3;

/** Inside a quote an em dash may also introduce the source. */
const SOURCE_IN_QUOTE = /^[~—]\s/u;
/** After a quote only the tilde does: an em dash can open ordinary prose. */
const SOURCE_AFTER_QUOTE = /^~\s/u;

/** The paragraph whose tokens begin at ``start``, when its words begin with ``opening``. */
function paragraphAt(tokens: BlockToken[], start: number, opening: RegExp): Paragraph | null {
  const [open, words, close] = tokens.slice(start, start + PARAGRAPH_TOKENS);
  if (open?.type !== 'paragraph_open' || !words || !close) return null;
  return opening.test(words.content) ? [open, words, close] : null;
}

/** Rename a paragraph's tokens in place, keeping markdown-it's nesting intact. */
function nameAsSource([open, , close]: Paragraph): void {
  open.type = `${QUOTE_SOURCE_NODE}_open`;
  close.type = `${QUOTE_SOURCE_NODE}_close`;
}

/** The source of the quote closing at ``close``, whichever side of it the source is on. */
function nameSourceAt(tokens: BlockToken[], close: number): void {
  const last = close - PARAGRAPH_TOKENS;
  const within = paragraphAt(tokens, last, SOURCE_IN_QUOTE);
  if (within) {
    // A quote's only paragraph is the quote, however it opens.
    if (tokens[last - 1]?.type !== 'blockquote_open') nameAsSource(within);
    return;
  }
  const after = paragraphAt(tokens, close + 1, SOURCE_AFTER_QUOTE);
  if (!after) return;
  nameAsSource(after);
  tokens.splice(close + 1, PARAGRAPH_TOKENS);
  tokens.splice(close, 0, ...after);
}

function nameQuoteSources({ tokens }: { tokens: BlockToken[] }): void {
  // Moving a source leaves its quote closing later, never earlier, so a walk
  // from the end meets every close once.
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (tokens[index]?.type === 'blockquote_close') nameSourceAt(tokens, index);
  }
}

/**
 * The reader's Markdown parser: the library's own settings, plus named sources
 * and each text's place in the chapter (``chapterSourceMarks``).
 */
export const chapterMarkdown = MarkdownIt({ typographer: true });
markSourcePlaces(chapterMarkdown);
chapterMarkdown.core.ruler.push(QUOTE_SOURCE_NODE, nameQuoteSources);
