/* eslint-env jest */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, configure, fireEvent, render } from '@testing-library/react-native';
import React, { useRef, useState } from 'react';
import { StyleSheet, type TextInput } from 'react-native';

import HighlightedBody from '../HighlightedBody';
import { BULLET_MARKERS, INLINE_STYLES, parseJournalMarkdown } from '../journalMarkdown';
import LiveMarkdownBody from '../LiveMarkdownBody';
import { LIVE_TAB_STYLE } from '../LiveMarkdownStyles';
import { liveSelectionCss } from '../liveSelectionStyle';
import { buildMirrorModel, visibleMirrorRuns } from '../markdownMirror';

import { CORPUS } from './fixtures/journalMarkdownCorpus';

import { accent, colors, writingField } from '@/design/tokens';

const Platform = require('react-native').Platform as { OS: string };

// The mirror is hidden from assistive technology by design, and the testing
// library's queries honour that by default; these tests look at it anyway.
// The accessibility test below checks the hiding with the default restored.
configure({ defaultIncludeHiddenElements: true });

/** The tab stop the field and the mirror share on web. */
const LIVE_TAB_COLUMNS = (LIVE_TAB_STYLE as { tabSize: number }).tabSize;

type RenderedNode = ReturnType<ReturnType<typeof render>['getByTestId']>;

/** Every string leaf under a node, in render order, verbatim. */
function renderedText(node: RenderedNode): string {
  return node.children
    .map((child: RenderedNode | string) =>
      typeof child === 'string' ? child : renderedText(child),
    )
    .join('');
}

/** Every testID a HOST element under a node carries (composites repeat their host's). */
function testIDsUnder(node: RenderedNode): string[] {
  const isHost = typeof node.type === 'string';
  const own = isHost && typeof node.props.testID === 'string' ? [node.props.testID as string] : [];
  return [
    ...own,
    ...node.children.flatMap((child: RenderedNode | string) =>
      typeof child === 'string' ? [] : testIDsUnder(child),
    ),
  ];
}

interface HarnessProps {
  initial: string;
  onChangeBody?: (next: string) => void;
  onBodySelectionChange?: (selection: { start: number; end: number }) => void;
  fieldRef?: React.RefObject<TextInput | null>;
}

/** The body field as the entry screen owns it: parent state fed back as the value. */
function Harness({
  initial,
  onChangeBody,
  onBodySelectionChange,
  fieldRef,
}: HarnessProps): React.JSX.Element {
  const [body, setBody] = useState(initial);
  const ownRef = useRef<TextInput>(null);
  const inputRef = fieldRef ?? ownRef;
  return (
    <LiveMarkdownBody
      body={body}
      onChangeBody={(next) => {
        onChangeBody?.(next);
        setBody(next);
      }}
      onBodySelectionChange={onBodySelectionChange}
      bodyPlaceholder="Write"
      inputRef={inputRef}
    />
  );
}

interface MutableGlobal {
  window?: { matchMedia: (query: string) => { matches: boolean } };
  document?: Document;
}

