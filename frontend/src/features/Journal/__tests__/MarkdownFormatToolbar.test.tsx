/* eslint-env jest */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, within } from '@testing-library/react-native';
import {
  Bold,
  Code,
  Heading,
  Heading1,
  Heading2,
  Heading3,
  Heading5,
  Highlighter,
  Italic,
  Link,
  List,
  ListChecks,
  ListOrdered,
  Strikethrough,
  TextQuote,
  Underline,
  type LucideIcon,
} from 'lucide-react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import type { MarkdownCommand, MarkdownCommandState } from '../markdownCommands';
import MarkdownFormatToolbar from '../MarkdownFormatToolbar';

import { decorativeHidden } from '@/components/a11yHidden';
import { colors, touchTarget } from '@/design/tokens';

/** The glyph each labelled style action draws. */
const GLYPHS: Partial<Record<MarkdownCommand, LucideIcon>> = {
  bold: Bold,
  italic: Italic,
  underline: Underline,
  heading: Heading,
  quote: TextQuote,
  strike: Strikethrough,
  highlight: Highlighter,
  code: Code,
  link: Link,
};

/** WCAG 1.4.11: a state indicator is a non-text UI component. */
const NON_TEXT_CONTRAST = 3;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

const PLAIN: MarkdownCommandState = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  highlight: false,
  code: false,
  link: false,
  bullet: false,
  ordered: false,
  task: false,
  quote: false,
  heading: false,
  headingLevel: null,
  list: null,
  listLevel: null,
};

/** Every action, in the order the strip lays them out. */
const ACTION_ORDER: MarkdownCommand[] = [
  'bold',
  'italic',
  'underline',
  'heading',
  'list',
  'quote',
  'strike',
  'highlight',
  'code',
  'link',
  'indent',
  'outdent',
];

/** The style toggles read straight from the editor state, pressed on web when on. */
const TOGGLES = [
  'bold',
  'italic',
  'underline',
  'heading',
  'quote',
  'strike',
  'highlight',
  'code',
  'link',
] as const;

/** Every control with a pressed state: the toggles and the List control. */
const PRESSABLE = [...TOGGLES, 'list'] as const;

