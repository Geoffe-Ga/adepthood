/**
 * How a chapter shows a table: a table where there is room for its columns, a
 * card for each row where there is not, and no meaning told by color alone.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { render, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet, type ScaledSize, type TextStyle, type ViewStyle } from 'react-native';

import type { ContentBody } from '../../../api';
import { colors, editorialType, ink, surface } from '../../../design/tokens';
import ChapterReader from '../ChapterReader';
import { MIN_COLUMN_WIDTH, tableLayout } from '../ChapterTable';

const mockContentBody = jest.fn<(_id: number) => Promise<ContentBody>>();
jest.mock('../../../api', () => ({
  course: { contentBody: (id: number) => mockContentBody(id) },
}));

const PHONE = 390;
const LAPTOP = 1280;
const { blissyTable } = colors;

const setWindow = (width: number, fontScale = 1): void => {
  const rn = require('react-native') as { useWindowDimensions: () => ScaledSize };
  jest
    .spyOn(rn, 'useWindowDimensions')
    .mockReturnValue({ width, height: 800, scale: 2, fontScale });
};

type Screen = ReturnType<typeof render>;

const openChapter = async (markdown: string): Promise<Screen> => {
  mockContentBody.mockResolvedValueOnce({
    title: 'Blissy Meditation at a Glance',
    content_type: 'chapter',
    body_markdown: markdown,
  });
  const screen = render(
    <ChapterReader source={{ kind: 'content', id: 1 }} fallbackTitle="x" onBack={jest.fn()} />,
  );
  await screen.findByTestId('reader-markdown');
  return screen;
};

const STEADY = [
  '| Cycle | Rising | Peaking | Withdrawal | Diminishing | Bottoming Out | Restoration |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  '| **Steady State** | Redirecting | Absorption | Distraction | Forgetting | Wandering | Waking |',
  '| **Breath Cycle**, zoomed in | Inhale ends | Full | Exhale begins | Exhale ends | Empty | |',
].join('\n');

const WAKE_UP = [
  '| When you "wake up" to... | Rising: Energy Rising | Peaking | Withdrawal | Diminishing | Bottoming Out |',
  '| --- | --- | --- | --- | --- | --- |',
  '| **Minor distractions** | **Let it come.** Perceive it. | b | c | d | e |',
  '| **An itch** | Three breaths | g | h | i | j |',
  '| **Shame** | Remember | l | m | n | o |',
].join('\n');

const PANEL = [
  '| Restoration to the Steady State, the same for all four |',
  '| --- |',
  '| Try sighing. |',
  '| This is the meat of the practice. |',
].join('\n');

const PLAIN = '| Stage | Chakra |\n| --- | --- |\n| Beige | Root |';

interface HostNode {
  type: unknown;
  props: Record<string, unknown>;
}
interface Tree {
  findAll: (_matches: (_node: HostNode) => boolean) => HostNode[];
}
/** The host views under ``tree`` that carry ``role``. */
const withRole = (tree: unknown, role: string): HostNode[] =>
  (tree as Tree).findAll((node) => typeof node.type === 'string' && node.props.role === role);

interface Node {
  props: { style?: unknown };
}
const groundOf = (node: Node): unknown =>
  StyleSheet.flatten(node.props.style as ViewStyle).backgroundColor;
const textStyle = (node: Node): TextStyle => StyleSheet.flatten(node.props.style as TextStyle);

/** Every word drawn, in the order a screen reader meets it. */
const wordsInOrder = (screen: Screen, testID: string): string =>
  within(screen.getByTestId(testID))
    .getAllByText(/\S/u)
    .map((node) => [node.props.children].flat().filter((c) => typeof c === 'string'))
    .flat()
    .join('|');

