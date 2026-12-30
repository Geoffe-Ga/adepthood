/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

/**
 * ``CorpusInvitationNote`` on its own: when it asks the server, and what it
 * does with the answer. It asks nothing at zero passes, once per increment,
 * and never sets state after unmounting.
 */
import type { CorpusInvitation } from '@/api';
import { contentColumn } from '@/design/tokens';
import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';
import {
  CORPUS_CONSENT_COPY_ENTRIES,
  CORPUS_CONSENT_GAIN,
  CORPUS_CONSENT_LEAD,
  CORPUS_INVITATION_REACH,
} from '@/features/Settings/corpusConsentCopy';

const mockStatus = jest.fn() as jest.MockedFunction<() => Promise<CorpusInvitation>>;
const mockDismiss = jest.fn() as jest.MockedFunction<
  (_never: boolean) => Promise<CorpusInvitation>
>;

jest.mock('@/api', () => ({
  corpusInvitation: {
    status: (...a: unknown[]) => (mockStatus as unknown as (...x: unknown[]) => unknown)(...a),
    dismiss: (...a: unknown[]) => (mockDismiss as unknown as (...x: unknown[]) => unknown)(...a),
  },
}));

const CorpusInvitationNote = require('../CorpusInvitationNote').default;

const INVITATION = 'journal-corpus-invitation';
const OFFERED: CorpusInvitation = { offer: true, dismissed_at: null, do_not_ask_again: false };
const SILENT: CorpusInvitation = { offer: false, dismissed_at: null, do_not_ask_again: false };

type RenderedNode = {
  children?: (RenderedNode | string)[] | null;
  props?: { accessibilityLabel?: unknown };
};

/** Every string this subtree renders, including accessibility labels. */
function collectRenderedStrings(node: RenderedNode | string): string[] {
  if (typeof node === 'string') return [node];
  const collected: string[] = [];
  const label = node.props ? node.props.accessibilityLabel : undefined;
  if (typeof label === 'string') collected.push(label);
  for (const child of node.children ?? []) collected.push(...collectRenderedStrings(child));
  return collected;
}

function renderNote(completedPasses: number, onOpen = jest.fn()) {
  const Note = CorpusInvitationNote as unknown as React.ComponentType<{
    completedPasses: number;
    onOpen: () => void;
  }>;
  return { ...render(<Note completedPasses={completedPasses} onOpen={onOpen} />), onOpen };
}

beforeEach(() => {
  mockStatus.mockReset();
  mockDismiss.mockReset();
  mockStatus.mockResolvedValue(OFFERED);
  mockDismiss.mockResolvedValue(SILENT);
});

