import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';
import { Linking, StyleSheet, View } from 'react-native';

import ReadOnlyMarkdownText, { splitTextStyle } from '../ReadOnlyMarkdownText';

import { accent, colors, editorialType, fonts } from '@/design/tokens';

type RenderedNode = ReturnType<ReturnType<typeof render>['getByTestId']>;

/** Every string leaf under a node, verbatim, in render order. */
function renderedText(node: RenderedNode): string {
  if (node.props['aria-hidden'] === true) return '';
  return node.children
    .map((child: RenderedNode | string) =>
      typeof child === 'string' ? child : renderedText(child),
    )
    .join('');
}

describe('ReadOnlyMarkdownText -- block dialect (#3251)', () => {
  it('stays one Text for a body with no rule and no list', () => {
    const { getByTestId } = render(
      <ReadOnlyMarkdownText body={'## Day\n*bold* line'} style={{ color: 'red' }} testID="flat" />,
    );
    const flat = getByTestId('flat');
    expect(flat.type).toBe('Text');
    expect(StyleSheet.flatten(flat.props.style).color).toBe('red');
    expect(renderedText(flat)).toBe('Day\nbold line');
  });

  it('draws list lines as hanging-indent rows between its prose (#3252)', () => {
    const { getByTestId } = render(
      <ReadOnlyMarkdownText
        body={'## Day\n1. a\n- [x] b\n  - *deep*\nafter'}
        style={{ color: 'red', paddingTop: 4 }}
        testID="flat"
      />,
    );
    const flat = getByTestId('flat');
    // The container takes the caller's box once; each text takes its type.
    expect(flat.type).toBe('View');
    expect(StyleSheet.flatten(flat.props.style)).toEqual({ paddingTop: 4 });
    expect(renderedText(flat)).toBe('Day1. ab  \u2022 deepafter');
    const row = getByTestId('journal-markdown-item-20');
    expect(StyleSheet.flatten(row.props.style).flexDirection).toBe('row');
    const text = getByTestId('journal-markdown-item-text-20');
    expect(renderedText(text)).toBe('deep');
    const textStyle = StyleSheet.flatten(text.props.style);
    expect(textStyle).toEqual(expect.objectContaining({ color: 'red', flexGrow: 1, flexBasis: 0 }));
    expect(textStyle.paddingTop).toBeUndefined();
    expect(getByTestId('journal-markdown-bold-25')).toBeTruthy();
    const marker = StyleSheet.flatten(getByTestId('journal-markdown-ordinal-7').props.style);
    expect(marker.paddingTop).toBeUndefined();
  });

  it('splits a text style into its type and its box', () => {
    expect(
      splitTextStyle([
        { fontSize: 18, color: 'red' },
        { marginTop: 2, flex: 1 },
      ]),
    ).toEqual({
      type: { fontSize: 18, color: 'red' },
      box: { marginTop: 2, flex: 1 },
    });
    expect(splitTextStyle(undefined)).toEqual({ type: {}, box: {} });
  });

  it('draws a heading at its rung, inside the flat text', () => {
    const { getByTestId } = render(<ReadOnlyMarkdownText body={'x\n# Big'} testID="flat" />);
    const heading = getByTestId('journal-markdown-heading-2');
    expect(StyleSheet.flatten(heading.props.style).fontSize).toBe(editorialType.title.fontSize);
    expect(heading.props.accessibilityRole).toBe('header');
    expect(renderedText(heading)).toBe('Big');
  });

  it('dims a checked task and leaves an open one at full ink', () => {
    const { getByTestId, queryByTestId } = render(
      <ReadOnlyMarkdownText body={'- [X] done\n- [ ] open'} testID="flat" />,
    );
    const done = getByTestId('journal-markdown-task-done-0');
    expect(StyleSheet.flatten(done.props.style).color).toBe(colors.paper.inkSoft);
    expect(queryByTestId('journal-markdown-task-done-11')).toBeNull();
  });

  it('keeps task glyphs non-interactive when no finished-entry handler is supplied', () => {
    const { getByTestId } = render(<ReadOnlyMarkdownText body="- [ ] source task" testID="flat" />);
    const checkbox = getByTestId('journal-markdown-checkbox-0');

    expect(checkbox.props.onPress).toBeUndefined();
    expect(checkbox.props.accessibilityRole).toBeUndefined();
    expect(checkbox.props.accessibilityState).toBeUndefined();
  });

  it('splits around each rule, drawing a hairline and none of its characters', () => {
    const { getByTestId } = render(
      <ReadOnlyMarkdownText
        body={'above\n***\nbelow\n---'}
        style={{ color: 'red' }}
        testID="flat"
      />,
    );
    const container = getByTestId('flat');
    expect(renderedText(container)).toBe('abovebelow');
    const rule = getByTestId('journal-markdown-rule-6');
    expect(StyleSheet.flatten(rule.props.style).height).toBe(StyleSheet.hairlineWidth);
    expect(getByTestId('journal-markdown-rule-16')).toBeTruthy();
  });

  it('draws a body that is only a rule as the hairline alone', () => {
    const { getByTestId } = render(<ReadOnlyMarkdownText body="___" testID="flat" />);
    expect(renderedText(getByTestId('flat'))).toBe('');
    expect(getByTestId('journal-markdown-rule-0')).toBeTruthy();
  });
});