beforeEach(() => {
  setWindow(LAPTOP);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('the layout a table takes', () => {
  it.each([
    ['seven columns on a laptop', 7, LAPTOP, 1, 'grid'],
    ['seven columns on a phone', 7, PHONE, 1, 'cards'],
    ['three columns on a phone', 3, PHONE, 1, 'grid'],
    ['three columns on a phone with doubled text', 3, PHONE, 2, 'cards'],
    ['one column anywhere', 1, LAPTOP, 1, 'panel'],
  ])('%s', (_case, columns, width, fontScale, layout) => {
    expect(tableLayout(columns, width, fontScale)).toBe(layout);
  });

  it('turns to cards one point short of the room its columns need', () => {
    const inset = 56;
    const enough = 5 * MIN_COLUMN_WIDTH + inset;
    expect(tableLayout(5, enough, 1)).toBe('grid');
    expect(tableLayout(5, enough - 1, 1)).toBe('cards');
  });

  it('never counts room beyond the reading column', () => {
    const past = 100;
    expect(tableLayout(past, past * past * past, 1)).toBe('cards');
  });
});

describe('a table with room for its columns', () => {
  it('is a table to a screen reader, with its headings named as such', async () => {
    const screen = await openChapter(STEADY);
    const table = screen.getByTestId('chapter-table-grid');
    expect(table.props.role).toBe('table');
    const roles = (role: string): number => withRole(table, role).length;
    expect(roles('rowgroup')).toBe(2);
    expect(roles('row')).toBe(3);
    expect(roles('columnheader')).toBe(7);
    expect(roles('rowheader')).toBe(2);
    expect(roles('cell')).toBe(12);
  });

  it('reads row by row', async () => {
    const screen = await openChapter(PLAIN);
    expect(wordsInOrder(screen, 'chapter-table-grid')).toBe('Stage|Chakra|Beige|Root');
  });

  it('calls a plain first cell a cell, not a heading', async () => {
    const screen = await openChapter(PLAIN);
    const table = screen.getByTestId('chapter-table-grid');
    expect(withRole(table, 'rowheader')).toHaveLength(0);
  });

  it('sets its words in the caption size and leaves the prose alone', async () => {
    const screen = await openChapter(`Some prose.\n\n${PLAIN}`);
    expect(textStyle(screen.getByText('Root')).fontSize).toBe(editorialType.caption.fontSize);
    expect(textStyle(screen.getByText('Some prose.')).fontSize).toBe(editorialType.body.fontSize);
  });
});

describe('a table without room for its columns', () => {
  beforeEach(() => {
    setWindow(PHONE);
  });

  it('gives each row a card, titled and in the order of its columns', async () => {
    const screen = await openChapter(WAKE_UP);
    expect(screen.getAllByTestId('chapter-table-card')).toHaveLength(3);
    expect(wordsInOrder(screen, 'chapter-table-cards')).toContain(
      'When you “wake up” to…|Minor distractions|Rising: Energy Rising|Let it come.| Perceive it.|Peaking|b|Withdrawal|c|Diminishing|d|Bottoming Out|e|When you',
    );
  });

  it('marks each card title as a heading and its cells as a list', async () => {
    const screen = await openChapter(WAKE_UP);
    for (const title of screen.getAllByTestId('chapter-table-card-title')) {
      expect(title.props.accessibilityRole).toBe('header');
      expect(title.props.accessible).toBe(true);
    }
    const [card] = screen.getAllByTestId('chapter-table-card');
    const items = withRole(card, 'listitem');
    expect(items).toHaveLength(5);
  });

  it('sets a card title above its text in size', async () => {
    const screen = await openChapter(WAKE_UP);
    expect(textStyle(screen.getByText('Shame')).fontSize).toBe(editorialType.body.fontSize);
    expect(textStyle(screen.getByText('Remember')).fontSize).toBe(editorialType.note.fontSize);
  });

  it('leaves out a cell the course left empty', async () => {
    const screen = await openChapter(STEADY);
    const [steady, breath] = screen.getAllByTestId('chapter-table-card');
    expect(within(steady!).getByText('Restoration')).toBeTruthy();
    expect(within(breath!).queryByText('Restoration')).toBeNull();
  });
});

describe('a table of one column', () => {
  it.each([PHONE, LAPTOP])('is a titled panel at %i points', async (width) => {
    setWindow(width);
    const screen = await openChapter(PANEL);
    const panel = within(screen.getByTestId('chapter-table-panel'));
    expect(panel.getByRole('header')).toBeTruthy();
    expect(wordsInOrder(screen, 'chapter-table-panel')).toBe(
      'Restoration to the Steady State, the same for all four|Try sighing.|This is the meat of the practice.',
    );
  });
});

describe('the colors of the Blissy Meditation table', () => {
  const rowGrounds = (screen: Screen): unknown[] =>
    screen.getAllByTestId('chapter-table-card').map(groundOf);

  it('tints each strand of the wave, and takes turns down the interventions', async () => {
    setWindow(PHONE);
    expect(rowGrounds(await openChapter(STEADY))).toEqual([
      blissyTable.steadyState,
      blissyTable.breathCycle,
    ]);
    expect(rowGrounds(await openChapter(WAKE_UP))).toEqual([
      blissyTable.intervention,
      blissyTable.interventionAlternate,
      blissyTable.intervention,
    ]);
  });

  it('gives a tinted table the sheet’s heading band, in white', async () => {
    const screen = await openChapter(STEADY);
    expect(textStyle(screen.getByText('Rising')).color).toBe(blissyTable.onHeader);
  });

  it('leaves any other table on paper', async () => {
    const screen = await openChapter(PLAIN);
    expect(textStyle(screen.getByText('Stage')).color).toBe(ink.primary);
    const rows = withRole(screen.getByTestId('chapter-table-grid'), 'row');
    expect(rows.map(groundOf)).toEqual([surface.sunken, surface.canvas]);
  });
});