describe('LiveMarkdownBody on web', () => {
  let originalOS: string;
  beforeEach(() => {
    originalOS = Platform.OS;
    Platform.OS = 'web';
  });
  afterEach(() => {
    Platform.OS = originalOS;
    delete (globalThis as MutableGlobal).window;
  });

  it('styles bold on the keystroke that completes the closing delimiter', () => {
    const { getByTestId, queryByTestId } = render(<Harness initial="" />);
    const input = getByTestId('journal-body-input');

    fireEvent.changeText(input, '**a*');
    expect(queryByTestId('journal-live-bold-2')).toBeNull();

    fireEvent.changeText(input, '**a**');
    expect(renderedText(getByTestId('journal-live-bold-2'))).toBe('a');
    expect(getByTestId('journal-body-input').props.value).toBe('**a**');
  });

  it.each([
    ['**a**', 'bold', 2],
    ['*a*', 'bold', 1],
    ['__a__', 'bold', 2],
    ['_a_', 'italic', 1],
    ['<u>a</u>', 'underline', 3],
    ['~~a~~', 'strike', 2],
    ['==a==', 'highlight', 2],
    ['`a`', 'code', 1],
    ['[a](https://x.org)', 'link', 1],
  ])('renders %j as %s in the mirror', (body, style, start) => {
    const { getByTestId } = render(<Harness initial={body} />);
    expect(renderedText(getByTestId(`journal-live-${style}-${start}`))).toBe('a');
  });

  it('draws underline as a decoration and bold without a heavier (wider) face', () => {
    const { getByTestId } = render(<Harness initial="**b** <u>u</u>" />);
    const bold = StyleSheet.flatten(getByTestId('journal-live-bold-2').props.style);
    expect(bold.fontWeight).toBeUndefined();
    expect(bold.textShadowColor).toBe(colors.paper.ink);
    expect(StyleSheet.flatten(getByTestId('journal-live-underline-9').props.style)).toMatchObject({
      textDecorationLine: 'underline',
    });
  });

  it('draws a link and a tag in accent ink, keeps the address dimmed, and offers no press', () => {
    const { getByTestId } = render(<Harness initial="[a](https://x.org) #tag" />);
    select(getByTestId('journal-body-input'), 23);
    const link = getByTestId('journal-live-link-1');
    expect(StyleSheet.flatten(link.props.style)).toMatchObject({
      color: accent.strong,
      textDecorationLine: 'underline',
    });
    expect(link.props.onPress).toBeUndefined();
    const address = getByTestId('journal-live-delimiter-2');
    expect(renderedText(address)).toBe('](https://x.org)');
    expect(StyleSheet.flatten(address.props.style).color).toBe(colors.paper.inkSoft);
    const tag = getByTestId('journal-live-tag-19');
    expect(StyleSheet.flatten(tag.props.style).color).toBe(accent.strong);

    // The caret in the text brings the whole address up to full ink.
    select(getByTestId('journal-body-input'), 2);
    expect(StyleSheet.flatten(getByTestId('journal-live-delimiter-2').props.style).color).toBe(
      colors.paper.ink,
    );
  });

  it.each(CORPUS)('draws every character of %j and styles exactly the model runs', (body) => {
    const { getByTestId } = render(<Harness initial={body} />);
    const mirror = getByTestId('journal-body-mirror');
    expect(renderedText(mirror)).toBe(body);

    const expected = buildMirrorModel(parseJournalMarkdown(body), {
      start: Array.from(body).length,
      end: Array.from(body).length,
    })
      .flatMap(visibleMirrorRuns)
      .flatMap((run) =>
        INLINE_STYLES.filter((style) => run[style]).map(
          (style) => `journal-live-${style}-${run.start}`,
        ),
      )
      .sort();
    const rendered = testIDsUnder(mirror)
      .filter((id) => INLINE_STYLES.some((style) => id.startsWith(`journal-live-${style}-`)))
      .sort();
    expect(rendered).toEqual(expected);
    for (const id of rendered) {
      const start = Number(id.split('-').at(-1));
      const run = buildMirrorModel(parseJournalMarkdown(body), { start: 0, end: 0 })
        .flatMap(visibleMirrorRuns)
        .find((candidate) => candidate.start === start);
      expect(renderedText(getByTestId(id))).toBe(run?.text);
    }
  });

  it.each([...BULLET_MARKERS])(
    'keeps a typed %j marker in the source and draws the line as a bullet',
    (marker) => {
      const onChangeBody = jest.fn();
      const { getByTestId } = render(<Harness initial="" onChangeBody={onChangeBody} />);
      fireEvent.changeText(getByTestId('journal-body-input'), `${marker} item`);
      expect(onChangeBody).toHaveBeenLastCalledWith(`${marker} item`);
      expect(renderedText(getByTestId('journal-live-bullet-0'))).toBe(`${marker} item`);
      expect(renderedText(getByTestId('journal-live-marker-0'))).toBe(`${marker} `);
    },
  );

  it.each([
    ['spaces', '- one\n  - two\n    - three', [0, 2, 4]],
    ['tabs', '- one\n\t- two\n\t\t- three', [0, 4, 8]],
  ])('indents three nesting levels (%s) exactly as read mode does', (_label, body, columns) => {
    const lineStarts = [0, ...Array.from(body.matchAll(/\n/gu), (match) => match.index + 1)];
    // Read mode draws each list line as its own row (#3252): indent, marker, text.
    const read = render(<HighlightedBody body={body} notes={[]} onOpen={jest.fn()} />);
    const readColumns = lineStarts.map((start) =>
      renderedText(read.getByTestId(`journal-markdown-item-${start}`)).indexOf('\u2022'),
    );
    read.unmount();

    const edit = render(<Harness initial={body} />);
    const mirrorColumns = lineStarts.map((start) => {
      const indent = edit.queryByTestId(`journal-live-indent-${start}`);
      const text = indent == null ? '' : renderedText(indent);
      return Array.from(text).reduce(
        (total, char) => total + (char === '\t' ? LIVE_TAB_COLUMNS : 1),
        0,
      );
    });

    expect(readColumns).toEqual(columns);
    expect(mirrorColumns).toEqual(readColumns);
  });

  it('draws a heading faux-bold at body size, with its ## dimmed and kept', () => {
    const { getByTestId } = render(<Harness initial={'x\n## Tuesday'} />);
    expect(renderedText(getByTestId('journal-live-heading-2'))).toBe('## Tuesday');
    expect(renderedText(getByTestId('journal-live-marker-2'))).toBe('## ');
    const content = getByTestId('journal-live-heading-content-5');
    expect(renderedText(content)).toBe('Tuesday');
    const style = StyleSheet.flatten(content.props.style);
    expect(style.textShadowColor).toBe(colors.paper.ink);
    expect(style.fontSize).toBeUndefined();
    expect(style.fontWeight).toBeUndefined();
  });

  it.each([
    ['1. walked', 'ordered', '1. '],
    ['- [x] called Sam', 'task', '- [x] '],
    ['---', 'rule', '---'],
  ])('keeps every character of %j and dims its prefix', (body, kind, marker) => {
    const { getByTestId } = render(<Harness initial={body} />);
    expect(renderedText(getByTestId(`journal-live-${kind}-0`))).toBe(body);
    const prefix = getByTestId('journal-live-marker-0');
    expect(renderedText(prefix)).toBe(marker);
    expect(StyleSheet.flatten(prefix.props.style).color).toBe(colors.paper.inkSoft);
  });

  it('keeps a quote marker in the source and draws the line as a quote', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="x" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');

    fireEvent.changeText(input, 'x\n> said');
    expect(onChangeBody).toHaveBeenLastCalledWith('x\n> said');
    const quote = getByTestId('journal-live-quote-2');
    expect(StyleSheet.flatten(quote.props.style).backgroundColor).toBe(colors.paper.backgroundAlt);
    expect(renderedText(getByTestId('journal-live-marker-2'))).toBe('> ');
  });

  it('draws block markers and delimiters in the soft ink instead of removing them', () => {
    const { getByTestId } = render(<Harness initial="- **a**" />);
    for (const id of ['journal-live-marker-0', 'journal-live-delimiter-2']) {
      const style = StyleSheet.flatten(getByTestId(id).props.style);
      expect(style.opacity).toBeUndefined();
      expect(style.color).toBe(colors.paper.inkSoft);
    }
    expect(renderedText(getByTestId('journal-live-marker-0'))).toBe('- ');
  });

  it('reveals the delimiters around the caret without touching the body', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="a **b** c" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    const inkOf = (id: string) => StyleSheet.flatten(getByTestId(id).props.style).color;

    fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 0, end: 0 } } });
    expect(inkOf('journal-live-delimiter-2')).toBe(colors.paper.inkSoft);

    for (const caret of [3, 4, 5, 6, 9]) {
      fireEvent(input, 'selectionChange', {
        nativeEvent: { selection: { start: caret, end: caret } },
      });
    }
    fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 4, end: 4 } } });
    expect(inkOf('journal-live-delimiter-2')).toBe(colors.paper.ink);
    expect(inkOf('journal-live-delimiter-5')).toBe(colors.paper.ink);

    expect(onChangeBody).not.toHaveBeenCalled();
    expect(getByTestId('journal-body-input').props.value).toBe('a **b** c');
  });

  it('follows a selection-handle drag that only the document selectionchange reports', () => {
    // iOS Safari fires no `select` for handle drags; the field's own
    // selection is read on the document event instead.
    (globalThis as MutableGlobal).document = new EventTarget() as unknown as Document;
    const fieldRef: React.RefObject<TextInput | null> = { current: null };
    const { getByTestId } = render(<Harness initial="a **b** c" fieldRef={fieldRef} />);
    const inkOf = () =>
      StyleSheet.flatten(getByTestId('journal-live-delimiter-2').props.style).color;
    expect(inkOf()).toBe(colors.paper.inkSoft);

    // A handle drag happens in the focused field.
    (fieldRef as { current: unknown }).current = {
      selectionStart: 4,
      selectionEnd: 4,
      isFocused: () => true,
    };
    act(() => {
      globalThis.document.dispatchEvent(new Event('selectionchange'));
    });
    expect(inkOf()).toBe(colors.paper.ink);
    delete (globalThis as MutableGlobal).document;
  });

  it('reports a caret only the document selectionchange saw to the fold-in (#2891)', () => {
    (globalThis as MutableGlobal).document = new EventTarget() as unknown as Document;
    const fieldRef: React.RefObject<TextInput | null> = { current: null };
    const onBodySelectionChange = jest.fn();
    render(
      <Harness
        initial="a **b** c"
        fieldRef={fieldRef}
        onBodySelectionChange={onBodySelectionChange}
      />,
    );
    (fieldRef as { current: unknown }).current = {
      selectionStart: 4,
      selectionEnd: 6,
      isFocused: () => true,
    };
    act(() => {
      globalThis.document.dispatchEvent(new Event('selectionchange'));
    });
    expect(onBodySelectionChange).toHaveBeenLastCalledWith({ start: 4, end: 6 });
    delete (globalThis as MutableGlobal).document;
  });

  it('ignores a document selectionchange while the field is not focused', () => {
    // Clicking a quote in the Sources panel moves the page's selection; the
    // unfocused field's own selectionStart is then not where the writer left
    // off, and must not become the next fold-in's insertion point.
    (globalThis as MutableGlobal).document = new EventTarget() as unknown as Document;
    const fieldRef: React.RefObject<TextInput | null> = { current: null };
    const onBodySelectionChange = jest.fn();
    render(
      <Harness
        initial="a **b** c"
        fieldRef={fieldRef}
        onBodySelectionChange={onBodySelectionChange}
      />,
    );
    onBodySelectionChange.mockClear();
    (fieldRef as { current: unknown }).current = {
      selectionStart: 0,
      selectionEnd: 0,
      isFocused: () => false,
    };
    act(() => {
      globalThis.document.dispatchEvent(new Event('selectionchange'));
    });
    expect(onBodySelectionChange).not.toHaveBeenCalled();
    delete (globalThis as MutableGlobal).document;
  });

  it("reports the field's own selection event to the fold-in as a plain span", () => {
    const onBodySelectionChange = jest.fn();
    const { getByTestId } = render(
      <Harness initial="a **b** c" onBodySelectionChange={onBodySelectionChange} />,
    );
    fireEvent(getByTestId('journal-body-input'), 'selectionChange', {
      nativeEvent: { selection: { start: 2, end: 2 } },
    });
    expect(onBodySelectionChange).toHaveBeenLastCalledWith({ start: 2, end: 2 });
  });

  it('inserts typing inside a span at the exact source position', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="a **bd** c" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 5, end: 5 } } });
    fireEvent.changeText(input, 'a **bcd** c');
    expect(onChangeBody).toHaveBeenCalledWith('a **bcd** c');
    expect(renderedText(getByTestId('journal-live-bold-4'))).toBe('bcd');
  });

  it('hides the mirror from assistive technology and leaves the field as the one voice', () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<Harness initial="**a**" />);
    const mirror = getByTestId('journal-body-mirror');
    // On the web aria-hidden is the whole hide (react-native-web drops the two
    // native props), so decorativeHidden() sends nothing else to the DOM (#3009).
    expect(mirror.props['aria-hidden']).toBe(true);
    expect(mirror.props).not.toHaveProperty('importantForAccessibility');
    expect(mirror.props).not.toHaveProperty('accessibilityElementsHidden');
    expect(mirror.props.pointerEvents).toBe('none');
    expect(StyleSheet.flatten(mirror.props.style)).toMatchObject({ position: 'absolute' });
    expect(queryByTestId('journal-body-mirror', { includeHiddenElements: false })).toBeNull();
    expect(queryByTestId('journal-live-bold-2', { includeHiddenElements: false })).toBeNull();
    expect(getByLabelText('Entry body').props.value).toBe('**a**');
  });

  it('lays the mirror BEHIND the field, so nothing it paints covers the caret or selection', () => {
    const { getByTestId } = render(<Harness initial={'> quoted **a**'} />);
    const mirror = StyleSheet.flatten(getByTestId('journal-body-mirror').props.style);
    const field = StyleSheet.flatten(getByTestId('journal-body-input').props.style);
    expect(field.position).toBe('relative');
    expect(Number(field.zIndex)).toBeGreaterThan(Number(mirror.zIndex));
    // The field is see-through, so the quote wash beneath it still shows.
    expect(field.backgroundColor).toBe('transparent');
  });

  it('renders the mirror with the field\u2019s font and first-line inset, on a block box', () => {
    const { getByTestId } = render(<Harness initial="a" />);
    const mirror = getByTestId('journal-body-mirror');
    const field = StyleSheet.flatten(getByTestId('journal-body-input').props.style);
    const text = StyleSheet.flatten(mirror.children[0]!.props.style);
    expect(StyleSheet.flatten(mirror.props.style).paddingTop).toBe(field.paddingTop);
    expect(text.paddingTop).toBeUndefined();
    for (const key of ['fontFamily', 'fontSize', 'lineHeight', 'fontWeight', 'letterSpacing']) {
      expect(text[key as keyof typeof text]).toBe(field[key as keyof typeof field]);
    }
  });

  it('hides only the field glyph fill, keeping caret, IME and spelling marks visible', () => {
    const { getByTestId } = render(<Harness initial="a" />);
    const style = StyleSheet.flatten(getByTestId('journal-body-input').props.style) as Record<
      string,
      unknown
    >;
    // ``color`` stays ink: the IME composition underline and text decorations
    // are drawn in it. Only the glyph FILL is transparent.
    expect(style.color).toBe(colors.paper.ink);
    expect(style.WebkitTextFillColor).toBe('transparent');
    expect(style.caretColor).toBe(writingField.caret);
    expect(style.tabSize).toBe(4);
  });

  it('installs a see-through selection highlight for the field while the mirror is on', () => {
    const head = { appendChild: jest.fn() };
    const created: { id: string; textContent: string }[] = [];
    (globalThis as MutableGlobal).document = Object.assign(new EventTarget(), {
      head,
      getElementById: (id: string) => created.find((node) => node.id === id) ?? null,
      createElement: () => {
        const node = { id: '', textContent: '' };
        created.push(node);
        return node;
      },
    }) as unknown as Document;
    render(<Harness initial="a" />);
    render(<Harness initial="b" />);
    expect(head.appendChild).toHaveBeenCalledTimes(1);
    expect(created[0]!.textContent).toBe(liveSelectionCss());
    delete (globalThis as MutableGlobal).document;
  });

  it('turns the mirror off under forced colors, keeping the field glyphs visible', () => {
    (globalThis as MutableGlobal).window = {
      matchMedia: (query) => ({ matches: query === '(forced-colors: active)' }),
    };
    const { getByTestId, queryByTestId } = render(<Harness initial="**a**" />);
    expect(queryByTestId('journal-body-mirror')).toBeNull();
    expect(StyleSheet.flatten(getByTestId('journal-body-input').props.style).color).toBe(
      colors.paper.ink,
    );
  });

  it('keeps the mirror when the media query does not match', () => {
    (globalThis as MutableGlobal).window = { matchMedia: () => ({ matches: false }) };
    const { getByTestId } = render(<Harness initial="a" />);
    expect(getByTestId('journal-body-mirror')).toBeTruthy();
  });
});