describe('ReadOnlyMarkdownText -- the inline dialect (#3253)', () => {
  const BODY = 'I ~~hated~~ ==loved== the `quiet` at [the lake](https://example.org/lake) #rest';
  const Platform = require('react-native').Platform as { OS: string };
  let originalOS: string;
  beforeEach(() => {
    originalOS = Platform.OS;
  });
  afterEach(() => {
    Platform.OS = originalOS;
    jest.restoreAllMocks();
  });

  const styleOf = (node: RenderedNode) => StyleSheet.flatten(node.props.style);

  it.each([
    ['strike', 4, 'hated', { textDecorationLine: 'line-through' }],
    ['highlight', 14, 'loved', { backgroundColor: colors.paper.textHighlight }],
    ['code', 27, 'quiet', { fontFamily: fonts.mono, backgroundColor: colors.paper.backgroundAlt }],
    ['link', 38, 'the lake', { color: accent.strong, textDecorationLine: 'underline' }],
    ['tag', 74, '#rest', { color: accent.strong }],
  ])('draws %s at its source offset, its delimiters hidden', (style, start, text, drawn) => {
    const { getByTestId } = render(<ReadOnlyMarkdownText body={BODY} testID="flat" />);
    const node = getByTestId(`journal-markdown-${style}-${start}`);
    expect(renderedText(node)).toBe(text);
    expect(styleOf(node)).toEqual(drawn);
    expect(renderedText(getByTestId('flat'))).toBe('I hated loved the quiet at the lake #rest');
  });

  it('gives a highlight a wash of its own, told from the two anchor washes and a quote', () => {
    const { textHighlight, anchorHighlight, quoteHighlight, backgroundAlt } = colors.paper;
    expect(new Set([textHighlight, anchorHighlight, quoteHighlight, backgroundAlt]).size).toBe(4);
  });

  it.each(['<u>~~a~~</u>', '[~~a~~](https://x.org)'])(
    'draws both lines on the innermost text of %j, since native drops the outer one',
    (body) => {
      const { getByText } = render(<ReadOnlyMarkdownText body={body} />);
      expect(styleOf(getByText('a')).textDecorationLine).toBe('underline line-through');
    },
  );

  it('opens a link in the system browser and says where it goes', () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const { getByTestId } = render(<ReadOnlyMarkdownText body={BODY} />);
    const link = getByTestId('journal-markdown-link-38');
    expect(link.props.accessibilityRole).toBe('link');
    expect(link.props.accessibilityHint).toBe('Opens example.org');
    expect(link.props.href).toBeUndefined();
    fireEvent.press(link);
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(openURL).toHaveBeenCalledWith('https://example.org/lake');
  });

  it('is a real anchor on web, whose own navigation gives way to the new tab', () => {
    Platform.OS = 'web';
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const { getByTestId } = render(<ReadOnlyMarkdownText body="https://x.org." />);
    const link = getByTestId('journal-markdown-link-0');
    expect(link.props.href).toBe('https://x.org');
    expect(link.props.hrefAttrs).toEqual({ rel: 'noopener noreferrer', target: '_blank' });
    const event = { preventDefault: jest.fn(), stopPropagation: jest.fn() };
    fireEvent.press(link, event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    expect(openURL).toHaveBeenCalledWith('https://x.org');
  });

  it('uses the matching elements on web for code and struck text', () => {
    Platform.OS = 'web';
    const { getByTestId } = render(<ReadOnlyMarkdownText body="`a` ~~b~~" />);
    expect(getByTestId('journal-markdown-code-1').props.role).toBe('code');
    expect(getByTestId('journal-markdown-strike-6').props.role).toBe('deletion');
  });

  it('draws a javascript: link as the prose it is, with nothing to press', () => {
    const { getByTestId, queryByTestId } = render(
      <ReadOnlyMarkdownText body="[x](javascript:alert(1))" testID="flat" />,
    );
    expect(renderedText(getByTestId('flat'))).toBe('[x](javascript:alert(1))');
    expect(queryByTestId(/journal-markdown-link/u)).toBeNull();
  });
});

