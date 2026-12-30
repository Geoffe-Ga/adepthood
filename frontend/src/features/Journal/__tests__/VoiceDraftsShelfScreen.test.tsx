/* eslint-env jest */
/* global jest */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { render, fireEvent, waitFor } from '@testing-library/react-native';
import React from 'react';

/**
 * ``VoiceDraftsShelfScreen`` (#2608) — the shelf that finally reaches
 * ``GET /journal/voice-drafts``.
 *
 * Two contracts are load-bearing here and neither is visible from the client
 * tests. The first is that the shelf is *retrieval*: the endpoint hands back a
 * ``total``, so a badge or a "you have N letters" line is one line of code
 * away, and NORTH-STAR §3/§6 forbid it — a shelf someone chooses to open is not
 * an invitation, and a count on the way in would make it one. The second is
 * that a letter's page is reachable from the letter, because a draft that can
 * only be admired is not the same thing as a body of work you can walk back
 * into.
 */

const mockNavigate = jest.fn();
const mockList = jest.fn();

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

jest.mock('@/api', () => ({
  voiceDrafts: { list: (...args: unknown[]) => mockList(...args) },
}));

import VoiceDraftsShelfScreen from '../VoiceDraftsShelfScreen';

import { expectNavigationOwnsTitle, watchFocusMoves } from '@/testing/navigationOwnsTitle';

/** Letters on the shelf, top to bottom, so an append can be told from a prepend. */
const SHELF_ROW = /^voice-draft-\d+$/;
function shelfOrder(screen: ReturnType<typeof render>): string[] {
  return screen.getAllByTestId(SHELF_ROW).map((row) => String(row.props.testID));
}

interface Draft {
  marginalia_id: number;
  journal_entry_id: number;
  kind: string;
  anchor_text: string;
  essay: string;
  essay_generated_at: string;
  essay_source?: string | null;
  essay_own_key?: string | null;
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    marginalia_id: 4,
    journal_entry_id: 7,
    kind: 'theme',
    anchor_text: 'I walk the same river twice',
    essay: 'A letter about returning to the same water.',
    essay_generated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function page(items: Draft[], hasMore = false) {
  return { items, total: items.length, has_more: hasMore };
}

/** Every string the rendered tree shows a reader, flattened out of the JSON tree. */
function renderedText(tree: ReturnType<typeof render>): string {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      found.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node !== null && typeof node === 'object') {
      const element = node as { children?: unknown; props?: { accessibilityLabel?: unknown } };
      // Rendered copy and the labels a screen reader speaks -- the two surfaces
      // a reader actually meets. testIDs are deliberately not read: they are
      // developer vocabulary and carry digits of their own.
      const label = element.props?.accessibilityLabel;
      if (typeof label === 'string') found.push(label);
      walk(element.children);
    }
  };
  walk(tree.toJSON());
  return found.join(' | ');
}

beforeEach(() => {
  mockNavigate.mockReset();
  mockList.mockReset();
});