/** A keydown as react-native-web hands it to onKeyPress. */
function keyPress(key: string, modifiers: Record<string, boolean | number> = {}) {
  const preventDefault = jest.fn();
  return { event: { nativeEvent: { key, ...modifiers }, preventDefault }, preventDefault };
}

function select(input: RenderedNode, start: number, end = start) {
  fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start, end } } });
}

describe('LiveMarkdownBody keyboard commands', () => {
  let originalOS: string;
  let originalNavigator: PropertyDescriptor | undefined;
  beforeEach(() => {
    originalOS = Platform.OS;
    Platform.OS = 'web';
    originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: { platform: 'Linux x86_64', userAgent: 'X11; Linux' },
      configurable: true,
    });
  });
  afterEach(() => {
    Platform.OS = originalOS;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    delete (globalThis as MutableGlobal).document;
  });

  it.each([
    ['b', 'a **word**', { start: 4, end: 8 }],
    ['i', 'a _word_', { start: 3, end: 7 }],
    ['u', 'a <u>word</u>', { start: 5, end: 9 }],
  ])('Ctrl+%s wraps the selection and claims the key', (key, expected, selection) => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 2, 6);
    const { event, preventDefault } = keyPress(key, { ctrlKey: true });

    fireEvent(input, 'keyPress', event);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onChangeBody).toHaveBeenCalledWith(expected);
    expect(getByTestId('journal-body-input').props.selection).toEqual(selection);
  });

  it.each<[string, string, Record<string, boolean>, string]>([
    ['Ctrl+Shift+X', 'X', { shiftKey: true }, 'a ~~word~~'],
    ['Ctrl+Shift+H', 'H', { shiftKey: true }, 'a ==word=='],
    ['Ctrl+E', 'e', {}, 'a `word`'],
    ['Ctrl+K', 'k', {}, 'a [word]()'],
    ['Ctrl+Shift+7', '7', { shiftKey: true }, '1. a word'],
    ['Ctrl+Shift+8', '8', { shiftKey: true }, '- a word'],
    ['Ctrl+Shift+9', '9', { shiftKey: true }, '- [ ] a word'],
    ['Ctrl+Alt+2', '2', { altKey: true }, '## a word'],
  ])('%s formats the selection and claims the key (#3255)', (_chord, key, held, expected) => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 2, 6);
    const { event, preventDefault } = keyPress(key, { ctrlKey: true, ...held });
    fireEvent(input, 'keyPress', event);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onChangeBody).toHaveBeenCalledWith(expected);
  });

  describe('Link with an address on the clipboard (#3255)', () => {
    function withClipboard(text: string) {
      const readText = jest.fn(() => Promise.resolve(text));
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          platform: 'Linux x86_64',
          clipboard: { readText },
          permissions: { query: () => Promise.resolve({ state: 'granted' }) },
        },
        configurable: true,
      });
      return readText;
    }

    it('writes the link at once and then fills in its address', async () => {
      withClipboard(' https://x.org/a\n');
      const onChangeBody = jest.fn();
      const { getByTestId } = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
      const input = getByTestId('journal-body-input');
      select(input, 2, 6);
      fireEvent(input, 'keyPress', keyPress('k', { ctrlKey: true }).event);
      expect(onChangeBody.mock.calls).toEqual([['a [word]()']]);
      await act(async () => {});
      expect(onChangeBody).toHaveBeenLastCalledWith('a [word](https://x.org/a)');
      expect(getByTestId('journal-body-input').props.selection).toEqual({ start: 25, end: 25 });
    });

    it('leaves the link waiting when the writer has already typed on', async () => {
      withClipboard('https://x.org');
      const onChangeBody = jest.fn();
      const { getByTestId } = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
      const input = getByTestId('journal-body-input');
      select(input, 2, 6);
      fireEvent(input, 'keyPress', keyPress('k', { ctrlKey: true }).event);
      fireEvent.changeText(input, 'a [word](h)');
      await act(async () => {});
      expect(onChangeBody).toHaveBeenLastCalledWith('a [word](h)');
    });

    it('leaves the link waiting when the caret has moved, or the page is gone', async () => {
      withClipboard('https://x.org');
      const onChangeBody = jest.fn();
      const view = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
      const input = view.getByTestId('journal-body-input');
      select(input, 2, 6);
      fireEvent(input, 'keyPress', keyPress('k', { ctrlKey: true }).event);
      select(input, 0);
      await act(async () => {});
      expect(onChangeBody).toHaveBeenLastCalledWith('a [word]()');

      view.unmount();
      const second = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
      select(second.getByTestId('journal-body-input'), 2, 6);
      fireEvent(
        second.getByTestId('journal-body-input'),
        'keyPress',
        keyPress('k', { ctrlKey: true }).event,
      );
      second.unmount();
      await act(async () => {});
      expect(onChangeBody).toHaveBeenLastCalledWith('a [word]()');
    });

    it('reads the clipboard for nothing else: not to unlink, nor for another style', async () => {
      const readText = withClipboard('https://x.org');
      const { getByTestId } = render(<Harness initial="[a](https://y.org) word" />);
      const input = getByTestId('journal-body-input');
      select(input, 2);
      fireEvent(input, 'keyPress', keyPress('k', { ctrlKey: true }).event);
      fireEvent(input, 'keyPress', keyPress('b', { ctrlKey: true }).event);
      await act(async () => {});
      expect(readText).not.toHaveBeenCalled();
    });
  });

  it('toggles the same span back off on a second press', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), 2, 6);
    fireEvent(
      getByTestId('journal-body-input'),
      'keyPress',
      keyPress('b', { ctrlKey: true }).event,
    );
    fireEvent(
      getByTestId('journal-body-input'),
      'keyPress',
      keyPress('b', { ctrlKey: true }).event,
    );
    expect(onChangeBody).toHaveBeenLastCalledWith('a word');
  });

  it('uses Command, not Control, on an Apple browser', () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { platform: 'MacIntel' },
      configurable: true,
    });
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 2, 6);
    const control = keyPress('b', { ctrlKey: true });
    fireEvent(input, 'keyPress', control.event);
    expect(control.preventDefault).not.toHaveBeenCalled();
    fireEvent(input, 'keyPress', keyPress('b', { metaKey: true }).event);
    expect(onChangeBody).toHaveBeenCalledWith('a **word**');
  });

  it.each([
    ['an active composition', { ctrlKey: true, isComposing: true }],
    ['the IME keyCode', { ctrlKey: true, keyCode: 229 }],
    ['Alt', { ctrlKey: true, altKey: true }],
  ])('leaves Ctrl+B alone during %s', (_label, modifiers) => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="a word" onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), 2, 6);
    const { event, preventDefault } = keyPress('b', modifiers);
    fireEvent(getByTestId('journal-body-input'), 'keyPress', event);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onChangeBody).not.toHaveBeenCalled();
  });

  it('leaves ordinary typing alone', () => {
    const { getByTestId } = render(<Harness initial="a" />);
    const { event, preventDefault } = keyPress('b');
    fireEvent(getByTestId('journal-body-input'), 'keyPress', event);
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('claims a shortcut it cannot apply without changing the body', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="forward" onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), 3);
    const { event, preventDefault } = keyPress('i', { ctrlKey: true });
    fireEvent(getByTestId('journal-body-input'), 'keyPress', event);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onChangeBody).not.toHaveBeenCalled();
  });

  it('opens an empty pair at a collapsed caret, with the caret inside it', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="say " onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), 4);
    fireEvent(
      getByTestId('journal-body-input'),
      'keyPress',
      keyPress('b', { ctrlKey: true }).event,
    );
    expect(onChangeBody).toHaveBeenCalledWith('say ****');
    expect(getByTestId('journal-body-input').props.selection).toEqual({ start: 6, end: 6 });
  });

  it('applies the command through the browser when it can, for native undo', () => {
    const execCommand = jest.fn(() => {
      node.value = 'a **word**';
      return true;
    });
    const node = { value: 'a word', setSelectionRange: jest.fn() };
    (globalThis as MutableGlobal).document = Object.assign(new EventTarget(), {
      execCommand,
    }) as unknown as Document;
    const fieldRef: React.RefObject<TextInput | null> = { current: null };
    const onChangeBody = jest.fn();
    const { getByTestId } = render(
      <Harness initial="a word" onChangeBody={onChangeBody} fieldRef={fieldRef} />,
    );
    (fieldRef as { current: unknown }).current = node;
    select(getByTestId('journal-body-input'), 2, 6);
    fireEvent(
      getByTestId('journal-body-input'),
      'keyPress',
      keyPress('b', { ctrlKey: true }).event,
    );

    expect(execCommand).toHaveBeenCalledWith('insertText', false, '**word**');
    expect(node.setSelectionRange).toHaveBeenLastCalledWith(4, 8);
    // The browser's own input event carries the text; the controlled fallback stays out.
    expect(onChangeBody).not.toHaveBeenCalled();
  });

  it('indents the caret list line on Tab and claims the key', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial={'- a\n- b'} onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), 7);
    const { event, preventDefault } = keyPress('Tab');
    fireEvent(getByTestId('journal-body-input'), 'keyPress', event);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onChangeBody).toHaveBeenCalledWith('- a\n  - b');
    expect(getByTestId('journal-body-input').props.selection).toEqual({ start: 9, end: 9 });
  });

  it('outdents on Shift+Tab', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial={'- a\n  - b'} onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), 9);
    const { event, preventDefault } = keyPress('Tab', { shiftKey: true });
    fireEvent(getByTestId('journal-body-input'), 'keyPress', event);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onChangeBody).toHaveBeenCalledWith('- a\n- b');
  });

  it.each([
    ['Tab on a prose line', 'prose', 2, {}],
    ['Shift+Tab on a level-0 item', '- a', 3, { shiftKey: true }],
    ['Ctrl+Tab', '- a', 3, { ctrlKey: true }],
  ])('lets %s move focus instead', (_label, initial, caret, modifiers) => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial={initial} onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), caret);
    const { event, preventDefault } = keyPress('Tab', modifiers);
    fireEvent(getByTestId('journal-body-input'), 'keyPress', event);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onChangeBody).not.toHaveBeenCalled();
  });

  it('keeps the caret on the same character past an emoji when an item moves', () => {
    const onChangeBody = jest.fn();
    const body = '\u{1F600}\n- a\u{1F600}b';
    const { getByTestId } = render(<Harness initial={body} onChangeBody={onChangeBody} />);
    // UTF-16 8 sits between the second emoji and "b".
    select(getByTestId('journal-body-input'), 8);
    fireEvent(getByTestId('journal-body-input'), 'keyPress', keyPress('Tab').event);
    expect(onChangeBody).toHaveBeenCalledWith('\u{1F600}\n  - a\u{1F600}b');
    expect(getByTestId('journal-body-input').props.selection).toEqual({ start: 10, end: 10 });
  });

  it('passes the input event a browser command fires straight through', () => {
    // The input event a command's execCommand fires is the command's own text.
    // Here it is shaped exactly like Return after a list item -- one line feed
    // after '- a' -- which the Return handler WOULD continue to '- a\n- '. It
    // must reach the body verbatim instead.
    const onChangeBody = jest.fn();
    const fieldRef: React.RefObject<TextInput | null> = { current: null };
    const { getByTestId } = render(
      <Harness initial="- a" onChangeBody={onChangeBody} fieldRef={fieldRef} />,
    );
    const input = getByTestId('journal-body-input');
    const node = { value: '- a', setSelectionRange: jest.fn() };
    (globalThis as MutableGlobal).document = {
      execCommand: jest.fn(() => {
        node.value = '- a\n';
        fireEvent.changeText(input, '- a\n');
        return true;
      }),
    } as unknown as Document;
    (fieldRef as { current: unknown }).current = node;
    select(input, 2, 3);
    fireEvent(input, 'keyPress', keyPress('u', { ctrlKey: true }).event);
    expect(onChangeBody.mock.calls[0]).toEqual(['- a\n']);
    expect(onChangeBody).not.toHaveBeenCalledWith('- a\n- ');
  });
});