describe('CorpusInvitationNote', () => {
  it('asks the server nothing before a pass has completed', async () => {
    const { queryByTestId } = renderNote(0);

    await act(async () => {});

    expect(mockStatus).not.toHaveBeenCalled();
    expect(queryByTestId(INVITATION)).toBeNull();
  });

  it('keeps to the shared reading margin on a laptop', async () => {
    const { findByTestId } = renderNote(1);
    const column = await findByTestId(`${INVITATION}-column`);
    expect(StyleSheet.flatten(column.props.style)).toMatchObject(contentColumn);
  });

  it('asks once per completed pass and renders on offer:true', async () => {
    const Note = CorpusInvitationNote as unknown as React.ComponentType<{
      completedPasses: number;
      onOpen: () => void;
    }>;
    const view = render(<Note completedPasses={1} onOpen={jest.fn()} />);

    await view.findByTestId(INVITATION);
    expect(mockStatus).toHaveBeenCalledTimes(1);

    view.rerender(<Note completedPasses={2} onOpen={jest.fn()} />);
    await waitFor(() => expect(mockStatus).toHaveBeenCalledTimes(2));
  });

  it('renders every line from the consent vocabulary, none of it ranking or shaming', async () => {
    const view = renderNote(1);
    const root = (await view.findByTestId(INVITATION)) as unknown as RenderedNode;

    const rendered = collectRenderedStrings(root);
    expect(rendered.some((line) => line.includes(CORPUS_INVITATION_REACH))).toBe(true);
    for (const line of rendered) {
      expect(ranksOrShames(line)).toBe(false);
    }
    // No digit anywhere: the pass count stays on the server and nothing here is a meter.
    expect(rendered.join(' ')).not.toMatch(/\d/);
    // Every fixed line is one the copy sweep already reads.
    const swept = CORPUS_CONSENT_COPY_ENTRIES.join('\n');
    for (const line of rendered.filter((text) => text.length > 0)) {
      expect(swept).toContain(line);
    }
  });

  it('says what saying yes gives directly after the lead, keeping the lead (#3003)', async () => {
    const view = renderNote(1);
    const root = (await view.findByTestId(INVITATION)) as unknown as RenderedNode;

    const rendered = collectRenderedStrings(root);
    const lead = rendered.indexOf(CORPUS_CONSENT_LEAD);
    expect(lead).toBeGreaterThanOrEqual(0);
    expect(rendered[lead + 1]).toBe(CORPUS_CONSENT_GAIN);
    expect(view.getByTestId(`${INVITATION}-gain`)).toHaveTextContent(CORPUS_CONSENT_GAIN);
  });

  it('stays silent when the client throws synchronously', async () => {
    // Nine older screen specs mock `@/api` without `corpusInvitation` at all, so
    // the call is a TypeError before any promise exists. Only an `await`
    // inside a try/catch turns that into silence; a `.catch` on the call
    // would never see it.
    mockStatus.mockImplementation(() => {
      throw new TypeError('corpusInvitation is undefined');
    });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { queryByTestId } = renderNote(1);
      await act(async () => {});
      expect(mockStatus).toHaveBeenCalledTimes(1);
      expect(queryByTestId(INVITATION)).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('sets no state after unmounting while the read is in flight', async () => {
    let resolve: (value: CorpusInvitation) => void = () => {};
    mockStatus.mockReturnValue(
      new Promise<CorpusInvitation>((r) => {
        resolve = r;
      }),
    );
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { unmount } = renderNote(1);
      unmount();
      await act(async () => {
        resolve(OFFERED);
      });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('opening calls back, spends the offer, and hides the note', async () => {
    const { findByTestId, getByTestId, queryByTestId, onOpen } = renderNote(1);
    await findByTestId(INVITATION);

    fireEvent.press(getByTestId(`${INVITATION}-open`));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(mockDismiss).toHaveBeenCalledWith(false);
    expect(queryByTestId(INVITATION)).toBeNull();
  });

  it('a read still in flight cannot resurrect the note after a decline', async () => {
    // The read for pass N+1 is issued the moment that pass settles, so it is
    // already on the wire while the note from pass N is still on screen and
    // both decline controls are pressable. That read is answered by a server
    // that has not yet seen the dismissal, so it says "offer" -- and landing
    // late it must not put back the invitation the writer just refused
    // forever. NORTH-STAR forbids the repeat, and the PR promises the decline
    // sticks.
    let answerSecondRead: (value: CorpusInvitation) => void = () => {};
    mockStatus.mockResolvedValueOnce(OFFERED).mockReturnValueOnce(
      new Promise<CorpusInvitation>((resolve) => {
        answerSecondRead = resolve;
      }),
    );
    const view = renderNote(1);
    await view.findByTestId(INVITATION);

    const Note = CorpusInvitationNote as unknown as React.ComponentType<{
      completedPasses: number;
      onOpen: () => void;
    }>;
    view.rerender(<Note completedPasses={2} onOpen={view.onOpen} />);
    expect(view.queryByTestId(INVITATION)).not.toBeNull();

    fireEvent.press(view.getByTestId(`${INVITATION}-never`));
    expect(mockDismiss).toHaveBeenCalledWith(true);
    expect(view.queryByTestId(INVITATION)).toBeNull();

    await act(async () => {
      answerSecondRead(OFFERED);
    });

    expect(view.queryByTestId(INVITATION)).toBeNull();
  });

  it('a failed decline write still leaves the note hidden and throws nothing', async () => {
    mockDismiss.mockRejectedValue(new Error('offline'));
    const { findByTestId, getByTestId, queryByTestId } = renderNote(1);
    await findByTestId(INVITATION);

    fireEvent.press(getByTestId(`${INVITATION}-never`));
    await act(async () => {});

    expect(mockDismiss).toHaveBeenCalledWith(true);
    expect(queryByTestId(INVITATION)).toBeNull();
  });

  describe('onOfferSettled: when the offer check for a pass has an answer (#3604)', () => {
    type SettledNote = React.ComponentType<{
      completedPasses: number;
      onOpen: () => void;
      onOfferSettled: (pass: number, offered: boolean) => void;
    }>;
    const Note = CorpusInvitationNote as unknown as SettledNote;

    it('reports nothing before the read answers, then the pass and the answer', async () => {
      let answer: (value: CorpusInvitation) => void = () => {};
      mockStatus.mockReturnValue(
        new Promise<CorpusInvitation>((resolve) => {
          answer = resolve;
        }),
      );
      const onOfferSettled = jest.fn();
      render(<Note completedPasses={1} onOpen={jest.fn()} onOfferSettled={onOfferSettled} />);
      await act(async () => {});
      // "Not showing yet" is not an answer.
      expect(onOfferSettled).not.toHaveBeenCalled();

      await act(async () => {
        answer(OFFERED);
      });

      expect(onOfferSettled).toHaveBeenCalledTimes(1);
      expect(onOfferSettled).toHaveBeenCalledWith(1, true);
    });

    it('a silent answer settles as not offered', async () => {
      mockStatus.mockResolvedValue(SILENT);
      const onOfferSettled = jest.fn();
      render(<Note completedPasses={3} onOpen={jest.fn()} onOfferSettled={onOfferSettled} />);

      await waitFor(() => expect(onOfferSettled).toHaveBeenCalledWith(3, false));
    });

    it('a failed read settles as not offered, so nothing waiting on it waits forever', async () => {
      mockStatus.mockRejectedValue(new Error('offline'));
      const onOfferSettled = jest.fn();
      const view = render(
        <Note completedPasses={1} onOpen={jest.fn()} onOfferSettled={onOfferSettled} />,
      );

      await waitFor(() => expect(onOfferSettled).toHaveBeenCalledWith(1, false));
      expect(view.queryByTestId(INVITATION)).toBeNull();
    });

    it('a read landing after a decline settles as not offered', async () => {
      let answerSecondRead: (value: CorpusInvitation) => void = () => {};
      mockStatus.mockResolvedValueOnce(OFFERED).mockReturnValueOnce(
        new Promise<CorpusInvitation>((resolve) => {
          answerSecondRead = resolve;
        }),
      );
      const onOfferSettled = jest.fn();
      const view = render(
        <Note completedPasses={1} onOpen={jest.fn()} onOfferSettled={onOfferSettled} />,
      );
      await view.findByTestId(INVITATION);
      view.rerender(
        <Note completedPasses={2} onOpen={jest.fn()} onOfferSettled={onOfferSettled} />,
      );
      fireEvent.press(view.getByTestId(`${INVITATION}-dismiss`));

      await act(async () => {
        answerSecondRead(OFFERED);
      });

      expect(onOfferSettled).toHaveBeenLastCalledWith(2, false);
      expect(view.queryByTestId(INVITATION)).toBeNull();
    });

    it('a read overtaken by the next pass never settles that next pass', async () => {
      let answerFirstRead: (value: CorpusInvitation) => void = () => {};
      let answerSecondRead: (value: CorpusInvitation) => void = () => {};
      mockStatus
        .mockReturnValueOnce(
          new Promise<CorpusInvitation>((resolve) => {
            answerFirstRead = resolve;
          }),
        )
        .mockReturnValueOnce(
          new Promise<CorpusInvitation>((resolve) => {
            answerSecondRead = resolve;
          }),
        );
      const onOfferSettled = jest.fn();
      const view = render(
        <Note completedPasses={1} onOpen={jest.fn()} onOfferSettled={onOfferSettled} />,
      );
      view.rerender(
        <Note completedPasses={2} onOpen={jest.fn()} onOfferSettled={onOfferSettled} />,
      );

      await act(async () => {
        answerFirstRead(SILENT);
      });
      expect(onOfferSettled).not.toHaveBeenCalled();

      await act(async () => {
        answerSecondRead(SILENT);
      });
      expect(onOfferSettled).toHaveBeenCalledTimes(1);
      expect(onOfferSettled).toHaveBeenCalledWith(2, false);
    });
  });
});