describe('MarkdownFormatToolbar -- inline styles', () => {
  const LABELLED: [label: string, command: MarkdownCommand][] = [
    ['Bold', 'bold'],
    ['Italic', 'italic'],
    ['Underline', 'underline'],
    ['Heading', 'heading'],
    ['Quote', 'quote'],
    ['Strikethrough', 'strike'],
    ['Highlight', 'highlight'],
    ['Code', 'code'],
    ['Link', 'link'],
  ];
  it.each(LABELLED)('offers %s as a labelled button that runs the %s command', (label, command) => {
    const onCommand = jest.fn();
    const { getByRole } = render(<MarkdownFormatToolbar state={PLAIN} onCommand={onCommand} />);
    const button = getByRole('button', { name: label });
    // The glyph is decoration under the named button, hidden by the helper (#2829).
    const Glyph = GLYPHS[command];
    if (Glyph === undefined) throw new Error(`no glyph for ${command}`);
    const glyphs = within(button).UNSAFE_queryAllByType(Glyph);
    expect(glyphs).toHaveLength(1);
    expect(glyphs[0]?.props).toMatchObject(decorativeHidden());
    fireEvent.press(button);
    expect(onCommand).toHaveBeenCalledWith(command);
  });

  it.each(TOGGLES)('marks %s selected exactly when the caret is in that style', (style) => {
    const { getByTestId, rerender } = render(
      <MarkdownFormatToolbar state={PLAIN} onCommand={jest.fn()} />,
    );
    expect(getByTestId(`journal-format-${style}`).props.accessibilityState).toMatchObject({
      selected: false,
    });
    rerender(<MarkdownFormatToolbar state={{ ...PLAIN, [style]: true }} onCommand={jest.fn()} />);
    expect(getByTestId(`journal-format-${style}`).props.accessibilityState).toMatchObject({
      selected: true,
    });
  });

  it('gives every action at least the minimum touch target', () => {
    const { getByTestId } = render(<MarkdownFormatToolbar state={PLAIN} onCommand={jest.fn()} />);
    for (const style of PRESSABLE) {
      const flat = StyleSheet.flatten(getByTestId(`journal-format-${style}`).props.style);
      expect(flat.minWidth).toBeGreaterThanOrEqual(touchTarget.minimum);
      expect(flat.minHeight).toBeGreaterThanOrEqual(touchTarget.minimum);
    }
  });

  it('is styled from Candle & Ink tokens, with no raw colour literals', () => {
    const source = readFileSync(join(__dirname, '..', 'MarkdownFormatToolbar.tsx'), 'utf8');
    expect(source).not.toMatch(/#[\da-f]{3,8}\b/iu);
    expect(source).not.toMatch(/rgba?\(/iu);
  });
});

describe('MarkdownFormatToolbar -- the one List control (#3826)', () => {
  const Platform = require('react-native').Platform as { OS: string };
  let originalOS: string;
  beforeEach(() => {
    originalOS = Platform.OS;
    Platform.OS = 'web';
  });
  afterEach(() => {
    Platform.OS = originalOS;
  });

  const KINDS: [
    kind: MarkdownCommandState['list'],
    Glyph: LucideIcon,
    label: string,
    pressed: boolean,
  ][] = [
    [null, List, 'List: none. Press for bulleted.', false],
    ['bullet', List, 'List: bulleted. Press for numbered.', true],
    ['ordered', ListOrdered, 'List: numbered. Press for checkbox.', true],
    ['task', ListChecks, 'List: checkbox. Press for plain text.', true],
  ];

  it.each(KINDS)(
    'on a line of kind %s draws that kind’s glyph and names it and the next press',
    (kind, Glyph, label, pressed) => {
      const onCommand = jest.fn();
      const { getByTestId } = render(
        <MarkdownFormatToolbar state={{ ...PLAIN, list: kind }} onCommand={onCommand} />,
      );
      const button = getByTestId('journal-format-list');
      expect(button.props.accessibilityLabel).toBe(label);
      expect(button.props['aria-pressed']).toBe(pressed);
      expect(button.props.accessibilityState).toMatchObject({ selected: pressed });
      const glyphs = within(button).UNSAFE_queryAllByType(Glyph);
      expect(glyphs).toHaveLength(1);
      expect(glyphs[0]?.props).toMatchObject(decorativeHidden());
      for (const Other of [List, ListOrdered, ListChecks].filter((icon) => icon !== Glyph)) {
        expect(within(button).UNSAFE_queryAllByType(Other)).toHaveLength(0);
      }
      // Whatever the line is, the control always sends the one cycling command.
      fireEvent.press(button);
      expect(onCommand).toHaveBeenCalledTimes(1);
      expect(onCommand).toHaveBeenCalledWith('list');
    },
  );

  it('replaces the three list buttons: none of them is drawn', () => {
    const { queryByTestId } = render(<MarkdownFormatToolbar state={PLAIN} onCommand={jest.fn()} />);
    for (const gone of ['bullet', 'ordered', 'task']) {
      expect(queryByTestId(`journal-format-${gone}`)).toBeNull();
    }
  });

  it('shows the same pressed bar as any toggle, and keeps the minimum touch target', () => {
    const { getByTestId } = render(
      <MarkdownFormatToolbar
        state={{ ...PLAIN, list: 'task', listLevel: 0 }}
        onCommand={jest.fn()}
      />,
    );
    const flat = StyleSheet.flatten(getByTestId('journal-format-list').props.style);
    expect(flat.borderBottomColor).toBe(colors.paper.ink);
    expect(flat.minWidth).toBeGreaterThanOrEqual(touchTarget.minimum);
    expect(flat.minHeight).toBeGreaterThanOrEqual(touchTarget.minimum);
    // Indent and Outdent stay on offer on a list line.
    expect(getByTestId('journal-format-indent').props.accessibilityState.disabled).toBe(false);
  });
});

describe('MarkdownFormatToolbar -- the Heading control (#3255)', () => {
  const LEVELS: [level: number, Glyph: LucideIcon, label: string][] = [
    [1, Heading1, 'Heading: level 1. Press for level 2.'],
    [2, Heading2, 'Heading: level 2. Press for level 3.'],
    [3, Heading3, 'Heading: level 3. Press for plain text.'],
    [5, Heading5, 'Heading: level 5. Press for plain text.'],
  ];
  it.each(LEVELS)(
    'on a level %i line shows its glyph and names the next press',
    (level, Glyph, label) => {
      const onCommand = jest.fn();
      const { getByTestId } = render(
        <MarkdownFormatToolbar
          state={{ ...PLAIN, heading: true, headingLevel: level }}
          onCommand={onCommand}
        />,
      );
      const button = getByTestId('journal-format-heading');
      expect(button.props.accessibilityLabel).toBe(label);
      expect(within(button).UNSAFE_queryAllByType(Glyph)).toHaveLength(1);
      fireEvent.press(button);
      expect(onCommand).toHaveBeenCalledWith('heading');
    },
  );
});

describe('MarkdownFormatToolbar -- list nesting', () => {
  it('always shows Indent and Outdent, disabled while the caret is off a list line', () => {
    const onCommand = jest.fn();
    const { getByRole, rerender } = render(
      <MarkdownFormatToolbar state={PLAIN} onCommand={onCommand} />,
    );
    for (const name of ['Indent list item', 'Outdent list item']) {
      const button = getByRole('button', { name });
      expect(button.props.accessibilityState).toMatchObject({ disabled: true });
      fireEvent.press(button);
    }
    expect(onCommand).not.toHaveBeenCalled();

    rerender(<MarkdownFormatToolbar state={{ ...PLAIN, listLevel: 1 }} onCommand={onCommand} />);
    for (const name of ['Indent list item', 'Outdent list item']) {
      expect(getByRole('button', { name }).props.accessibilityState).toMatchObject({
        disabled: false,
      });
    }
  });

  it('disables Outdent at level 0 and enables it one level in', () => {
    const onCommand = jest.fn();
    const { getByTestId, rerender } = render(
      <MarkdownFormatToolbar state={{ ...PLAIN, listLevel: 0 }} onCommand={onCommand} />,
    );
    const outdent = () => getByTestId('journal-format-outdent');
    expect(outdent().props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(outdent());
    expect(onCommand).not.toHaveBeenCalled();
    expect(getByTestId('journal-format-indent').props.accessibilityState).toMatchObject({
      disabled: false,
    });

    rerender(<MarkdownFormatToolbar state={{ ...PLAIN, listLevel: 1 }} onCommand={onCommand} />);
    expect(outdent().props.accessibilityState).toMatchObject({ disabled: false });
    fireEvent.press(outdent());
    expect(onCommand).toHaveBeenCalledWith('outdent');
  });

  it('runs indent and keeps list actions at the minimum touch target', () => {
    const onCommand = jest.fn();
    const { getByRole, getByTestId } = render(
      <MarkdownFormatToolbar state={{ ...PLAIN, listLevel: 3 }} onCommand={onCommand} />,
    );
    fireEvent.press(getByRole('button', { name: 'Indent list item' }));
    expect(onCommand).toHaveBeenCalledWith('indent');
    for (const id of ['journal-format-indent', 'journal-format-outdent']) {
      const flat = StyleSheet.flatten(getByTestId(id).props.style);
      expect(flat.minWidth).toBeGreaterThanOrEqual(touchTarget.minimum);
      expect(flat.minHeight).toBeGreaterThanOrEqual(touchTarget.minimum);
    }
  });
});

describe('MarkdownFormatToolbar -- one scrolling line', () => {
  it('lays every action on a single line that scrolls sideways instead of wrapping', () => {
    const { getByTestId } = render(<MarkdownFormatToolbar state={PLAIN} onCommand={jest.fn()} />);
    const strip = getByTestId('journal-format-toolbar-scroll');
    expect(strip.props.horizontal).toBe(true);
    const row = StyleSheet.flatten(strip.props.contentContainerStyle);
    expect(row.flexDirection).toBe('row');
    expect(row.flexWrap ?? 'nowrap').toBe('nowrap');
  });

  it('puts every action in the toolbar on every line, inline styles first, list nesting last', () => {
    const { getByTestId } = render(<MarkdownFormatToolbar state={PLAIN} onCommand={jest.fn()} />);
    const toolbar = getByTestId('journal-format-toolbar');
    const ids = within(toolbar)
      .getAllByRole('button')
      .map((button) => String(button.props.testID));
    expect(ids).toEqual(ACTION_ORDER.map((command) => `journal-format-${command}`));
  });
});

describe('MarkdownFormatToolbar -- pressed state for assistive technology and sight', () => {
  const Platform = require('react-native').Platform as { OS: string };
  let originalOS: string;
  beforeEach(() => {
    originalOS = Platform.OS;
  });
  afterEach(() => {
    Platform.OS = originalOS;
  });

  it('exposes each style toggle as aria-pressed on web, which reads no accessibilityState', () => {
    Platform.OS = 'web';
    const { getByTestId } = render(
      <MarkdownFormatToolbar state={{ ...PLAIN, bold: true }} onCommand={jest.fn()} />,
    );
    expect(getByTestId('journal-format-bold').props['aria-pressed']).toBe(true);
    expect(getByTestId('journal-format-italic').props['aria-pressed']).toBe(false);
    expect(getByTestId('journal-format-underline').props['aria-pressed']).toBe(false);
  });

  it('exposes the line styles as aria-pressed toggles on web too', () => {
    Platform.OS = 'web';
    const { getByTestId } = render(
      <MarkdownFormatToolbar state={{ ...PLAIN, quote: true }} onCommand={jest.fn()} />,
    );
    expect(getByTestId('journal-format-quote').props['aria-pressed']).toBe(true);
    for (const style of ['heading', 'list']) {
      expect(getByTestId(`journal-format-${style}`).props['aria-pressed']).toBe(false);
    }
  });

  it('leaves list actions without a pressed state: they are commands, not toggles', () => {
    Platform.OS = 'web';
    const { getByTestId } = render(
      <MarkdownFormatToolbar state={{ ...PLAIN, listLevel: 1 }} onCommand={jest.fn()} />,
    );
    expect(getByTestId('journal-format-indent').props['aria-pressed']).toBeUndefined();
  });

  it('keeps native on accessibilityState alone', () => {
    Platform.OS = 'ios';
    const { getByTestId } = render(
      <MarkdownFormatToolbar state={{ ...PLAIN, bold: true }} onCommand={jest.fn()} />,
    );
    expect(getByTestId('journal-format-bold').props['aria-pressed']).toBeUndefined();
  });

  it('marks the pressed state with an ink bar at 3:1 or better against the page', () => {
    const { getByTestId } = render(
      <MarkdownFormatToolbar state={{ ...PLAIN, bold: true }} onCommand={jest.fn()} />,
    );
    const on = StyleSheet.flatten(getByTestId('journal-format-bold').props.style);
    const off = StyleSheet.flatten(getByTestId('journal-format-italic').props.style);
    expect(on.borderBottomWidth).toBeGreaterThan(0);
    expect(off.borderBottomWidth).toBe(on.borderBottomWidth);
    expect(off.borderBottomColor).toBe('transparent');
    expect(contrast(String(on.borderBottomColor), colors.paper.background)).toBeGreaterThanOrEqual(
      NON_TEXT_CONTRAST,
    );
  });
});