describe('LiveMarkdownBody formatting toolbar', () => {
  // #3250: the owner places formatting controls at the top of the text window.
  it.each(['web', 'ios', 'android'])('mounts the toolbar above the body field on %s', (os) => {
    const originalOS = Platform.OS;
    Platform.OS = os;
    try {
      const { UNSAFE_root } = render(<Harness initial="" />);
      const order = testIDsUnder(UNSAFE_root).filter(
        (id) => id === 'journal-body-input' || id === 'journal-format-toolbar',
      );
      expect([...new Set(order)]).toEqual(['journal-format-toolbar', 'journal-body-input']);
    } finally {
      Platform.OS = originalOS;
    }
  });

  it('turns the caret line into a quote and back from the toolbar, reflecting it as selected', () => {
    const onChangeBody = jest.fn();
    const { getByTestId, getByRole } = render(
      <Harness initial={'first\nsaid'} onChangeBody={onChangeBody} />,
    );
    const input = getByTestId('journal-body-input');
    select(input, 8);
    fireEvent.press(getByRole('button', { name: 'Quote' }));
    expect(onChangeBody).toHaveBeenLastCalledWith('first\n> said');
    expect(getByTestId('journal-format-quote').props.accessibilityState).toMatchObject({
      selected: true,
    });
    fireEvent.press(getByRole('button', { name: 'Quote' }));
    expect(onChangeBody).toHaveBeenLastCalledWith('first\nsaid');
  });

  it('applies a toolbar action at the field selection and returns focus to the field', () => {
    const onChangeBody = jest.fn();
    const focus = jest.fn();
    const fieldRef: React.RefObject<TextInput | null> = { current: null };
    const { getByTestId, getByRole } = render(
      <Harness initial="a word" onChangeBody={onChangeBody} fieldRef={fieldRef} />,
    );
    (fieldRef as { current: unknown }).current = { focus };
    select(getByTestId('journal-body-input'), 2, 6);

    fireEvent.press(getByRole('button', { name: 'Underline' }));

    expect(focus).toHaveBeenCalledTimes(1);
    expect(onChangeBody).toHaveBeenCalledWith('a <u>word</u>');
  });

  it.each([
    ['Strikethrough', 'a ~~word~~'],
    ['Highlight', 'a ==word=='],
    ['Code', 'a `word`'],
    ['Link', 'a [word]()'],
    ['Heading', '# a word'],
  ])('%s runs the same command from the toolbar (#3255)', (name, expected) => {
    const onChangeBody = jest.fn();
    const { getByTestId, getByRole } = render(
      <Harness initial="a word" onChangeBody={onChangeBody} />,
    );
    select(getByTestId('journal-body-input'), 2, 6);
    fireEvent.press(getByRole('button', { name }));
    expect(onChangeBody).toHaveBeenLastCalledWith(expected);
  });

  it('cycles the heading level, the button naming where the line is', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="wrote" onChangeBody={onChangeBody} />);
    select(getByTestId('journal-body-input'), 5);
    const labels: string[] = [];
    for (let press = 0; press < 4; press += 1) {
      fireEvent.press(getByTestId('journal-format-heading'));
      labels.push(getByTestId('journal-format-heading').props.accessibilityLabel as string);
    }
    expect(onChangeBody.mock.calls.flat()).toEqual(['# wrote', '## wrote', '### wrote', 'wrote']);
    expect(labels.map((label) => label.split('.')[0])).toEqual([
      'Heading: level 1',
      'Heading: level 2',
      'Heading: level 3',
      'Heading',
    ]);
  });

  it('shows the style at the caret as the pressed action', () => {
    const { getByTestId } = render(<Harness initial="**a** b" />);
    const input = getByTestId('journal-body-input');
    const selected = (style: string) =>
      getByTestId(`journal-format-${style}`).props.accessibilityState.selected;

    select(input, 3);
    expect(selected('bold')).toBe(true);
    expect(selected('italic')).toBe(false);
    select(input, 7);
    expect(selected('bold')).toBe(false);
  });

  it('enables list actions on a list line and moves the item from the toolbar', () => {
    const onChangeBody = jest.fn();
    const { getByTestId, getByRole } = render(
      <Harness initial={'prose\n  - b'} onChangeBody={onChangeBody} />,
    );
    const input = getByTestId('journal-body-input');
    select(input, 2);
    expect(getByTestId('journal-format-indent').props.accessibilityState).toMatchObject({
      disabled: true,
    });

    select(input, 11);
    fireEvent.press(getByRole('button', { name: 'Outdent list item' }));
    expect(onChangeBody).toHaveBeenLastCalledWith('prose\n- b');
    expect(getByTestId('journal-format-outdent').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    fireEvent.press(getByRole('button', { name: 'Indent list item' }));
    expect(onChangeBody).toHaveBeenLastCalledWith('prose\n  - b');
  });

  it('enables Outdent on an item indented by less than a whole unit', () => {
    const onChangeBody = jest.fn();
    const { getByTestId, getByRole } = render(
      <Harness initial={' - a'} onChangeBody={onChangeBody} />,
    );
    select(getByTestId('journal-body-input'), 4);
    expect(getByTestId('journal-format-outdent').props.accessibilityState).toMatchObject({
      disabled: false,
    });
    fireEvent.press(getByRole('button', { name: 'Outdent list item' }));
    expect(onChangeBody).toHaveBeenLastCalledWith('- a');
  });

  it('does nothing to the body for an action the dialect cannot apply', () => {
    const onChangeBody = jest.fn();
    const { getByTestId, getByRole } = render(
      <Harness initial="forward" onChangeBody={onChangeBody} />,
    );
    select(getByTestId('journal-body-input'), 3);
    fireEvent.press(getByRole('button', { name: 'Italic' }));
    expect(onChangeBody).not.toHaveBeenCalled();
  });
});