describe('the Voice Drafts shelf', () => {
  it('reads the first page on arrival and lists each letter by the words it grew from', async () => {
    mockList.mockResolvedValueOnce(
      page([draft(), draft({ marginalia_id: 5, anchor_text: 'the far bank' })]),
    );

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-draft-4')).toBeTruthy());
    expect(screen.getByTestId('voice-draft-5')).toBeTruthy();
    expect(screen.getByText(/I walk the same river twice/)).toBeTruthy();
    expect(mockList).toHaveBeenCalledWith({ offset: 0 });
  });

  it('greets an empty shelf with a first-run state rather than an error', async () => {
    mockList.mockResolvedValueOnce(page([]));

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-drafts-empty')).toBeTruthy());
    expect(screen.queryByTestId('voice-drafts-error')).toBeNull();
  });

  it('shows the failure and lets the reader ask again', async () => {
    mockList.mockRejectedValueOnce(new Error('offline'));
    mockList.mockResolvedValueOnce(page([draft()]));

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-drafts-error')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-drafts-retry'));

    await waitFor(() => expect(screen.getByTestId('voice-draft-4')).toBeTruthy());
    expect(screen.queryByTestId('voice-drafts-error')).toBeNull();
  });

  it('appends the next page from where the last one ended', async () => {
    mockList.mockResolvedValueOnce(page([draft()], true));
    mockList.mockResolvedValueOnce(page([draft({ marginalia_id: 9, anchor_text: 'later still' })]));

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-drafts-load-more')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-drafts-load-more'));

    await waitFor(() => expect(screen.getByTestId('voice-draft-9')).toBeTruthy());
    expect(mockList).toHaveBeenLastCalledWith({ offset: 1 });
    // The first page stays on the shelf; a page load is an append, not a swap.
    expect(shelfOrder(screen)).toEqual(['voice-draft-4', 'voice-draft-9']);
    // Nothing left to load, so the row retires rather than asking forever.
    await waitFor(() => expect(screen.queryByTestId('voice-drafts-load-more')).toBeNull());
  });

  it('keeps the letters already on the shelf when an older page fails and is retried', async () => {
    mockList
      .mockResolvedValueOnce(page([draft()], true))
      .mockResolvedValueOnce(page([draft({ marginalia_id: 9, anchor_text: 'later still' })], true))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([draft({ marginalia_id: 11, anchor_text: 'oldest' })]));

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-drafts-load-more')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-drafts-load-more'));
    await waitFor(() => expect(screen.getByTestId('voice-draft-9')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('voice-drafts-load-more')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-drafts-load-more'));

    await waitFor(() => expect(screen.getByTestId('voice-drafts-error')).toBeTruthy());
    // The failure sits under the rows as an inline note, not a full-panel error.
    expect(screen.getByTestId('voice-draft-4')).toBeTruthy();
    expect(screen.getByTestId('voice-draft-9')).toBeTruthy();
    expect(screen.queryByTestId('voice-drafts-load-more')).toBeNull();

    fireEvent.press(screen.getByTestId('voice-drafts-retry'));

    await waitFor(() => expect(screen.getByTestId('voice-draft-11')).toBeTruthy());
    // The retry asks again for the page that failed, not the first page.
    expect(mockList).toHaveBeenLastCalledWith({ offset: 2 });
    expect(mockList).toHaveBeenCalledTimes(4);
    // The retried page lands under the letters already shown, not above them.
    expect(shelfOrder(screen)).toEqual(['voice-draft-4', 'voice-draft-9', 'voice-draft-11']);
    expect(screen.queryByTestId('voice-drafts-error')).toBeNull();
  });

  it('asks for the next unread page each time a later failure is retried', async () => {
    mockList
      .mockResolvedValueOnce(page([draft()], true))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([draft({ marginalia_id: 9, anchor_text: 'later still' })], true))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([draft({ marginalia_id: 11, anchor_text: 'oldest' })]));

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-drafts-load-more')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-drafts-load-more'));
    await waitFor(() => expect(screen.getByTestId('voice-drafts-error')).toBeTruthy());
    // One letter on the shelf: the retry resumes even from a single row.
    fireEvent.press(screen.getByTestId('voice-drafts-retry'));
    expect(mockList).toHaveBeenLastCalledWith({ offset: 1 });
    await waitFor(() => expect(screen.getByTestId('voice-draft-9')).toBeTruthy());

    await waitFor(() => expect(screen.getByTestId('voice-drafts-load-more')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-drafts-load-more'));
    await waitFor(() => expect(screen.getByTestId('voice-drafts-error')).toBeTruthy());
    // The earlier success moved the shelf on; the next retry does not reuse its offset.
    fireEvent.press(screen.getByTestId('voice-drafts-retry'));
    expect(mockList).toHaveBeenLastCalledWith({ offset: 2 });
    await waitFor(() => expect(screen.getByTestId('voice-draft-11')).toBeTruthy());

    expect(shelfOrder(screen)).toEqual(['voice-draft-4', 'voice-draft-9', 'voice-draft-11']);
    expect(screen.queryByTestId('voice-drafts-error')).toBeNull();
    expect(mockList).toHaveBeenCalledTimes(5);
  });

  it('asks for the first page again when the first read failed', async () => {
    mockList.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(page([draft()]));

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-drafts-error')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-drafts-retry'));

    await waitFor(() => expect(screen.getByTestId('voice-draft-4')).toBeTruthy());
    expect(mockList).toHaveBeenNthCalledWith(2, { offset: 0 });
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('voice-drafts-error')).toBeNull();
  });

  it('opens the letter itself, already in hand, without asking the server again', async () => {
    mockList.mockResolvedValueOnce(page([draft()]));

    const screen = render(<VoiceDraftsShelfScreen />);
    await waitFor(() => expect(screen.getByTestId('voice-draft-4')).toBeTruthy());

    expect(screen.queryByTestId('voice-draft-letter')).toBeNull();
    fireEvent.press(screen.getByTestId('voice-draft-4'));

    expect(screen.getByTestId('voice-draft-letter')).toBeTruthy();
    // The whole letter, not the shelf row's taste of it.
    expect(screen.getByTestId('voice-draft-letter-text').props.children).toBe(
      'A letter about returning to the same water.',
    );
    // The listing already carried the essay; opening one must not cost a request.
    expect(mockList).toHaveBeenCalledTimes(1);
  });

  it('walks back from the letter to the page it was written in the margin of', async () => {
    mockList.mockResolvedValueOnce(page([draft()]));

    const screen = render(<VoiceDraftsShelfScreen />);
    await waitFor(() => expect(screen.getByTestId('voice-draft-4')).toBeTruthy());
    fireEvent.press(screen.getByTestId('voice-draft-4'));
    fireEvent.press(screen.getByTestId('voice-draft-open-page'));

    expect(mockNavigate).toHaveBeenCalledWith('JournalEntry', { entryId: 7 });
    // Leaving closes the letter, so returning to the shelf does not land on it.
    expect(screen.queryByTestId('voice-draft-letter')).toBeNull();
  });

  it('never counts the letters at the reader, however many the server reports', async () => {
    // Digit-free anchors and a June-1 date so the only numbers the tree could
    // show are ones the screen chose to write.
    const anchors = ['the near bank', 'the far bank', 'the ford'];
    const many = anchors.map((anchor_text, index) =>
      draft({ marginalia_id: index + 1, anchor_text }),
    );
    mockList.mockResolvedValueOnce({ items: many, total: 47, has_more: true });

    const screen = render(<VoiceDraftsShelfScreen />);
    await waitFor(() => expect(screen.getByTestId('voice-draft-1')).toBeTruthy());

    // The number the server volunteers is exactly the raw material of a nudge,
    // so no surface may spend it: not a badge, not a heading, not a subtitle.
    const text = renderedText(screen);
    expect(text).not.toMatch(/\b47\b/);
    // Nor the count of what is on screen, which is the same nudge cheaply made.
    expect(text).not.toMatch(/\b3\b/);
    expect(text.toLowerCase()).not.toMatch(/you have|unread|waiting for you|new draft/);
  });
});

