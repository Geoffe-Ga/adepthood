/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import { RefreshCw } from 'lucide-react-native';
import React from 'react';
import { StyleSheet } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';

import { RESONANCE_BUTTON_CLEARANCE, WRITING_TIMER_CLEARANCE } from '../JournalEntry.styles';

import { ENTRY_WIDTHS, spyWidth } from './entryLayoutTestKit';
import { KEYED } from './idempotencyTestKit';

import type { JournalMessage } from '@/api';
import { decorativeHidden } from '@/components/a11yHidden';
import {
  colors,
  editorialType,
  spacing,
  touchTarget,
  writingField,
  writingFieldFocus,
} from '@/design/tokens';
import '@/testing/loadReactNative';

const mockGet = jest.fn() as jest.MockedFunction<(_id: number) => Promise<JournalMessage>>;
const mockCreate = jest.fn() as jest.MockedFunction<(_e: unknown) => Promise<JournalMessage>>;
const mockUpdate = jest.fn() as jest.MockedFunction<
  (_id: number, _p: unknown) => Promise<JournalMessage>
>;

const mockList = jest.fn() as jest.MockedFunction<(_id: number) => Promise<{ items: unknown[] }>>;
const mockRespond = jest.fn() as jest.MockedFunction<
  (_w: number, _b: string, _t?: string) => Promise<unknown>
>;
const mockGenerate = jest.fn() as jest.MockedFunction<(_id: number) => Promise<unknown>>;

// ``useAuth`` throws outside a provider; the screen reads only the zone.
// These specs are about what a pass produces, not about the note in front of it:
// render as a reader who has already read the cost note and set it aside.
jest.mock('@/storage/resonanceExplainerStorage', () => require('./resonanceExplainerTestKit'));

jest.mock('@/context/AuthContext', () => require('./authContextTestKit'));

jest.mock('@/api', () => ({
  ...require('./journalUiFlagsTestKit'),
  ...require('./readingRouteTestKit'),
  journal: {
    get: (...a: unknown[]) => (mockGet as unknown as (...x: unknown[]) => unknown)(...a),
    create: (...a: unknown[]) => (mockCreate as unknown as (...x: unknown[]) => unknown)(...a),
    update: (...a: unknown[]) => (mockUpdate as unknown as (...x: unknown[]) => unknown)(...a),
  },
  prompts: {
    respond: (...a: unknown[]) => (mockRespond as unknown as (...x: unknown[]) => unknown)(...a),
  },
  resonance: {
    list: (...a: unknown[]) => (mockList as unknown as (...x: unknown[]) => unknown)(...a),
    generate: (...a: unknown[]) => (mockGenerate as unknown as (...x: unknown[]) => unknown)(...a),
  },
  completionSuggestions: {
    list: jest.fn(() => Promise.resolve({ items: [] })),
    accept: jest.fn(),
    dismiss: jest.fn(),
  },
  promotions: {
    create: jest.fn(),
    remove: jest.fn(),
    setIncluded: jest.fn(),
    list: jest.fn(() => Promise.resolve([])),
  },
}));

jest.mock('@/navigation/hooks', () => ({
  ...(jest.requireActual('@/navigation/hooks') as Record<string, unknown>),
  useAppNavigation: () => ({ navigate: jest.fn(), setOptions: jest.fn() }),
}));

jest.mock('@/context/ApiKeyContext', () => require('./apiKeyContextTestKit'));

const JournalEntryScreen = require('../JournalEntryScreen').default;