describe('LiveMarkdownBody Backspace on list items', () => {
  it('outdents a nested item when Backspace removes its separator', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial={'- a\n  - b'} onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 8);
    fireEvent(input, 'keyPress', keyPress('Backspace').event);
    fireEvent.changeText(input, '- a\n  -b');
    expect(onChangeBody).toHaveBeenLastCalledWith('- a\n- b');
    expect(getByTestId('journal-body-input').props.selection).toEqual({ start: 6, end: 6 });
  });

  it('removes a level-0 prefix outright', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="- one" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 2);
    fireEvent.changeText(input, '-one');
    expect(onChangeBody).toHaveBeenLastCalledWith('one');
  });

  it('keeps a forward Delete exactly as the field reported it', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="-  x" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 2);
    fireEvent(input, 'keyPress', keyPress('Delete').event);
    fireEvent.changeText(input, '- x');
    expect(onChangeBody).toHaveBeenLastCalledWith('- x');
  });

  it('leaves ordinary deletion mid-item to the field', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="- one" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 4);
    fireEvent.changeText(input, '- oe');
    expect(onChangeBody).toHaveBeenLastCalledWith('- oe');
  });
});

describe('LiveMarkdownBody Shift+Return in a list (#3800)', () => {
  it('opens a continuation line under the item’s text when Shift is held', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="1. buy oats" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 11);
    fireEvent(input, 'keyPress', keyPress('Shift', { shiftKey: true }).event);
    fireEvent(input, 'keyPress', keyPress('Enter', { shiftKey: true }).event);
    fireEvent.changeText(input, '1. buy oats\n');
    expect(onChangeBody).toHaveBeenLastCalledWith('1. buy oats\n   ');
    expect(getByTestId('journal-body-input').props.selection).toEqual({ start: 15, end: 15 });
  });

  it('walks the whole sequence: continuation line, next item, out of the list', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(
      <Harness initial="- [ ] buy oats" onChangeBody={onChangeBody} />,
    );
    const input = getByTestId('journal-body-input');
    select(input, 14);
    fireEvent(input, 'keyPress', keyPress('Enter', { shiftKey: true }).event);
    fireEvent.changeText(input, '- [ ] buy oats\n');
    expect(onChangeBody).toHaveBeenLastCalledWith('- [ ] buy oats\n      ');
    select(input, 21);
    fireEvent.changeText(input, '- [ ] buy oats\n      kind');
    select(input, 25);
    fireEvent(input, 'keyPress', keyPress('Enter').event);
    fireEvent.changeText(input, '- [ ] buy oats\n      kind\n');
    expect(onChangeBody).toHaveBeenLastCalledWith('- [ ] buy oats\n      kind\n- [ ] ');
    select(input, 32);
    fireEvent(input, 'keyPress', keyPress('Enter').event);
    fireEvent.changeText(input, '- [ ] buy oats\n      kind\n- [ ] \n');
    expect(onChangeBody).toHaveBeenLastCalledWith('- [ ] buy oats\n      kind\n');
  });

  it('continues the list as before when the field reports Return without Shift', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="- a" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 3);
    fireEvent(input, 'keyPress', keyPress('Enter').event);
    fireEvent.changeText(input, '- a\n');
    expect(onChangeBody).toHaveBeenLastCalledWith('- a\n- ');
  });

  it('forgets Shift once the change it made is read, so a later paste is kept verbatim', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="- a" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    select(input, 3);
    fireEvent(input, 'keyPress', keyPress('Enter', { shiftKey: true }).event);
    fireEvent.changeText(input, '- a\n');
    select(input, 6);
    fireEvent.changeText(input, '- a\n  b\n  c\n- d');
    expect(onChangeBody).toHaveBeenLastCalledWith('- a\n  b\n  c\n- d');
  });
});