describe('the Voice Drafts shelf — letter source (#3062)', () => {
  it("names the writer's own key on a letter their vault wrote with it", async () => {
    mockList.mockResolvedValueOnce(
      page([draft({ essay_source: 'creek_vault', essay_own_key: 'anthropic' })]),
    );

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() =>
      expect(screen.getByTestId('voice-draft-source-4').props.children).toBe(
        'From your Corpus, written with your own Anthropic key',
      ),
    );
  });

  it('labels each letter with the source the server recorded, and an old one as not recorded', async () => {
    mockList.mockResolvedValueOnce(
      page([draft({ essay_source: 'demo' }), draft({ marginalia_id: 5, essay_source: null })]),
    );

    const screen = render(<VoiceDraftsShelfScreen />);

    await waitFor(() => expect(screen.getByTestId('voice-draft-source-4')).toBeTruthy());
    expect(screen.getByTestId('voice-draft-source-4').props.children).toMatch(/^Demo/);
    expect(screen.getByTestId('voice-draft-source-5').props.children).toBe('Source not recorded');
  });
});

describe('the Voice Drafts shelf — navigation owns the title (#2962)', () => {
  it('paints no "Reflections" title, keeps one header named by it, and moves no focus', async () => {
    mockList.mockResolvedValueOnce(page([]));
    const focus = watchFocusMoves();
    const screen = render(<VoiceDraftsShelfScreen />);
    await waitFor(() => expect(screen.getByTestId('voice-drafts-empty')).toBeTruthy());
    expectNavigationOwnsTitle(screen, 'Reflections');
    expect(screen.getByText('IN YOUR OWN WORDS')).toBeTruthy();
    focus.expectNone();
  });
});