/** The unseen sizers are hidden from assistive technology, so queries must ask for them. */
const HIDDEN = { includeHiddenElements: true };

/** The text of every unseen (aria-hidden) element under a node, in order. */
function unseenTexts(node: RenderedNode): string[] {
  if (node.props['aria-hidden'] === true && typeof node.type === 'string') {
    return [node.children.join('')];
  }
  return node.children.flatMap((child: RenderedNode | string) =>
    typeof child === 'string' ? [] : unseenTexts(child),
  );
}

describe('ReadOnlyMarkdownText -- continuation lines (#3800)', () => {
  it.each([
    ['a bullet', '- one\n  two', ['\u2022 ']],
    ['a numbered item', '1. one\n   two', ['0. ']],
    // A checkbox column is a drawn cell, not sized by unseen text.
    ['a checkbox', '- [x] one\n      two', []],
  ])(
    'sets a continuation line of %s as a row on its item’s marker column, with no marker',
    (_name, body, sizers) => {
      const { getByTestId, queryByTestId } = render(
        <ReadOnlyMarkdownText body={body} testID="flat" />,
      );
      const start = String(body.indexOf('\n') + 1);
      const row = getByTestId(`journal-markdown-continuation-${start}`);
      expect(StyleSheet.flatten(row.props.style).flexDirection).toBe('row');
      // The block's marker shapes, in no ink: the column is as wide as the
      // item's, so the text below starts exactly where the text above does.
      const column = getByTestId(`journal-markdown-item-marker-${start}`, HIDDEN);
      expect(unseenTexts(column)).toEqual(sizers);
      expect(renderedText(column)).toBe('');
      expect(renderedText(getByTestId(`journal-markdown-item-text-${start}`))).toBe('two');
      expect(queryByTestId(`journal-markdown-item-${start}`)).toBeNull();
      expect(renderedText(getByTestId('flat')).endsWith('onetwo')).toBe(true);
    },
  );

  it('gives a checkbox’s continuation line an empty cell as wide as the checkbox’s own', () => {
    const { getByTestId } = render(<ReadOnlyMarkdownText body={'- [x] one\n      two'} />);
    /** The style of the one cell a task row's marker column holds. */
    const cellStyle = (id: string): { width?: number; height?: number } => {
      const cell = within(getByTestId(id)).UNSAFE_getAllByType(View).at(-1);
      return StyleSheet.flatten(cell?.props.style);
    };
    const item = cellStyle('journal-markdown-item-marker-0');
    const continuation = cellStyle('journal-markdown-item-marker-10');
    expect(continuation.width).toEqual(expect.any(Number));
    expect(continuation.width).toBe(item.width);
    expect(continuation.height).toBe(item.height);
  });

  it('keeps the unseen sizers in the ordinal’s tabular figures', () => {
    const { UNSAFE_getAllByProps } = render(<ReadOnlyMarkdownText body={'12. one\n    two'} />);
    const sizers = UNSAFE_getAllByProps({ 'aria-hidden': true }).filter(
      (node) => typeof node.type === 'string',
    );
    expect(sizers.length).toBeGreaterThan(0);
    for (const sizer of sizers) {
      const style = StyleSheet.flatten(sizer.props.style);
      expect(style.fontVariant).toEqual(['tabular-nums']);
      expect(style.color).toBe('transparent');
      expect(sizer.props.selectable).toBe(false);
    }
  });

  it('indents a nested item’s continuation line with the item', () => {
    const { getByTestId } = render(<ReadOnlyMarkdownText body={'- a\n  - b\n    c'} />);
    expect(renderedText(getByTestId('journal-markdown-item-4'))).toBe('  \u2022 b');
    expect(renderedText(getByTestId('journal-markdown-continuation-10'))).toBe('  c');
  });

  it('dims the continuation line of a checked task with it', () => {
    const { getByTestId } = render(<ReadOnlyMarkdownText body={'- [x] one\n      two'} />);
    expect(renderedText(getByTestId('journal-markdown-task-done-10'))).toBe('two');
  });
});