describe('LiveMarkdownBody on native', () => {
  it('keeps the visible TextInput with no mirror behind it', () => {
    const { getByTestId, queryByTestId } = render(<Harness initial="**a**" />);
    expect(queryByTestId('journal-body-mirror')).toBeNull();
    expect(StyleSheet.flatten(getByTestId('journal-body-input').props.style).color).toBe(
      colors.paper.ink,
    );
  });

  it('still continues a quote on Return and exits an empty one', () => {
    const onChangeBody = jest.fn();
    const { getByTestId } = render(<Harness initial="> a" onChangeBody={onChangeBody} />);
    const input = getByTestId('journal-body-input');
    fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 3, end: 3 } } });
    act(() => fireEvent.changeText(input, '> a\n'));
    expect(onChangeBody).toHaveBeenLastCalledWith('> a\n> ');
    act(() => fireEvent.changeText(getByTestId('journal-body-input'), '> a\n> \n'));
    expect(onChangeBody).toHaveBeenLastCalledWith('> a\n');
  });
});

/** How much taller a programmatic write makes the textarea's content in these tests. */
const GROWTH = 300;
/** A fractional scrollHeight, so the whole-pixel rounding is observable. */
const SUBPIXEL = 0.4;
const FOLDED_BODY = 'short\n\n> First quote\n> — Me\n\n> Second quote\n> — Me';