function entry(overrides: Partial<JournalMessage> = {}): JournalMessage {
  return {
    id: 7,
    message: 'An existing page about rivers.',
    sender: 'user',
    timestamp: '2026-06-01T00:00:00Z',
    tag: 'reflection' as JournalMessage['tag'],
    practice_session_id: null,
    user_practice_id: null,
    title: 'Rivers',
    status: 'draft',
    updated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

interface ReturnToCourse {
  screen: 'Course';
  // Optional, as on the route: only the passage-note hand-off carries an offset.
  params: { stageNumber?: number; contentId: number; scrollOffset?: number };
}

function renderScreen(
  params?: {
    entryId?: number;
    weekNumber?: number;
    promptOrdinal?: number;
    promptQuestion?: string;
    prefillTitle?: string;
    practiceSessionId?: number;
    userPracticeId?: number;
    prefillQuote?: { text: string; sourceTitle: string };
    returnTo?: ReturnToCourse;
  },
  extraProps: Record<string, unknown> = {},
) {
  const route = { key: 'k', name: 'JournalEntry' as const, params };
  const navigation = { navigate: jest.fn(), goBack: jest.fn(), push: jest.fn() };
  const Screen = JournalEntryScreen as unknown as React.ComponentType<Record<string, unknown>>;
  return {
    ...render(<Screen navigation={navigation} route={route} {...extraProps} />),
    navigation,
  };
}

beforeEach(() => {
  mockGet.mockReset();
  mockCreate.mockReset();
  mockUpdate.mockReset();
  mockCreate.mockResolvedValue(entry({ id: 42 }));
  mockUpdate.mockResolvedValue(entry({ id: 42 }));
  mockList.mockReset();
  mockList.mockResolvedValue({ items: [] });
  mockRespond.mockReset();
  mockRespond.mockResolvedValue({});
  mockGenerate.mockReset();
  mockGenerate.mockResolvedValue({ marginalia: [], suggestions: [] });
});

type StyledNode = {
  type: unknown;
  props: { style?: StyleProp<ViewStyle> };
  parent: StyledNode | null;
};

/** Flatten the nearest host ancestor's style — where a wrapper's layout lives. */
function hostWrapperStyle(element: { parent: unknown }): ViewStyle {
  let node = element.parent as StyledNode | null;
  while (node && typeof node.type !== 'string') node = node.parent;
  return StyleSheet.flatten(node?.props.style) ?? {};
}

/** The width at which the margin first sits beside the page. */
const NARROW_BREAKPOINT_WIDTH = 600;

/** A wide desktop window. */
const WIDE_WIDTH = 1200;

/** Every control the reading row has ever hosted, by testID. */
const READ_ROW_CONTROLS = ['get-resonance-button', 'promote-quote-button', 'journal-edit-button'];

/** The edit-mode page's vertical stack, top to bottom, by host testID. */
const WRITING_PAGE_STACK = [
  'journal-format-toolbar',
  'journal-body-input',
  'journal-save-hint',
  'journal-word-count',
  'journal-writing-controls',
];

type TreeNode = { type: unknown; props: { testID?: unknown }; children: (TreeNode | string)[] };

/** The first host occurrence of each wanted testID, in render (document) order. */
function hostTestIDOrder(root: unknown, wanted: readonly string[]): string[] {
  const seen: string[] = [];
  const walk = (node: TreeNode | string): void => {
    if (typeof node === 'string') return;
    const id = node.props.testID;
    const isWantedHost = typeof node.type === 'string' && typeof id === 'string';
    if (isWantedHost && wanted.includes(id) && !seen.includes(id)) seen.push(id);
    node.children.forEach(walk);
  };
  walk(root as TreeNode);
  return seen;
}

describe('JournalEntryScreen', () => {
  /** A finished entry loaded into read mode, shared by the read-mode specs. */
  async function renderFinished(message = 'I walked.', extraProps: Record<string, unknown> = {}) {
    mockGet.mockResolvedValue(entry({ id: 7, message, status: 'finished' }));
    mockList.mockResolvedValue({ items: [] });
    const view = renderScreen({ entryId: 7 }, extraProps);
    await waitFor(() => expect(view.queryByTestId('journal-edit-button')).not.toBeNull());
    return view;
  }

  it('records a weekly-prompt page via respond, not a duplicate create', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId, queryByTestId } = renderScreen(
        {
          weekNumber: 3,
          promptQuestion: 'What did you notice?',
          prefillTitle: 'Week 3 Reflection',
        },
        { autosaveDelayMs: 100 },
      );
      expect(getByTestId('journal-title-input').props.value).toBe('Week 3 Reflection');
      fireEvent.changeText(getByTestId('journal-body-input'), 'I noticed the willow.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockRespond).toHaveBeenCalledWith(3, 'I noticed the willow.', {
        title: 'Week 3 Reflection',
        ...KEYED,
      });
      expect(mockCreate).not.toHaveBeenCalled(); // no double-create
      // Resonance can't run on a prompt-compose entry (no local id), so the
      // button must stay hidden even once idle with content.
      expect(queryByTestId('get-resonance-button')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('answers the prompt that was tapped, carrying its ordinal to respond', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(
        {
          weekNumber: 14,
          promptOrdinal: 3,
          promptQuestion: 'Which curiosity serves which problem?',
          prefillTitle: 'Combine Multiple Curiosities',
        },
        { autosaveDelayMs: 100 },
      );
      fireEvent.changeText(getByTestId('journal-body-input'), 'Wayfinding and loneliness.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockRespond).toHaveBeenCalledWith(14, 'Wayfinding and loneliness.', {
        title: 'Combine Multiple Curiosities',
        promptOrdinal: 3,
        ...KEYED,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('says the week is already answered rather than promising a retry that cannot succeed', async () => {
    // One response per (user, week) server-side: a 409 here never clears by
    // retrying, so the hint must name the condition and the way out instead of
    // telling the writer to keep going.
    jest.useFakeTimers();
    try {
      mockRespond.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409 }));
      const { getByTestId } = renderScreen(
        { weekNumber: 14, promptOrdinal: 3, promptQuestion: 'Which curiosity?' },
        { autosaveDelayMs: 100 },
      );
      fireEvent.changeText(getByTestId('journal-body-input'), 'Wayfinding and loneliness.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      const hint = getByTestId('journal-save-hint').props.children as string;
      expect(hint).toMatch(/already answered/i);
      expect(hint).not.toMatch(/retry/i);
    } finally {
      jest.useRealTimers();
    }
  });

  it('opens a prompt page blank rather than under a title the client guessed', () => {
    // A week number alone names no prompt: the title is curriculum text the
    // server sends, so without one the page opens untitled.
    const { getByTestId } = renderScreen({ weekNumber: 3, promptQuestion: 'What did you notice?' });
    expect(getByTestId('journal-title-input').props.value).toBe('');
  });

  it('does not silently discard a typed title in weekly-prompt compose mode', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(
        {
          weekNumber: 3,
          promptQuestion: 'What did you notice?',
          prefillTitle: 'Week 3 Reflection',
        },
        { autosaveDelayMs: 100 },
      );
      expect(getByTestId('journal-title-input').props.editable).not.toBe(false);
      fireEvent.changeText(getByTestId('journal-title-input'), 'Reclaiming my anger');
      fireEvent.changeText(getByTestId('journal-body-input'), 'I noticed the willow.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockRespond).toHaveBeenCalledWith(3, 'I noticed the willow.', {
        title: 'Reclaiming my anger',
        ...KEYED,
      });
      expect(mockCreate).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the title editable for a plain journal entry', () => {
    const { getByTestId } = renderScreen();
    expect(getByTestId('journal-title-input').props.editable).not.toBe(false);
  });

  it('keeps the title editable for a practice-session entry', () => {
    const { getByTestId } = renderScreen({
      practiceSessionId: 55,
      prefillTitle: 'After Forest grounding',
    });
    expect(getByTestId('journal-title-input').props.editable).not.toBe(false);
  });

  it('pre-links a practice session on the created entry', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(
        { practiceSessionId: 55, prefillTitle: 'After Forest grounding' },
        { autosaveDelayMs: 100 },
      );
      fireEvent.changeText(getByTestId('journal-body-input'), 'That was calming.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'That was calming.', practice_session_id: 55 }),
        KEYED,
      );
      expect(mockRespond).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('pre-links a user practice on the created entry', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(
        { userPracticeId: 91, prefillTitle: 'After a habit check-in' },
        { autosaveDelayMs: 100 },
      );
      fireEvent.changeText(getByTestId('journal-body-input'), 'That felt grounding.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'That felt grounding.', user_practice_id: 91 }),
        KEYED,
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('never double-submits a weekly-prompt response on a second autosave', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(
        {
          weekNumber: 3,
          promptQuestion: 'What did you notice?',
          prefillTitle: 'Week 3 Reflection',
        },
        { autosaveDelayMs: 100 },
      );
      fireEvent.changeText(getByTestId('journal-body-input'), 'I noticed the willow.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockRespond).toHaveBeenCalledTimes(1);

      fireEvent.changeText(getByTestId('journal-body-input'), 'I noticed the willow and the oak.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockRespond).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('renders the title + body inputs and no chat UI', () => {
    const { getByTestId, queryByText } = renderScreen();
    expect(getByTestId('journal-title-input')).toBeTruthy();
    expect(getByTestId('journal-body-input')).toBeTruthy();
    // No chat affordances on the writing surface.
    expect(queryByText('Send')).toBeNull();
  });

  it('lets a long title wrap instead of clipping it to one line', () => {
    const { getByTestId } = renderScreen();
    const title = getByTestId('journal-title-input');
    expect(title.props.multiline).toBe(true);
    expect(title.props.numberOfLines).toBe(1);
    expect(title.props.scrollEnabled).toBe(false);
    expect(StyleSheet.flatten(title.props.style).height).toBe(
      editorialType.title.lineHeight + spacing(2),
    );

    fireEvent(title, 'contentSizeChange', {
      nativeEvent: { contentSize: { width: 600, height: 118 } },
    });

    expect(StyleSheet.flatten(getByTestId('journal-title-input').props.style).height).toBe(118);
  });

  it('collapses pasted title line breaks and exposes Return as a next-field action', () => {
    const { getByTestId } = renderScreen();
    const title = getByTestId('journal-title-input');

    fireEvent.changeText(title, 'First line\r\nSecond line\n\nThird line');
    expect(getByTestId('journal-title-input').props.value).toBe(
      'First line Second line Third line',
    );

    expect(title.props.returnKeyType).toBe('next');
    expect(title.props.blurOnSubmit).toBe(true);
    expect(title.props.onSubmitEditing).toEqual(expect.any(Function));
  });

  it('normalises line breaks from route-prefilled and loaded titles', async () => {
    const prefilled = renderScreen({ prefillTitle: 'Course\nReflection' });
    expect(prefilled.getByTestId('journal-title-input').props.value).toBe('Course Reflection');
    prefilled.unmount();

    mockGet.mockResolvedValueOnce(entry({ title: 'Older\r\nImported\nTitle' }));
    const loaded = renderScreen({ entryId: 7 });
    await waitFor(() =>
      expect(loaded.getByTestId('journal-title-input').props.value).toBe('Older Imported Title'),
    );
  });

  it('moves metadata, writing, and marginalia through one shared scroll surface', () => {
    const { getByTestId } = renderScreen();
    const scroll = getByTestId('journal-page-scroll');
    expect(within(scroll).getByTestId('journal-title-input')).toBeTruthy();
    expect(within(scroll).getByTestId('journal-margin-column')).toBeTruthy();
    expect(getByTestId('journal-body-input').props.scrollEnabled).toBe(false);
  });

  // #3250: formatting leads the body; the save footer and Finish still follow it.
  it('stacks the page as formatting toolbar, body, save footer, then the Finish rail', () => {
    const { getByTestId, UNSAFE_root } = renderScreen();
    fireEvent.changeText(getByTestId('journal-body-input'), 'A first line.');
    expect(hostTestIDOrder(UNSAFE_root, WRITING_PAGE_STACK)).toEqual(WRITING_PAGE_STACK);
  });

  // The growing body and its footer stay reachable above the iOS soft keyboard
  // (Android resizes by default).
  it('insets the page scroll for the soft keyboard so the body footer stays reachable', () => {
    const { getByTestId } = renderScreen();
    expect(getByTestId('journal-page-scroll').props.automaticallyAdjustKeyboardInsets).toBe(true);
  });

  it('starts tall and grows the page-level scroll surface with the writing', () => {
    const rn = require('react-native');
    const spy = jest
      .spyOn(rn, 'useWindowDimensions')
      .mockReturnValue({ width: 1280, height: 1000, scale: 1, fontScale: 1 });
    try {
      const { getByTestId } = renderScreen();
      const body = getByTestId('journal-body-input');
      expect(StyleSheet.flatten(body.props.style).minHeight).toBeGreaterThanOrEqual(600);

      fireEvent(body, 'contentSizeChange', {
        nativeEvent: { contentSize: { width: 600, height: 1400 } },
      });

      expect(StyleSheet.flatten(getByTestId('journal-body-input').props.style).height).toBe(1400);
    } finally {
      spy.mockRestore();
    }
  });

  it('grows the body input to fill available vertical space on a tall desktop viewport', () => {
    const rn = require('react-native');
    const spy = jest
      .spyOn(rn, 'useWindowDimensions')
      .mockReturnValue({ width: 1280, height: 900, scale: 1, fontScale: 1 });
    try {
      const { getByTestId } = renderScreen();
      const body = StyleSheet.flatten(getByTestId('journal-body-input').props.style);
      expect(body.flexGrow).toBeGreaterThan(0);
      expect(body.minHeight).toBeGreaterThanOrEqual(540);
    } finally {
      spy.mockRestore();
    }
  });

  it('reserves a margin column for the inline marginalia UI', () => {
    const { getByTestId } = renderScreen();
    expect(getByTestId('journal-margin-column')).toBeTruthy();
  });

  it('reserves bottom clearance in every writing timer state', async () => {
    const { getByTestId } = renderScreen();
    const idlePage = StyleSheet.flatten(getByTestId('journal-page').props.style);
    expect(idlePage.paddingBottom).toBe(WRITING_TIMER_CLEARANCE);

    fireEvent.press(getByTestId('writing-timer-start'));

    await waitFor(() => {
      const page = StyleSheet.flatten(getByTestId('journal-page').props.style);
      expect(page.paddingBottom).toBe(WRITING_TIMER_CLEARANCE);
    });
    // Sized to the topmost floating affordance, the writing timer, which is
    // stacked a full touch target above the resonance button's own band. One
    // inset covering both rather than a second added beside the first.
    expect(WRITING_TIMER_CLEARANCE).toBeGreaterThan(RESONANCE_BUTTON_CLEARANCE);
  });

  it.each([
    { width: 375, pageDirection: 'column' },
    { width: 600, pageDirection: 'row' },
    { width: 1200, pageDirection: 'row' },
  ])(
    'keeps Finish centred on the writing rail and the camera in the exit row at $width px',
    async ({ width, pageDirection }) => {
      const rn = require('react-native');
      const spy = jest
        .spyOn(rn, 'useWindowDimensions')
        .mockReturnValue({ width, height: 800, scale: 1, fontScale: 1 });
      try {
        mockGet.mockResolvedValueOnce(entry({ id: 7, status: 'draft' }));
        const view = renderScreen({ entryId: 7 });
        await waitFor(() => expect(view.getByTestId('journal-finish-button')).toBeTruthy());
        const row = view.getByTestId('journal-writing-controls');
        const rowStyle = StyleSheet.flatten(row.props.style);
        expect(StyleSheet.flatten(view.getByTestId('journal-page').props.style).flexDirection).toBe(
          pageDirection,
        );
        expect(rowStyle.flexDirection).toBe('row');
        expect(rowStyle.flexWrap).toBe('nowrap');
        expect(rowStyle.justifyContent).toBe('center');
        expect(within(row).getByTestId('journal-finish-button')).toBeTruthy();
        expect(within(row).queryByTestId('journal-photograph-page')).toBeNull();

        const exitRow = view.getByTestId('journal-entry-exit-row');
        const photograph = within(exitRow).getByTestId('journal-photograph-page');
        expect(within(photograph).getByTestId('journal-photograph-page-icon')).toBeTruthy();
        // Icon-only at every width: the phrase lives in the accessible name alone.
        expect(view.queryByText('Photograph a page')).toBeNull();
        view.unmount();
      } finally {
        spy.mockRestore();
      }
    },
  );

  // #3004: one home for resonance at every width -- the margin, which stacks
  // under the page on a phone -- never a copy floating over the writing.
  it.each([...ENTRY_WIDTHS, { width: NARROW_BREAKPOINT_WIDTH }, { width: WIDE_WIDTH }])(
    'hosts writing resonance in the margin, in flow, at $width px',
    async ({ width }) => {
      const restore = spyWidth(width);
      mockGet.mockResolvedValueOnce(entry({ id: 7, status: 'draft' }));
      let view: ReturnType<typeof renderScreen> | null = null;
      try {
        const rendered = renderScreen({ entryId: 7 });
        view = rendered;
        await waitFor(() =>
          expect(rendered.getByTestId('journal-body-input').props.value).toContain('rivers'),
        );
        // Loaded text and the effect that settles an existing entry as idle are
        // separate React commits. Wait for the user-visible state, not merely
        // the earlier body hydration commit.
        const controls = within(rendered.getByTestId('journal-margin-column')).getByTestId(
          'journal-margin-resonance-controls',
        );
        await waitFor(() =>
          expect(within(controls).getByTestId('get-resonance-button')).toBeTruthy(),
        );
        const button = rendered.getByTestId('get-resonance-button');
        expect(hostWrapperStyle(button).alignItems).toBe('center');
        expect(hostWrapperStyle(button).position).not.toBe('absolute');
        expect(
          rendered.getAllByTestId('get-resonance-button', { includeHiddenElements: true }),
        ).toHaveLength(1);
      } finally {
        // Never restore the hook-bearing real implementation while this render
        // is still mounted, even when an assertion fails.
        view?.unmount();
        restore();
      }
    },
  );

  it('keeps an intimate-entry reason and its disabled margin action together', async () => {
    const rn = require('react-native');
    const spy = jest
      .spyOn(rn, 'useWindowDimensions')
      .mockReturnValue({ width: 1200, height: 800, scale: 1, fontScale: 1 });
    mockGet.mockResolvedValueOnce(entry({ id: 7, status: 'draft', classification: 'intimate' }));
    try {
      const view = renderScreen({ entryId: 7 });
      await waitFor(() => expect(view.getByTestId('privacy-resonance-reason')).toBeTruthy());
      const margin = within(view.getByTestId('journal-margin-column'));
      const controls = margin.getByTestId('journal-margin-resonance-controls');
      expect(within(controls).getByTestId('privacy-resonance-reason')).toBeTruthy();
      expect(
        within(controls).getByTestId('get-resonance-button', { includeHiddenElements: true }),
      ).toBeTruthy();
      expect(StyleSheet.flatten(controls.props.style).marginTop).toBe('auto');
      view.unmount();
    } finally {
      spy.mockRestore();
    }
  });

  it('collapses an unavailable margin action without retaining its top padding', () => {
    const rn = require('react-native');
    const spy = jest
      .spyOn(rn, 'useWindowDimensions')
      .mockReturnValue({ width: 1200, height: 800, scale: 1, fontScale: 1 });
    try {
      const view = renderScreen();
      const controls = within(view.getByTestId('journal-margin-column')).getByTestId(
        'journal-margin-resonance-controls',
      );
      const style = StyleSheet.flatten(controls.props.style);
      expect(style.height).toBe(0);
      expect(style.paddingTop ?? 0).toBe(0);
      view.unmount();
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves no dead band below the entry in read mode, where nothing floats', async () => {
    const { getByTestId } = await renderFinished();
    const page = StyleSheet.flatten(getByTestId('journal-page').props.style);
    expect(page.paddingBottom).toBeUndefined();
  });

  /** The margin's resonance host, as the reader meets it. */
  function marginResonanceControls(view: ReturnType<typeof renderScreen>) {
    return within(view.getByTestId('journal-margin-column')).getByTestId(
      'journal-margin-resonance-controls',
    );
  }

  // #3004: the reading view keeps resonance where the writing view does, in the
  // margin under the marginalia, rather than in a row of its own.
  it.each(ENTRY_WIDTHS)(
    'hosts read-mode resonance under the marginalia at $width px',
    async ({ width }) => {
      const restore = spyWidth(width);
      let view: ReturnType<typeof renderScreen> | null = null;
      try {
        view = await renderFinished();
        expect(
          within(marginResonanceControls(view)).getByTestId('get-resonance-button'),
        ).toBeTruthy();
        expect(
          within(view.getByTestId('journal-read-actions')).queryByTestId('get-resonance-button'),
        ).toBeNull();
        expect(
          view.getAllByTestId('get-resonance-button', { includeHiddenElements: true }),
        ).toHaveLength(1);
        expect(hostWrapperStyle(view.getByTestId('get-resonance-button')).position).not.toBe(
          'absolute',
        );
      } finally {
        view?.unmount();
        restore();
      }
    },
  );

  // #3004: Promote is the reading column's one action, closing the page under
  // the save hint; Edit is a page-level door in the exit row.
  it.each(ENTRY_WIDTHS)('leaves Promote alone in the read row at $width px', async ({ width }) => {
    const restore = spyWidth(width);
    let view: ReturnType<typeof renderScreen> | null = null;
    try {
      view = await renderFinished();
      const row = view.getByTestId('journal-read-actions');
      expect(hostTestIDOrder(row, READ_ROW_CONTROLS)).toEqual(['promote-quote-button']);
      expect(
        hostTestIDOrder(view.UNSAFE_root, ['journal-save-hint', 'journal-read-actions']),
      ).toEqual(['journal-save-hint', 'journal-read-actions']);
      for (const elsewhere of ['journal-entry-exit-row', 'journal-margin-column']) {
        expect(
          within(view.getByTestId(elsewhere)).queryByTestId('promote-quote-button'),
        ).toBeNull();
      }
      const promote = within(row).getByTestId('promote-quote-button');
      expect(promote.props.accessibilityLabel).toBe('Promote a quote');
      expect(within(row).getByText('Promote a quote')).toBeTruthy();
      expect(StyleSheet.flatten(promote.props.style).minHeight).toBeGreaterThanOrEqual(
        touchTarget.minimum,
      );
    } finally {
      view?.unmount();
      restore();
    }
  });

  it('lets the read action and its label reflow inside a 200%-zoom phone column', async () => {
    // A 390px device at 200% browser zoom exposes a 195 CSS-pixel viewport.
    // The paper and page insets leave less than one desktop button width, so
    // every layer must yield before the label can wrap at its spaces (#3457).
    const restore = spyWidth(195);
    let view: ReturnType<typeof renderScreen> | null = null;
    try {
      view = await renderFinished();
      const row = view.getByTestId('journal-read-actions');
      const promote = within(row).getByTestId('promote-quote-button');
      const label = within(promote).getByText('Promote a quote');
      expect(StyleSheet.flatten(row.props.style)).toEqual(
        expect.objectContaining({ flexWrap: 'wrap', maxWidth: '100%' }),
      );
      expect(StyleSheet.flatten(promote.props.style)).toEqual(
        expect.objectContaining({ flexShrink: 1, maxWidth: '100%', minWidth: 0 }),
      );
      expect(StyleSheet.flatten(label.props.style).flexShrink).toBe(1);
    } finally {
      view?.unmount();
      restore();
    }
  });

  it('does not float the resonance affordance over the entry in read mode', async () => {
    const { getByTestId } = await renderFinished();
    expect(hostWrapperStyle(getByTestId('get-resonance-button')).position).not.toBe('absolute');
  });

  it('collapses the margin host when an empty entry hides resonance', async () => {
    const view = await renderFinished('');
    const style = StyleSheet.flatten(marginResonanceControls(view).props.style);
    expect(style.height).toBe(0);
    expect(style.paddingTop ?? 0).toBe(0);
    expect(view.queryByTestId('get-resonance-button')).toBeNull();
    const hidden = view.getByTestId('get-resonance-button', { includeHiddenElements: true });
    expect(hostWrapperStyle(hidden).height).toBe(0);
  });

  it('withholds read-mode resonance on a weekly-prompt page', async () => {
    mockGet.mockResolvedValue(entry({ id: 7, message: 'I walked.', status: 'finished' }));
    const view = renderScreen({
      entryId: 7,
      weekNumber: 3,
      promptQuestion: 'What did you notice?',
    });
    await waitFor(() => expect(view.queryByTestId('journal-edit-button')).not.toBeNull());
    expect(StyleSheet.flatten(marginResonanceControls(view).props.style).height).toBe(0);
    expect(view.queryByTestId('get-resonance-button')).toBeNull();
    view.unmount();
  });

  it('keeps the margin host open for a finished entry with words', async () => {
    const view = await renderFinished();
    const style = StyleSheet.flatten(marginResonanceControls(view).props.style);
    expect(style.height).not.toBe(0);
    expect(style.paddingTop).toBeGreaterThan(0);
  });

  it("keeps an intimate finished entry's reason beside its disabled margin action", async () => {
    mockGet.mockResolvedValue(
      entry({ id: 7, message: 'I walked.', status: 'finished', classification: 'intimate' }),
    );
    const view = renderScreen({ entryId: 7 });
    await waitFor(() => expect(view.getByTestId('privacy-resonance-reason')).toBeTruthy());
    const controls = within(marginResonanceControls(view));
    expect(controls.getByTestId('privacy-resonance-reason')).toBeTruthy();
    expect(controls.getByTestId('get-resonance-button').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    view.unmount();
  });

  it('runs a resonance pass exactly once from the margin read-mode action', async () => {
    const view = await renderFinished();
    fireEvent.press(within(marginResonanceControls(view)).getByTestId('get-resonance-button'));
    await waitFor(() => expect(mockGenerate).toHaveBeenCalledTimes(1));
    expect(mockGenerate).toHaveBeenCalledWith(7, undefined, null, 'vault_bound');
  });

  it('still enters edit mode from the Edit door in the exit row', async () => {
    const { getByTestId, findByTestId } = await renderFinished();
    fireEvent.press(
      within(getByTestId('journal-entry-exit-row')).getByTestId('journal-edit-button'),
    );
    fireEvent.press(getByTestId('edit-confirm-edit'));
    expect(await findByTestId('journal-body-input')).toBeTruthy();
  });

  it('floats the writing area as a lighter sheet above the deeper desk', () => {
    const { getByTestId } = renderScreen();
    const sheet = StyleSheet.flatten(getByTestId('journal-sheet').props.style);
    // The sheet is the lighter paper ground, lifted by the warm paper shadow.
    expect(sheet.backgroundColor).toBe(colors.paper.background);
    expect(sheet.shadowRadius).toBeGreaterThan(0);
    expect(sheet.elevation).toBeGreaterThan(0);
    // The screen root is the deeper desk ground the sheet floats above.
    const root = StyleSheet.flatten(getByTestId('journal-screen').props.style);
    expect(root.backgroundColor).toBe(colors.paper.desk);
  });

  it('rules a faint vertical page-margin between the columns on wide screens', () => {
    const { getByTestId } = renderScreen();
    const margin = StyleSheet.flatten(getByTestId('journal-margin-column').props.style);
    expect(margin.borderLeftWidth).toBeGreaterThan(0);
    expect(margin.borderLeftColor).toBe(colors.paper.hairline);
  });

  it('moves the margin rule to the top when the marginalia stacks on narrow screens', () => {
    const rn = require('react-native');
    const spy = jest
      .spyOn(rn, 'useWindowDimensions')
      .mockReturnValue({ width: 400, height: 800, scale: 2, fontScale: 1 });
    try {
      const { getByTestId } = renderScreen();
      const margin = StyleSheet.flatten(getByTestId('journal-margin-column').props.style);
      expect(margin.borderTopWidth).toBeGreaterThan(0);
      expect(margin.borderLeftWidth).toBe(0);
      expect(margin.borderTopColor).toBe(colors.paper.hairline);
    } finally {
      spy.mockRestore();
    }
  });

  it('autosaves once after the debounce when the body changes', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 1500 });
      fireEvent.changeText(getByTestId('journal-body-input'), 'A new thought.');
      expect(mockCreate).not.toHaveBeenCalled(); // still within the debounce window
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1500);
      });
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'A new thought.' }),
        KEYED,
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('creates a titled draft atomically instead of reporting failure after a second request', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });
      fireEvent.changeText(getByTestId('journal-title-input'), 'River notes');
      fireEvent.changeText(getByTestId('journal-body-input'), 'The water kept moving.');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'River notes', message: 'The water kept moving.' }),
        KEYED,
      );
      expect(mockUpdate).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('updates (not creates again) on the second save after the initial create', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });
      fireEvent.changeText(getByTestId('journal-body-input'), 'First save.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockCreate).toHaveBeenCalledTimes(1);

      fireEvent.changeText(getByTestId('journal-body-input'), 'Second save.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockCreate).toHaveBeenCalledTimes(1); // create not repeated
      expect(mockUpdate).toHaveBeenCalledWith(
        42,
        expect.objectContaining({ message: 'Second save.' }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('creates only once when a second save overlaps an in-flight create on a new entry', async () => {
    jest.useFakeTimers();
    try {
      // A create that stays pending so the second save overlaps it.
      mockCreate.mockReturnValue(new Promise<JournalMessage>(() => {}));
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });
      fireEvent.changeText(getByTestId('journal-body-input'), 'First.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(mockCreate).toHaveBeenCalledTimes(1);

      fireEvent.changeText(getByTestId('journal-body-input'), 'First and second.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      // The in-flight guard makes the overlapping save await the pending create
      // instead of POSTing a duplicate — still exactly one create.
      expect(mockCreate).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('routes the overlapping save to update once the in-flight create resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveCreate!: (_v: JournalMessage) => void;
      mockCreate.mockReturnValue(
        new Promise<JournalMessage>((res) => {
          resolveCreate = res;
        }),
      );
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });
      fireEvent.changeText(getByTestId('journal-body-input'), 'First.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      fireEvent.changeText(getByTestId('journal-body-input'), 'First and second.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      // Release the create: the queued save now sees the created id and PATCHes it
      // rather than starting a second create.
      await act(async () => {
        resolveCreate(entry({ id: 42 }));
        await jest.advanceTimersByTimeAsync(1);
      });
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockUpdate).toHaveBeenCalledWith(
        42,
        expect.objectContaining({ message: 'First and second.' }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('drains queued saves onto one retry when a create fails with saves piled behind it', async () => {
    jest.useFakeTimers();
    try {
      let rejectCreate!: (_e: Error) => void;
      // The first create stays pending, then fails; the retry (2nd call) resolves
      // via the beforeEach default. Saves that pile up behind the failing create
      // must serialize onto that single retry, never fan out into parallel creates.
      mockCreate.mockReturnValueOnce(
        new Promise<JournalMessage>((_res, rej) => {
          rejectCreate = rej;
        }),
      );
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });
      fireEvent.changeText(getByTestId('journal-body-input'), 'First.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      fireEvent.changeText(getByTestId('journal-body-input'), 'Second.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      fireEvent.changeText(getByTestId('journal-body-input'), 'Third.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        rejectCreate(new Error('network'));
        await jest.advanceTimersByTimeAsync(1);
      });
      // One failed create + exactly one retry — never three concurrent creates.
      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(mockUpdate).toHaveBeenCalledWith(42, expect.objectContaining({ message: 'Third.' }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows a distinct error hint when a save fails', async () => {
    mockCreate.mockRejectedValue(new Error('network'));
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });
      fireEvent.changeText(getByTestId('journal-body-input'), 'A thought.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(getByTestId('journal-save-hint').props.children).toMatch(/save/i);
      expect(getByTestId('journal-save-retry')).toBeTruthy();
      // The retry glyph is hidden by the helper; the button keeps its name (#2829).
      const retry = getByTestId('journal-save-retry');
      expect(within(retry).UNSAFE_getByType(RefreshCw).props).toMatchObject(decorativeHidden());
      expect(retry.props.accessibilityLabel).toBe('Retry saving this entry');
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not persist an empty draft', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 1500 });
      fireEvent.changeText(getByTestId('journal-body-input'), '   ');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1500);
      });
      expect(mockCreate).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  function noteRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 50,
      journal_entry_id: 7,
      kind: 'theme',
      anchor_start: 2,
      anchor_end: 8,
      anchor_text: 'walked',
      note: 'You keep moving.',
      essay: null,
      essay_generated_at: null,
      status: 'active',
      created_at: '',
      updated_at: '',
      ...overrides,
    };
  }

  it('renders read-mode highlights + margin notes for a finished entry', async () => {
    mockGet.mockResolvedValue(
      entry({ id: 7, message: 'I walked by the river.', status: 'finished' }),
    );
    mockList.mockResolvedValue({ items: [noteRow()] });
    const { findByTestId, queryByTestId } = renderScreen({ entryId: 7 });
    expect(await findByTestId('margin-note-50')).toBeTruthy();
    expect(queryByTestId('journal-body-read')).not.toBeNull();
    expect(queryByTestId('highlight-50')).not.toBeNull();
    // Read mode replaces the editable body.
    expect(queryByTestId('journal-body-input')).toBeNull();
  });

  it('optimistically ticks a finished task and adopts the server-returned body', async () => {
    const initial = '- [ ] milk';
    const sanitized = '- [x] milk (stored)';
    mockUpdate.mockResolvedValue(entry({ id: 7, message: sanitized, status: 'finished' }));
    const { getByTestId, queryByTestId } = await renderFinished(initial);

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));

    expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState).toEqual({
      checked: true,
    });
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(7, { message: '- [x] milk' }));
    await waitFor(() => expect(getByTestId('journal-body-read').props.children).toBeTruthy());
    expect(queryByTestId('journal-body-input')).toBeNull();
    expect(queryByTestId('journal-finish-button')).toBeNull();
    expect(getByTestId('journal-body-read')).toHaveTextContent('milk (stored)');
  });

  it('does not replace a newer editor body when an in-flight task PATCH settles', async () => {
    let releaseTask!: (_value: JournalMessage) => void;
    const task = new Promise<JournalMessage>((resolve) => {
      releaseTask = resolve;
    });
    mockUpdate.mockImplementationOnce(() => task);
    const { getByTestId, findByTestId } = await renderFinished('- [ ] milk\n- [ ] bread', {
      autosaveDelayMs: 10,
    });

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));
    fireEvent.press(getByTestId('journal-edit-button'));
    fireEvent.press(getByTestId('edit-confirm-edit'));
    const input = await findByTestId('journal-body-input');
    fireEvent.changeText(input, '- [x] milk\n- [x] bread\nA newer thought.');

    await act(async () => {
      releaseTask(entry({ id: 7, message: '- [x] milk (stored)', status: 'finished' }));
      await task;
    });

    expect(getByTestId('journal-body-input').props.value).toBe(
      '- [x] milk\n- [x] bread\nA newer thought.',
    );
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(mockUpdate.mock.calls[1]).toEqual([
      7,
      expect.objectContaining({ message: '- [x] milk\n- [x] bread\nA newer thought.' }),
    ]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(mockUpdate).toHaveBeenCalledTimes(2);
  });

  it('serializes rapid task presses so both state changes persist without racing PATCHes', async () => {
    let releaseFirst!: (_value: JournalMessage) => void;
    const first = new Promise<JournalMessage>((resolve) => {
      releaseFirst = resolve;
    });
    mockUpdate
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce(
        entry({ id: 7, message: '- [x] milk\n- [x] bread', status: 'finished' }),
      );
    const { getByTestId } = await renderFinished('- [ ] milk\n- [ ] bread');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(true);
    expect(getByTestId('journal-markdown-checkbox-11').props.accessibilityState.checked).toBe(true);

    await act(async () => {
      releaseFirst(entry({ id: 7, message: '- [x] milk\n- [ ] bread', status: 'finished' }));
      await first;
    });
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(mockUpdate.mock.calls[1]).toEqual([7, { message: '- [x] milk\n- [x] bread' }]);
  });

  it('saves a title edited while a queued message-only task PATCH drains', async () => {
    let releaseFirst!: (_value: JournalMessage) => void;
    const first = new Promise<JournalMessage>((resolve) => {
      releaseFirst = resolve;
    });
    mockUpdate
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce(
        entry({ id: 7, title: 'Rivers', message: '- [x] milk\n- [x] bread', status: 'finished' }),
      )
      .mockResolvedValueOnce(
        entry({
          id: 7,
          title: 'A newer title',
          message: '- [x] milk\n- [x] bread',
          status: 'finished',
        }),
      );
    const { getByTestId } = await renderFinished('- [ ] milk\n- [ ] bread', {
      autosaveDelayMs: 10,
    });

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));
    fireEvent.press(getByTestId('journal-edit-button'));
    fireEvent.press(getByTestId('edit-confirm-edit'));
    fireEvent.changeText(getByTestId('journal-title-input'), 'A newer title');

    await act(async () => {
      releaseFirst(
        entry({ id: 7, title: 'Rivers', message: '- [x] milk\n- [ ] bread', status: 'finished' }),
      );
      await first;
    });

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(3));
    expect(mockUpdate.mock.calls[1]).toEqual([7, { message: '- [x] milk\n- [x] bread' }]);
    expect(mockUpdate.mock.calls[2]).toEqual([
      7,
      expect.objectContaining({
        title: 'A newer title',
        message: '- [x] milk\n- [x] bread',
      }),
    ]);
  });

  it('rebases a queued task press when the first response changes an earlier line length', async () => {
    let releaseFirst!: (_value: JournalMessage) => void;
    const first = new Promise<JournalMessage>((resolve) => {
      releaseFirst = resolve;
    });
    mockUpdate
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce(
        entry({ id: 7, message: '- [x] milk (stored)\n- [x] bread', status: 'finished' }),
      );
    const { getByTestId } = await renderFinished('- [ ] milk\n- [ ] bread');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));
    await act(async () => {
      releaseFirst(
        entry({ id: 7, message: '- [x] milk (stored)\n- [ ] bread', status: 'finished' }),
      );
      await first;
    });

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(mockUpdate.mock.calls[1]).toEqual([7, { message: '- [x] milk (stored)\n- [x] bread' }]);
  });

  it('reverts a failed optimistic task press and shows the existing save-error surface', async () => {
    mockUpdate.mockRejectedValue(new Error('offline'));
    const { getByTestId } = await renderFinished('- [ ] milk');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(true);

    await waitFor(() =>
      expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(
        false,
      ),
    );
    expect(getByTestId('journal-save-hint')).toHaveTextContent(
      "Couldn't save — keep writing, we'll retry",
    );
  });

  it('relinquishes a failed task intent after Edit saves a newer full body', async () => {
    const edited = '- [ ] milk\nA newer editor body.';
    mockUpdate
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(entry({ id: 7, message: edited, status: 'finished' }));
    const { getByTestId, findByTestId, navigation } = await renderFinished('- [ ] milk', {
      autosaveDelayMs: 10,
    });

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    await waitFor(() => expect(getByTestId('journal-save-retry')).toBeTruthy());
    fireEvent.press(getByTestId('journal-edit-button'));
    fireEvent.press(getByTestId('edit-confirm-edit'));
    fireEvent.changeText(await findByTestId('journal-body-input'), edited);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));

    fireEvent.press(getByTestId('journal-close-entry'));
    await waitFor(() =>
      expect(navigation.navigate).toHaveBeenCalledWith('Tabs', { screen: 'Journal' }),
    );
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1]).toEqual([7, expect.objectContaining({ message: edited })]);
  });

  it('retries the failed task intent before a later queued press', async () => {
    mockUpdate
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        entry({ id: 7, message: '- [x] milk\n- [ ] bread', status: 'finished' }),
      )
      .mockResolvedValueOnce(
        entry({ id: 7, message: '- [x] milk\n- [x] bread', status: 'finished' }),
      );
    const { getByTestId } = await renderFinished('- [ ] milk\n- [ ] bread');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));
    await waitFor(() =>
      expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(
        false,
      ),
    );
    expect(getByTestId('journal-markdown-checkbox-11').props.accessibilityState.checked).toBe(true);
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    fireEvent.press(getByTestId('journal-save-retry'));

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(3));
    expect(mockUpdate.mock.calls[1]).toEqual([7, { message: '- [x] milk\n- [ ] bread' }]);
    expect(mockUpdate.mock.calls[2]).toEqual([7, { message: '- [x] milk\n- [x] bread' }]);
    expect(getByTestId('journal-save-hint')).toHaveTextContent('Saved');
  });

  it('does not accept more task presses behind a blocked failed head', async () => {
    mockUpdate
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        entry({ id: 7, message: '- [x] milk\n- [ ] bread', status: 'finished' }),
      );
    const { getByTestId } = await renderFinished('- [ ] milk\n- [ ] bread');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    await waitFor(() =>
      expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(
        false,
      ),
    );

    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));
    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));
    expect(getByTestId('journal-markdown-checkbox-11').props.accessibilityState.checked).toBe(
      false,
    );
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    fireEvent.press(getByTestId('journal-save-retry'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(mockUpdate.mock.calls[1]).toEqual([7, { message: '- [x] milk\n- [ ] bread' }]);
  });

  it('retries a blocked finished-task intent before Close can leave the entry', async () => {
    mockUpdate
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(entry({ id: 7, message: '- [x] milk', status: 'finished' }));
    const { getByTestId, navigation } = await renderFinished('- [ ] milk');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    await waitFor(() =>
      expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(
        false,
      ),
    );

    fireEvent.press(getByTestId('journal-close-entry'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(navigation.navigate).toHaveBeenCalledWith('Tabs', { screen: 'Journal' }),
    );
    expect(mockUpdate.mock.calls[1]).toEqual([7, { message: '- [x] milk' }]);
  });

  it('keeps the entry open when Close cannot durably retry a blocked task intent', async () => {
    mockUpdate.mockRejectedValue(new Error('offline'));
    const { getByTestId, navigation } = await renderFinished('- [ ] milk');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    await waitFor(() =>
      expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(
        false,
      ),
    );
    fireEvent.press(getByTestId('journal-close-entry'));

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(getByTestId('journal-save-retry')).toBeTruthy();
  });

  it('rolls back and disables the task queue when deletion is already pending', async () => {
    mockUpdate.mockRejectedValue(
      Object.assign(new Error('deleting'), { detail: 'journal_entry_deletion_pending' }),
    );
    const { getByTestId, queryByTestId } = await renderFinished('- [ ] milk\n- [ ] bread');

    fireEvent.press(getByTestId('journal-markdown-checkbox-0'));
    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));

    await waitFor(() =>
      expect(getByTestId('journal-markdown-checkbox-0').props.accessibilityState.checked).toBe(
        false,
      ),
    );
    expect(getByTestId('journal-markdown-checkbox-11').props.accessibilityState.checked).toBe(
      false,
    );
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(queryByTestId('journal-save-retry')).toBeNull();

    fireEvent.press(getByTestId('journal-markdown-checkbox-11'));
    expect(getByTestId('journal-markdown-checkbox-11').props.accessibilityState.checked).toBe(
      false,
    );
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('loads an existing draft by id (editable)', async () => {
    mockGet.mockResolvedValue(entry({ id: 7, title: 'Rivers', message: 'An existing page.' }));
    const { getByTestId } = renderScreen({ entryId: 7 });
    await waitFor(() => {
      expect(getByTestId('journal-title-input').props.value).toBe('Rivers');
    });
    expect(mockGet).toHaveBeenCalledWith(7);
    expect(getByTestId('journal-body-input').props.value).toBe('An existing page.');
  });

  it('loads an existing draft with no title into a blank title field', async () => {
    mockGet.mockResolvedValue(entry({ id: 7, title: null, message: 'No title yet.' }));
    const { getByTestId } = renderScreen({ entryId: 7 });
    await waitFor(() => {
      expect(getByTestId('journal-body-input').props.value).toBe('No title yet.');
    });
    expect(getByTestId('journal-title-input').props.value).toBe('');
  });

  describe('edit gate (finished entries)', () => {
    it('opens the confirm dialog when editing a finished entry', async () => {
      const { getByTestId, queryByTestId } = await renderFinished();
      fireEvent.press(getByTestId('journal-edit-button'));
      expect(queryByTestId('edit-confirm-dialog')).not.toBeNull();
      // Still locked — body not editable yet.
      expect(queryByTestId('journal-body-input')).toBeNull();
    });

    it('Edit unlocks the editable body', async () => {
      const { getByTestId, findByTestId } = await renderFinished();
      fireEvent.press(getByTestId('journal-edit-button'));
      fireEvent.press(getByTestId('edit-confirm-edit'));
      expect(await findByTestId('journal-body-input')).toBeTruthy();
    });

    it('Start new navigates to a blank JournalEntry', async () => {
      const { getByTestId, navigation } = await renderFinished();
      fireEvent.press(getByTestId('journal-edit-button'));
      fireEvent.press(getByTestId('edit-confirm-start-new'));
      expect(navigation.push).toHaveBeenCalledWith('JournalEntry');
    });

    it('Cancel keeps the entry locked', async () => {
      const { getByTestId, queryByTestId } = await renderFinished();
      fireEvent.press(getByTestId('journal-edit-button'));
      fireEvent.press(getByTestId('edit-confirm-cancel'));
      expect(queryByTestId('journal-body-input')).toBeNull();
      expect(queryByTestId('edit-confirm-dialog')).toBeNull();
    });

    it('offers Finish again while a finished entry is edited, and re-finishes it (#3447)', async () => {
      jest.useFakeTimers();
      try {
        mockGet.mockResolvedValue(entry({ id: 7, message: 'I walked.', status: 'finished' }));
        mockList.mockResolvedValue({ items: [] });
        const { getByTestId, findByTestId, queryByTestId } = renderScreen(
          { entryId: 7 },
          { autosaveDelayMs: 100 },
        );
        await act(async () => {
          await Promise.resolve();
        });
        // Read-only: no Finish until the writer chooses Edit.
        expect(queryByTestId('journal-finish-button')).toBeNull();
        fireEvent.press(getByTestId('journal-edit-button'));
        fireEvent.press(getByTestId('edit-confirm-edit'));
        fireEvent.changeText(await findByTestId('journal-body-input'), 'I strolled instead.');
        await act(async () => {
          await jest.advanceTimersByTimeAsync(100);
        });
        // The edit's autosave never demotes the entry back to a draft.
        for (const [, patch] of mockUpdate.mock.calls) {
          expect(patch).not.toHaveProperty('status', 'draft');
        }
        mockUpdate.mockClear();
        fireEvent.press(getByTestId('journal-finish-button'));
        await act(async () => {
          await Promise.resolve();
        });
        expect(mockUpdate).toHaveBeenCalledWith(7, {
          message: 'I strolled instead.',
          title: 'Rivers',
          status: 'finished',
        });
        // Back to read-only, with the pencil in place of the editor.
        expect(await findByTestId('journal-edit-button')).toBeTruthy();
        expect(queryByTestId('journal-body-input')).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('withholds Finish while an edited finished entry is emptied (#3447)', async () => {
      const { getByTestId, findByTestId, queryByTestId } = await renderFinished();
      fireEvent.press(getByTestId('journal-edit-button'));
      fireEvent.press(getByTestId('edit-confirm-edit'));
      const input = await findByTestId('journal-body-input');
      expect(queryByTestId('journal-finish-button')).not.toBeNull();
      fireEvent.changeText(input, '   ');
      expect(queryByTestId('journal-finish-button')).toBeNull();
    });

    it('re-fetches marginalia after the first save following an edit', async () => {
      jest.useFakeTimers();
      try {
        mockGet.mockResolvedValue(entry({ id: 7, message: 'I walked.', status: 'finished' }));
        mockList.mockResolvedValue({ items: [] });
        const { getByTestId, findByTestId } = renderScreen(
          { entryId: 7 },
          { autosaveDelayMs: 100 },
        );
        await act(async () => {
          await Promise.resolve();
        });
        fireEvent.press(getByTestId('journal-edit-button'));
        fireEvent.press(getByTestId('edit-confirm-edit'));
        const input = await findByTestId('journal-body-input');
        mockList.mockClear();
        fireEvent.changeText(input, 'I strolled instead.');
        await act(async () => {
          await jest.advanceTimersByTimeAsync(100);
        });
        expect(mockUpdate).toHaveBeenCalledWith(
          7,
          expect.objectContaining({ message: 'I strolled instead.' }),
        );
        expect(mockList).toHaveBeenCalledWith(7); // re-read after the edit-save
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('marks a draft finished via the Finish control', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId, findByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });
      fireEvent.changeText(getByTestId('journal-body-input'), 'A finished thought.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      mockUpdate.mockClear();
      fireEvent.press(getByTestId('journal-finish-button'));
      await act(async () => {
        await Promise.resolve();
      });
      // Spec change: Finish now writes the full body + title atomically with the status flip, not a status-only PATCH.
      expect(mockUpdate).toHaveBeenCalledWith(42, {
        message: 'A finished thought.',
        title: null,
        status: 'finished',
      });
      // Returns to read mode.
      expect(await findByTestId('journal-edit-button')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  describe('prefillQuote + returnTo', () => {
    const quote = {
      text: 'To open your heart not just to yourself, but to others.',
      sourceTitle: 'The Mood of Blue',
    };
    const formattedQuote =
      '> To open your heart not just to yourself, but to others.\n> — The Mood of Blue\n\n';
    const returnTo: ReturnToCourse = {
      screen: 'Course',
      params: { stageNumber: 2, contentId: 17, scrollOffset: 480 },
    };

    it('pre-fills the body with the formatted quote block', () => {
      const { getByTestId } = renderScreen({ prefillQuote: quote });
      expect(getByTestId('journal-body-input').props.value).toBe(formattedQuote);
    });

    it('composes with prefillTitle: title and body both pre-fill', () => {
      const { getByTestId } = renderScreen({
        prefillQuote: quote,
        prefillTitle: 'Reflecting on The Mood of Blue',
      });
      expect(getByTestId('journal-title-input').props.value).toBe('Reflecting on The Mood of Blue');
      expect(getByTestId('journal-body-input').props.value).toBe(formattedQuote);
    });

    it('shows a Back to reading affordance when returnTo is present', () => {
      const { getByTestId, getByText } = renderScreen({ returnTo });
      expect(getByTestId('journal-return-to-reading')).toBeTruthy();
      expect(getByText('Back to reading')).toBeTruthy();
    });

    it('navigates back to the Course content on Back to reading', () => {
      const { getByTestId, navigation } = renderScreen({ returnTo });
      fireEvent.press(getByTestId('journal-return-to-reading'));
      expect(navigation.navigate).toHaveBeenCalledWith(
        'Tabs',
        expect.objectContaining({
          screen: 'Course',
          params: { stageNumber: 2, contentId: 17, scrollOffset: 480 },
        }),
      );
    });

    /*
     * The reflect-in-journal hand-off sends the same returnTo with no
     * scrollOffset: it closes the reader before it leaves, so it has no reading
     * position to hand over. The link must still be offered, and the offset must
     * not be invented on the way back.
     */
    it('offers the return and carries no offset when the reflection sent none', () => {
      const offsetFree: ReturnToCourse = {
        screen: 'Course',
        params: { stageNumber: 2, contentId: 17 },
      };

      const { getByTestId, navigation } = renderScreen({
        prefillTitle: 'Stage 2 reflection — The Mood of Blue',
        returnTo: offsetFree,
      });
      fireEvent.press(getByTestId('journal-return-to-reading'));

      expect(navigation.navigate).toHaveBeenCalledWith('Tabs', {
        screen: 'Course',
        params: { stageNumber: 2, contentId: 17 },
      });
    });

    it('hides the return affordance when returnTo is absent', () => {
      const { queryByTestId } = renderScreen();
      expect(queryByTestId('journal-return-to-reading')).toBeNull();
    });

    it('leaves the body blank and hides the return affordance with no params', () => {
      const { getByTestId, queryByTestId } = renderScreen();
      expect(getByTestId('journal-body-input').props.value).toBe('');
      expect(queryByTestId('journal-return-to-reading')).toBeNull();
    });

    it('flushes the typed draft before navigating away via Back to reading', async () => {
      jest.useFakeTimers();
      try {
        const { getByTestId } = renderScreen({ returnTo }, { autosaveDelayMs: 100 });
        fireEvent.changeText(getByTestId('journal-body-input'), 'A thought mid-read.');
        fireEvent.press(getByTestId('journal-return-to-reading'));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(100);
        });
        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'A thought mid-read.' }),
          KEYED,
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });
});

/**
 * The writing page carries no field borders, so the browser's own focus ring
 * (a blue box on the paper sheet) is dropped and the accent caret takes over as
 * the focus signal. ``writingFieldFocus`` is empty off web — Jest renders as
 * ``ios`` — so it is pinned here by identity; its web contents are asserted in
 * ``design/__tests__/writingFieldFocus.test.ts``.
 */
describe('JournalEntryScreen writing-field focus', () => {
  it.each([
    ['title', 'journal-title-input'],
    ['body', 'journal-body-input'],
  ])('gives the %s field no focus ring and an accent caret', (_field, testID) => {
    const input = renderScreen().getByTestId(testID);
    const style = Array.isArray(input.props.style) ? input.props.style : [input.props.style];
    expect(style).toContain(writingFieldFocus);
    expect(input.props.selectionColor).toBe(writingField.caret);
    expect(input.props.cursorColor).toBe(writingField.caret);
  });
});
/**
 * The live word count under the writing column. It counts the body only — the
 * prose the writer is producing — and stays silent on a blank page.
 */
describe('JournalEntryScreen word count', () => {
  it('says nothing before a word is written', () => {
    expect(renderScreen().getByTestId('journal-word-count').props.children).toBe('');
  });

  it('counts up live as the body is typed', () => {
    const { getByTestId } = renderScreen();
    fireEvent.changeText(getByTestId('journal-body-input'), 'I walked to the river');
    expect(getByTestId('journal-word-count').props.children).toBe('5 words');
  });

  it('uses the singular for a one-word page', () => {
    const { getByTestId } = renderScreen();
    fireEvent.changeText(getByTestId('journal-body-input'), 'willow');
    expect(getByTestId('journal-word-count').props.children).toBe('1 word');
  });

  it('counts the prose, not the punctuation between it', () => {
    const { getByTestId } = renderScreen();
    fireEvent.changeText(getByTestId('journal-body-input'), 'time—space  ***  \n  well-being');
    expect(getByTestId('journal-word-count').props.children).toBe('3 words');
  });

  it('leaves the title out of the count', () => {
    const { getByTestId } = renderScreen();
    fireEvent.changeText(getByTestId('journal-title-input'), 'A long title about rivers');
    fireEvent.changeText(getByTestId('journal-body-input'), 'willow');
    expect(getByTestId('journal-word-count').props.children).toBe('1 word');
  });
});