/** The field's flattened height as it is laid out. */
function bodyHeight(getByTestId: ReturnType<typeof render>['getByTestId']): number {
  return StyleSheet.flatten(getByTestId('journal-body-input').props.style).height as number;
}

/** The field driven straight from a test-owned body, the way a parent writes one. */
function Direct({ body, inputRef }: { body: string; inputRef: React.RefObject<TextInput | null> }) {
  return (
    <LiveMarkdownBody
      body={body}
      onChangeBody={() => undefined}
      bodyPlaceholder=""
      inputRef={inputRef}
    />
  );
}

describe('LiveMarkdownBody growth on programmatic change (#3001)', () => {
  let originalOS: string;
  beforeEach(() => {
    originalOS = Platform.OS;
    Platform.OS = 'web';
  });
  afterEach(() => {
    Platform.OS = originalOS;
    delete (globalThis as MutableGlobal).window;
  });

  it('grows the field when the body changes without an input event (a folded quote)', () => {
    const ref: React.RefObject<TextInput | null> = { current: null };
    const { getByTestId, rerender } = render(<Direct body="short" inputRef={ref} />);
    const min = bodyHeight(getByTestId);
    (ref as { current: unknown }).current = { scrollHeight: min + GROWTH + SUBPIXEL };

    rerender(<Direct body={FOLDED_BODY} inputRef={ref} />);

    const height = bodyHeight(getByTestId);
    expect(height).toBe(Math.ceil(min + GROWTH + SUBPIXEL));
    expect(height).toBeGreaterThan(min);
  });

  it('grows the field when a toolbar edit falls back to the controlled value (commit())', () => {
    const fieldRef: React.RefObject<TextInput | null> = { current: null };
    const { getByTestId, getByRole } = render(<Harness initial="a word" fieldRef={fieldRef} />);
    const min = bodyHeight(getByTestId);
    // Not an editable textarea, so applyEditToTextarea declines and commit() writes the value.
    (fieldRef as { current: unknown }).current = { focus: jest.fn(), scrollHeight: min + GROWTH };
    select(getByTestId('journal-body-input'), 2, 6);

    fireEvent.press(getByRole('button', { name: 'Bold' }));

    expect(getByTestId('journal-body-input').props.value).toBe('a **word**');
    expect(bodyHeight(getByTestId)).toBe(Math.ceil(min + GROWTH));
  });

  it('leaves growth to onContentSizeChange on native, reading no scrollHeight', () => {
    Platform.OS = 'ios';
    const scrollHeight = jest.fn(() => GROWTH);
    const ref: React.RefObject<TextInput | null> = { current: null };
    const { getByTestId, rerender } = render(<Direct body="short" inputRef={ref} />);
    const min = bodyHeight(getByTestId);
    const node = {};
    Object.defineProperty(node, 'scrollHeight', { get: scrollHeight });
    (ref as { current: unknown }).current = node;

    rerender(<Direct body={FOLDED_BODY} inputRef={ref} />);
    expect(scrollHeight).not.toHaveBeenCalled();
    expect(bodyHeight(getByTestId)).toBe(min);

    fireEvent(getByTestId('journal-body-input'), 'contentSizeChange', {
      nativeEvent: { contentSize: { height: min + GROWTH } },
    });
    expect(bodyHeight(getByTestId)).toBe(Math.ceil(min + GROWTH));
  });
});
