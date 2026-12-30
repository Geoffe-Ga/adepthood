/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import type { Marginalia } from '@/api';
import { ApiError } from '@/api';
import type { BotmasonUsageT as UsageResponse } from '@/api/schemas';
import { colors } from '@/design/tokens';
import { setActiveUser } from '@/storage/userScope';

const mockEssay = jest.fn() as jest.MockedFunction<
  (
    _id: number,
    _options?: { priceAcknowledged?: boolean; disclosedRoute?: string },
  ) => Promise<Marginalia>
>;
const mockUsage = jest.fn() as jest.MockedFunction<(_token?: string) => Promise<UsageResponse>>;

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api') as Record<string, unknown>;
  return {
    ...actual,
    resonance: {
      essay: (...a: unknown[]) => (mockEssay as unknown as (...x: unknown[]) => unknown)(...a),
    },
    botmasonUsage: {
      get: (token?: string) => mockUsage(token),
    },
  };
});

const mockAuthState = {
  token: 'test.eyJzdWIiOiIxIiwiZXhwIjo0MTAyNDQ0ODAwfQ.test',
  authStatus: 'authenticated',
};
jest.mock('@/context/AuthContext', () => ({ useAuth: () => mockAuthState }));

const ResonanceEssayModal = require('../ResonanceEssayModal').default;

function note(overrides: Partial<Marginalia> = {}): Marginalia {
  return {
    id: 4,
    journal_entry_id: 1,
    kind: 'connection',
    anchor_start: 0,
    anchor_end: 6,
    anchor_text: 'willow',
    note: 'It bends.',
    essay: null,
    essay_generated_at: null,
    status: 'active',
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

/** A usage read for an account with ``remaining`` of ``cap`` monthly messages left. */
function usage(cap: number, remaining: number, offerings = 0): UsageResponse {
  return {
    monthly_messages_used: cap - remaining,
    monthly_messages_remaining: remaining,
    monthly_cap: cap,
    monthly_reset_date: '2026-10-01T00:00:00Z',
    offering_balance: offerings,
    resonance_route: 'app_provider',
  };
}

/** Press the offer's explicit, priced ask, and let the answer settle. */
async function askForTheLetter(findByTestId: (_id: string) => Promise<unknown>): Promise<void> {
  const ask = (await findByTestId('essay-ask')) as Parameters<typeof fireEvent.press>[0];
  await act(async () => {
    fireEvent.press(ask);
  });
}

interface NativeHostNode {
  type: string;
  children: NativeHostTree[] | null;
}
type NativeHostTree = NativeHostNode | string | number | null | NativeHostTree[];

/** RNTL's host permits raw text that the native renderer rejects outside Text. */
function unwrappedNativeText(tree: NativeHostTree, parent = ''): string[] {
  if (tree === null) return [];
  if (Array.isArray(tree)) return tree.flatMap((child) => unwrappedNativeText(child, parent));
  if (typeof tree === 'string' || typeof tree === 'number') {
    return parent === 'Text' ? [] : [`${parent}: ${JSON.stringify(tree)}`];
  }
  return unwrappedNativeText(tree.children, tree.type);
}

beforeEach(() => {
  setActiveUser(1);
  mockAuthState.token = 'test.eyJzdWIiOiIxIiwiZXhwIjo0MTAyNDQ0ODAwfQ.test';
  mockAuthState.authStatus = 'authenticated';
  mockEssay.mockReset();
  mockUsage.mockReset();
  mockUsage.mockResolvedValue(usage(20, 12));
});

describe('first-letter offers respect native text parents', () => {
  it('accepts nested Text and rejects whitespace and numeric children of a View', () => {
    const legal = render(
      <View>
        <Text>
          A letter <Text>with nested text</Text> {0}
        </Text>
      </View>,
    );
    expect(unwrappedNativeText(legal.toJSON())).toEqual([]);
    const illegal = render(<View> {0}</View>);
    expect(unwrappedNativeText(illegal.toJSON())).toEqual(['View: " "', 'View: "0"']);
  });

  it.each(['paid', 'key-required', 'blocked'] as const)(
    'renders a %s offer without text outside a native Text host',
    async (state) => {
      if (state === 'blocked') mockUsage.mockRejectedValue(new Error('usage unavailable'));
      else {
        mockUsage.mockResolvedValue({
          ...usage(20, 12),
          resonance_route: state === 'paid' ? 'vault_bound' : 'app_provider',
        });
      }
      const view = render(
        <ResonanceEssayModal
          note={note()}
          onClose={jest.fn()}
          hasOwnKey={false}
          onOpenSettings={jest.fn()}
        />,
      );
      const copy = {
        paid: /This letter spends one/u,
        'key-required': /This needs your own API key/u,
        blocked: /couldn't check/u,
      };
      await waitFor(() =>
        expect(view.getByTestId('essay-ask-cost')).toHaveTextContent(copy[state]),
      );
      expect(view.getByTestId('essay-not-now')).toBeTruthy();
      expect(view.queryByTestId('essay-ask') !== null).toBe(state === 'paid');
      expect(view.queryByTestId('essay-open-settings') !== null).toBe(state === 'key-required');
      expect(mockEssay).not.toHaveBeenCalled();
      expect(unwrappedNativeText(view.toJSON())).toEqual([]);
    },
  );
});

describe('ResonanceEssayModal', () => {
  it('asks for the letter once, price acknowledged, only when the writer asks', async () => {
    mockEssay.mockResolvedValue(note({ id: 4, essay: 'A warm letter about bending.' }));
    const onEssayLoaded = jest.fn();
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={onEssayLoaded}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    const text = await findByTestId('essay-text');
    expect(text.props.children).toBe('A warm letter about bending.');
    expect(mockEssay).toHaveBeenCalledTimes(1);
    expect(mockEssay).toHaveBeenCalledWith(4, {
      priceAcknowledged: true,
      disclosedRoute: 'app_provider',
    });
    expect(onEssayLoaded).toHaveBeenCalledTimes(1);
  });

  it('renders a cached essay without calling the API', async () => {
    const { getByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'Already here.' })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await waitFor(() => expect(getByTestId('essay-text').props.children).toBe('Already here.'));
    expect(mockEssay).not.toHaveBeenCalled();
    expect(mockUsage).not.toHaveBeenCalled();
  });

  it('shows the kind and the anchored passage as a pulled quote', () => {
    const { getByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'x', anchor_text: 'the willow' })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    expect(getByTestId('essay-quote').props.children.join('')).toContain('the willow');
  });

  it('dismisses via the scrim and the close control', () => {
    const onClose = jest.fn();
    const { getByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'x' })}
        onClose={onClose}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    fireEvent.press(getByTestId('essay-scrim'));
    fireEvent.press(getByTestId('essay-close'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('treats a blank fetched essay as a failure, offering retry instead of an empty body', async () => {
    mockEssay.mockResolvedValue(note({ id: 4, essay: '' }));
    const onEssayLoaded = jest.fn();
    const { findByTestId, queryByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={onEssayLoaded}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    await findByTestId('essay-retry');
    expect(queryByTestId('essay-text')).toBeNull();
    expect(onEssayLoaded).not.toHaveBeenCalled();
    expect(mockEssay).toHaveBeenCalledTimes(1);
  });

  /**
   * Pre-existing guard, previously unpinned: ``useEssay`` drops a letter that
   * resolves after the modal closed. The drop itself is harmless -- the route is
   * idempotent and the next open returns the cached essay -- but applying it
   * would call ``onEssayLoaded``, which is ``setOpenNote`` in JournalEntryScreen,
   * and would spring a journal surface back open that the writer had closed.
   * The assertion is therefore on the callback, not on an absence of rendering:
   * a modal that never mounted would satisfy the latter vacuously.
   */
  it('drops a letter that resolves after the modal closed instead of reopening it', async () => {
    let answer: (_n: Marginalia) => void = () => undefined;
    mockEssay.mockReturnValue(
      new Promise<Marginalia>((resolve) => {
        answer = resolve;
      }),
    );
    const onEssayLoaded = jest.fn();
    const { getByTestId, findByTestId, rerender } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={onEssayLoaded}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    // The ask really is in flight against an open modal, so the drop below is
    // the guard working rather than nothing having happened.
    expect(mockEssay).toHaveBeenCalledTimes(1);
    expect(getByTestId('essay-loading')).toBeTruthy();

    rerender(
      <ResonanceEssayModal
        note={null}
        onClose={jest.fn()}
        onEssayLoaded={onEssayLoaded}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => {
      answer(note({ id: 4, essay: 'A letter that arrived too late.' }));
    });

    // Reopening the note is the parent's to do, and only it can: the first test
    // above proves this same resolution calls onEssayLoaded while still open.
    expect(onEssayLoaded).not.toHaveBeenCalled();
  });

  it('shows a friendly error; retry returns to the offer, and asking again refetches', async () => {
    mockEssay
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(note({ id: 4, essay: 'Recovered essay.' }));
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    const retry = await findByTestId('essay-retry');
    await act(async () => {
      fireEvent.press(retry);
    });
    // Back at the price, never an automatic second ask.
    expect(mockEssay).toHaveBeenCalledTimes(1);
    await askForTheLetter(findByTestId);
    expect((await findByTestId('essay-text')).props.children).toBe('Recovered essay.');
    expect(mockEssay).toHaveBeenCalledTimes(2);
  });
});

/**
 * Reopening a note the server answered without a letter.
 *
 * The server deliberately leaves ``essay`` NULL when a completion is refused as
 * not-a-letter, so the writer can ask again. That contract is what made the
 * modal re-ask on *every* reopen (#2435). The guard below has to stop the
 * automatic ask without taking the deliberate one away.
 *
 * The copy asserted here is hand-written rather than imported: a test that
 * reads the same constant the screen renders proves only that a string equals
 * itself. Every assertion counts calls to ``resonance.essay`` explicitly, and
 * checks the reopened modal really is on screen showing the note — so a build
 * that simply never reopened it could not pass by issuing no request.
 */
describe('ResonanceEssayModal reopened after a letter that never arrived', () => {
  /** Hand-written copy of the blank-essay sentence the screen renders. */
  const BLANK_COPY = "This note's essay isn't ready yet.";
  /** A rejection whose message is passed through verbatim by ``formatApiError``. */
  const FAILURE_COPY = 'The provider never answered.';

  /** Close the modal, then open the same note again — a fresh object with the
   *  same id, which is what a refreshed marginalia list hands the screen. */
  async function reopen(
    rerender: (_ui: React.ReactElement) => void,
    reopened: Marginalia,
  ): Promise<void> {
    rerender(
      <ResonanceEssayModal
        note={null}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    rerender(
      <ResonanceEssayModal
        note={reopened}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    // Flush any effect-scheduled promise, so a re-ask would be counted below.
    await act(async () => {});
  }

  it('does not re-ask for a note whose letter came back blank, and still says so', async () => {
    mockEssay.mockResolvedValue(note({ id: 4, essay: '' }));
    const { findByTestId, getByTestId, getByText, queryByTestId, rerender } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    await findByTestId('essay-retry');

    await reopen(rerender, note({ id: 4 }));

    expect(mockEssay).toHaveBeenCalledTimes(1);
    // Not vacuous: the modal really is open on that note, showing the message
    // and the retry affordance rather than an empty card.
    expect(getByTestId('essay-quote').props.children.join('')).toContain('willow');
    expect(getByText(BLANK_COPY)).toBeTruthy();
    expect(getByTestId('essay-retry')).toBeTruthy();
    expect(queryByTestId('essay-text')).toBeNull();
    expect(queryByTestId('essay-loading')).toBeNull();
  });

  it('does not re-ask for a note whose request failed, and still shows the error', async () => {
    mockEssay.mockRejectedValue(new Error(FAILURE_COPY));
    const { findByTestId, getByTestId, getByText, queryByTestId, rerender } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    await findByTestId('essay-retry');

    await reopen(rerender, note({ id: 4 }));

    expect(mockEssay).toHaveBeenCalledTimes(1);
    expect(getByTestId('essay-quote').props.children.join('')).toContain('willow');
    expect(getByText(FAILURE_COPY)).toBeTruthy();
    expect(getByTestId('essay-retry')).toBeTruthy();
    expect(queryByTestId('essay-loading')).toBeNull();
  });

  it('still lets the writer ask again on purpose after a reopen', async () => {
    mockEssay
      .mockResolvedValueOnce(note({ id: 4, essay: '' }))
      .mockResolvedValueOnce(note({ id: 4, essay: 'The letter, on the second ask.' }));
    const { findByTestId, rerender } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    await findByTestId('essay-retry');

    await reopen(rerender, note({ id: 4 }));
    await act(async () => {
      fireEvent.press(await findByTestId('essay-retry'));
    });
    await askForTheLetter(findByTestId);

    expect(mockEssay).toHaveBeenCalledTimes(2);
    expect((await findByTestId('essay-text')).props.children).toBe(
      'The letter, on the second ask.',
    );
  });

  it('offers the letter for a different note that has never been opened', async () => {
    mockEssay
      .mockResolvedValueOnce(note({ id: 4, essay: '' }))
      .mockResolvedValueOnce(note({ id: 9, essay: 'A letter for the other note.' }));
    const { findByTestId, rerender } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    await findByTestId('essay-retry');

    await reopen(rerender, note({ id: 9, anchor_text: 'the river' }));
    expect(mockEssay).toHaveBeenCalledTimes(1);
    await askForTheLetter(findByTestId);

    expect(mockEssay).toHaveBeenCalledTimes(2);
    expect(mockEssay).toHaveBeenLastCalledWith(9, {
      priceAcknowledged: true,
      disclosedRoute: 'app_provider',
    });
    expect((await findByTestId('essay-text')).props.children).toBe('A letter for the other note.');
  });

  it('does not re-ask when the writer closed the modal while the ask was in flight', async () => {
    let answer: (_n: Marginalia) => void = () => undefined;
    mockEssay.mockReturnValue(
      new Promise<Marginalia>((resolve) => {
        answer = resolve;
      }),
    );
    const { findByTestId, getByTestId, getByText, queryByTestId, rerender } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    expect(getByTestId('essay-loading')).toBeTruthy();

    // The writer closes the modal before the answer arrives; the ask still
    // lands, and produces no letter.
    rerender(
      <ResonanceEssayModal
        note={null}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => {
      answer(note({ id: 4, essay: '' }));
    });

    rerender(
      <ResonanceEssayModal
        note={note({ id: 4 })}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => {});

    expect(mockEssay).toHaveBeenCalledTimes(1);
    expect(getByText(BLANK_COPY)).toBeTruthy();
    expect(queryByTestId('essay-loading')).toBeNull();
  });

  it('offers a note carrying a blank cached essay instead of drawing an empty body', async () => {
    mockEssay.mockResolvedValue(note({ id: 4, essay: 'The letter that was missing.' }));
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note({ id: 4, essay: '' })}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);

    expect((await findByTestId('essay-text')).props.children).toBe('The letter that was missing.');
    expect(mockEssay).toHaveBeenCalledTimes(1);
  });

  it('offers again on a fresh mount, because a refusal is transient', async () => {
    mockEssay.mockResolvedValue(note({ id: 4, essay: '' }));
    const first = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(first.findByTestId);
    await first.findByTestId('essay-retry');
    first.unmount();

    const second = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(second.findByTestId);
    await second.findByTestId('essay-retry');

    // The memory dies with the screen: leaving the journal and coming back is
    // the writer asking again, which the server's do-not-cache contract allows.
    expect(mockEssay).toHaveBeenCalledTimes(2);
  });
});

/**
 * A note's first letter is a charged depth (#623), so it is offered with its
 * price on it and only an explicit ask spends. Copy is hand-written here, not
 * imported, for the reason given above.
 */
describe('ResonanceEssayModal offers a first letter at its price', () => {
  it('opens a cached letter from a mounted-but-closed modal with no offer and no wallet read', async () => {
    const { getByTestId, queryByTestId, rerender } = render(
      <ResonanceEssayModal note={null} onClose={jest.fn()} hasOwnKey onOpenSettings={jest.fn()} />,
    );
    rerender(
      <ResonanceEssayModal
        note={note({ essay: 'Kept.' })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    expect(queryByTestId('essay-offer')).toBeNull();
    await act(async () => {});
    expect(getByTestId('essay-text').props.children).toBe('Kept.');
    expect(mockUsage).not.toHaveBeenCalled();
    expect(mockEssay).not.toHaveBeenCalled();
  });

  it('does not call resonance.essay on open', async () => {
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await findByTestId('essay-offer');
    await act(async () => {});
    expect(mockEssay).not.toHaveBeenCalled();
  });

  it('requires a key even when monthly credits remain', async () => {
    mockUsage.mockResolvedValue(usage(20, 12));
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey={false}
        onOpenSettings={jest.fn()}
      />,
    );
    await waitFor(async () =>
      expect((await findByTestId('essay-ask-cost')).props.children).toBe(
        'This needs your own API key. Add one in Settings to ask for this letter.',
      ),
    );
  });

  it('requires a key even when offerings remain', async () => {
    mockUsage.mockResolvedValue(usage(20, 0, 3));
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey={false}
        onOpenSettings={jest.fn()}
      />,
    );
    await waitFor(async () =>
      expect((await findByTestId('essay-ask-cost')).props.children).toBe(
        'This needs your own API key. Add one in Settings to ask for this letter.',
      ),
    );
  });

  it('says the writer’s own key pays after checking the app-provider route', async () => {
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await waitFor(async () =>
      expect((await findByTestId('essay-ask-cost')).props.children).toBe(
        'Your own API key pays for this letter. Nothing is drawn from your BotMason messages.',
      ),
    );
    expect(mockUsage).toHaveBeenCalledTimes(1);
  });

  it('closes on "Not now" without asking', async () => {
    const onClose = jest.fn();
    const { findByTestId } = render(
      <ResonanceEssayModal note={note()} onClose={onClose} hasOwnKey onOpenSettings={jest.fn()} />,
    );
    await act(async () => {
      fireEvent.press(await findByTestId('essay-not-now'));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockEssay).not.toHaveBeenCalled();
  });

  it('gives both arms a button role and a spoken label', async () => {
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    const ask = await findByTestId('essay-ask');
    const notNow = await findByTestId('essay-not-now');
    expect(ask.props.accessibilityRole).toBe('button');
    expect(ask.props.accessibilityLabel).toBe('Ask for the letter for this note');
    expect(notNow.props.accessibilityRole).toBe('button');
    expect(notNow.props.accessibilityLabel).toBe('Not now — do not write this letter');
  });

  it.each([
    ['insufficient_offerings', 'funding_required'],
    ['llm_key_required', 'key_required'],
  ])(
    'hands a 402 %s to onFundingRequired instead of rendering an error',
    async (detail, outcome) => {
      mockEssay.mockRejectedValue(new ApiError(402, detail));
      const onFundingRequired = jest.fn();
      const { findByTestId, queryByTestId } = render(
        <ResonanceEssayModal
          note={note()}
          onClose={jest.fn()}
          onFundingRequired={onFundingRequired}
          hasOwnKey
          onOpenSettings={jest.fn()}
        />,
      );
      await askForTheLetter(findByTestId);

      expect(onFundingRequired).toHaveBeenCalledWith(outcome);
      expect(queryByTestId('essay-retry')).toBeNull();
      expect(await findByTestId('essay-offer')).toBeTruthy();
    },
  );
});

/**
 * The generation guardrails (#623) answer a letter with a 429 the writer can
 * act on: wait for the letter already being written, or come back after
 * midnight UTC. Neither is a refill, and the daily one cannot succeed before
 * midnight, so it offers no "try again". The copy is hand-written here for the
 * same reason as above.
 */
describe('ResonanceEssayModal under a generation guardrail', () => {
  const BUSY_COPY =
    'BotMason is already writing for you, and nothing was charged for this request. Ask again once that finishes.';
  const DAILY_COPY =
    "You've hit today's limit for new readings and letters, and nothing was charged. A fresh day's worth opens at midnight UTC — that's evening in the Americas.";

  it('announces the in-progress refusal and still lets the writer ask again', async () => {
    mockEssay.mockRejectedValue(new ApiError(429, 'generation_in_progress'));
    const onFundingRequired = jest.fn();
    const { findByTestId, getByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onFundingRequired={onFundingRequired}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);

    const message = await findByTestId('essay-error');
    expect(message.props.children).toBe(BUSY_COPY);
    expect(message.props.accessibilityLiveRegion).toBe('polite');
    expect(message.props.accessibilityRole).toBe('alert');
    expect(getByTestId('essay-retry')).toBeTruthy();
    expect(onFundingRequired).not.toHaveBeenCalled();
  });

  it('announces the daily refusal and offers no retry that cannot succeed', async () => {
    mockEssay.mockRejectedValue(new ApiError(429, 'daily_generation_limit_reached'));
    const onFundingRequired = jest.fn();
    const { findByTestId, queryByTestId, queryByText } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onFundingRequired={onFundingRequired}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);

    const message = await findByTestId('essay-error');
    expect(message.props.children).toBe(DAILY_COPY);
    expect(message.props.accessibilityLiveRegion).toBe('polite');
    expect(message.props.accessibilityRole).toBe('alert');
    expect(queryByTestId('essay-retry')).toBeNull();
    expect(queryByText(/try again/i)).toBeNull();
    expect(queryByTestId('essay-offer')).toBeNull();
    expect(onFundingRequired).not.toHaveBeenCalled();
  });

  it('says a revoked entitlement plainly and offers no retry that cannot succeed', async () => {
    mockEssay.mockRejectedValue(new ApiError(403, 'ai_access_revoked'));
    const onFundingRequired = jest.fn();
    const { findByTestId, queryByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onFundingRequired={onFundingRequired}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);

    const message = await findByTestId('essay-error');
    expect(message.props.children).toMatch(/APTITUDE membership is no longer active/u);
    expect(message.props.children).toMatch(/Nothing was charged/u);
    expect(queryByTestId('essay-retry')).toBeNull();
    expect(onFundingRequired).not.toHaveBeenCalled();
  });

  it('keeps the daily refusal without a retry when the note is reopened', async () => {
    mockEssay.mockRejectedValue(new ApiError(429, 'daily_generation_limit_reached'));
    const { findByTestId, getByTestId, queryByTestId, rerender } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);
    await findByTestId('essay-error');

    rerender(
      <ResonanceEssayModal note={null} onClose={jest.fn()} hasOwnKey onOpenSettings={jest.fn()} />,
    );
    rerender(
      <ResonanceEssayModal
        note={note({ id: 4 })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );

    expect(getByTestId('essay-error').props.children).toBe(DAILY_COPY);
    expect(queryByTestId('essay-retry')).toBeNull();
    expect(mockEssay).toHaveBeenCalledTimes(1);
  });
});

describe('ResonanceEssayModal letter source (#3062)', () => {
  it('labels a freshly written letter with the source the server recorded', async () => {
    mockEssay.mockResolvedValue(
      note({ id: 4, essay: 'A provider letter.', essay_source: 'app_provider' }),
    );
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);

    expect((await findByTestId('essay-source')).props.children).toBe("From the app's AI provider");
  });

  it('labels a cached demo letter as a demo', async () => {
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'Canned.', essay_source: 'demo' })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );

    expect((await findByTestId('essay-source')).props.children).toMatch(/^Demo/);
  });

  it('uses the letter source even when the original note has a different provider and model', async () => {
    const { findByTestId, queryByText } = render(
      <ResonanceEssayModal
        note={note({
          source: 'app_provider',
          source_provider: 'openai',
          source_model: 'note-only-model',
          receipt_version: 1,
          essay: 'The letter.',
          essay_source: 'creek_vault',
        })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    expect((await findByTestId('essay-source')).props.children).toBe('From your Corpus');
    expect(queryByText('Reported model: note-only-model')).toBeNull();
  });

  it("names the writer's own key on a reopened letter their vault wrote with it", async () => {
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note({
          source: 'creek_vault',
          essay: 'The letter.',
          essay_source: 'creek_vault',
          essay_own_key: 'openai',
        })}
        onClose={jest.fn()}
        hasOwnKey={false}
        onOpenSettings={jest.fn()}
      />,
    );
    expect((await findByTestId('essay-source')).props.children).toBe(
      'From your Corpus, written with your own OpenAI key',
    );
  });

  it('says the source was not recorded for a letter written before receipts', async () => {
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'Older letter.' })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );

    expect((await findByTestId('essay-source')).props.children).toBe('Source not recorded');
  });
});

const LETTER_RELATED = {
  praxis: [
    {
      title: 'Rest before the collapse',
      praxis_type: 'practice' as const,
      status: 'active' as const,
      excerpt: 'Lie down at the first sign.',
    },
  ],
  eddies: [],
  threads: [{ id: 'thread-1', title: 'Leaving the firm', status: 'active' as const }],
};

describe('a letter in the writer’s own voice, with their own pages beside it (#3778)', () => {
  it('says quietly that a cached own-voice letter is in their voice, under the letter', async () => {
    const { findByTestId, getByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'Your letter.', essay_source: 'creek_vault', essay_voice: 'owner' })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );

    const line = await findByTestId('essay-voice');
    expect(line.props.children).toBe('In your own voice');
    expect(line.props.accessibilityLabel).toBe(
      'This letter is written in your own voice, drawn from your own writing.',
    );
    expect(StyleSheet.flatten(line.props.style).color).toBe(colors.paper.inkSoft);
    expect(getByTestId('essay-text')).toBeTruthy();
  });

  it.each([
    ['higher_self', 'higher_self' as const],
    ['unrecorded', null],
  ])('claims nothing for a %s letter', async (_label, voice) => {
    const { findByTestId, queryByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'A letter.', essay_voice: voice })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );

    await findByTestId('essay-text');
    expect(queryByTestId('essay-voice')).toBeNull();
  });

  it('shows the collapsed related panel under a letter that names pages', async () => {
    const { findByTestId, getByText, queryByText } = render(
      <ResonanceEssayModal
        note={note({ essay: 'Your letter.', essay_related: LETTER_RELATED })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );

    const toggle = await findByTestId('from-your-creek-toggle');
    expect(queryByText('Leaving the firm')).toBeNull();
    fireEvent.press(toggle);
    expect(getByText('Rest before the collapse')).toBeTruthy();
    expect(getByText('Leaving the firm')).toBeTruthy();
  });

  it('shows no panel for a letter that names none', async () => {
    const { findByTestId, queryByTestId } = render(
      <ResonanceEssayModal
        note={note({ essay: 'A letter.', essay_related: { praxis: [], eddies: [], threads: [] } })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );

    await findByTestId('essay-text');
    expect(queryByTestId('from-your-creek')).toBeNull();
  });

  it('carries the voice and pages of a letter that just arrived', async () => {
    mockEssay.mockResolvedValue(
      note({
        essay: 'Fresh letter.',
        essay_source: 'creek_vault',
        essay_voice: 'owner',
        essay_related: LETTER_RELATED,
      }),
    );
    const { findByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await askForTheLetter(findByTestId);

    expect((await findByTestId('essay-voice')).props.children).toBe('In your own voice');
    expect(await findByTestId('from-your-creek')).toBeTruthy();
  });
});

describe('keyless letter remedy (#3262)', () => {
  it('offers Settings directly instead of a credit price or a chargeable ask', async () => {
    const onOpenSettings = jest.fn();
    const { getByTestId, getByRole, queryByTestId } = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey={false}
        onOpenSettings={onOpenSettings}
      />,
    );
    await waitFor(() =>
      expect(getByTestId('essay-ask-cost')).toHaveTextContent(/^This needs your own API key/u),
    );
    expect(queryByTestId('essay-ask')).toBeNull();
    fireEvent.press(getByRole('button', { name: 'Open Settings to add your own API key' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(mockEssay).not.toHaveBeenCalled();
    expect(mockUsage).toHaveBeenCalledTimes(1);
  });
});

describe('vault-bound first letters use the actual server boundary (#3262/#3346)', () => {
  it.each([false, true])(
    'requires an explicit wallet-priced ask even with an own key, key=%s',
    async (hasOwnKey) => {
      mockUsage.mockResolvedValue({ ...usage(20, 12), resonance_route: 'vault_bound' });
      mockEssay.mockResolvedValue(note({ essay: 'A letter written by the vault.' }));
      const onOpenSettings = jest.fn();
      const { findByTestId, queryByTestId } = render(
        <ResonanceEssayModal
          note={note()}
          onClose={jest.fn()}
          hasOwnKey={hasOwnKey}
          onOpenSettings={onOpenSettings}
        />,
      );
      await waitFor(async () =>
        expect((await findByTestId('essay-ask-cost')).props.children).toBe(
          'This letter spends one of your 20 BotMason messages for the month.',
        ),
      );
      expect(queryByTestId('essay-open-settings')).toBeNull();
      expect(mockEssay).not.toHaveBeenCalled();
      await askForTheLetter(findByTestId);
      expect((await findByTestId('essay-text')).props.children).toBe(
        'A letter written by the vault.',
      );
      expect(mockEssay).toHaveBeenCalledTimes(1);
      expect(mockEssay).toHaveBeenCalledWith(4, {
        priceAcknowledged: true,
        disclosedRoute: 'vault_bound',
      });
      expect(onOpenSettings).not.toHaveBeenCalled();
    },
  );
});

describe('a letter is asked for on the route its price was disclosed for (#3385)', () => {
  it('offers the new price again, charging nothing, when the route changed before the ask', async () => {
    mockUsage
      .mockResolvedValueOnce(usage(20, 12))
      .mockResolvedValueOnce({ ...usage(20, 12), resonance_route: 'vault_bound' });
    mockEssay
      .mockRejectedValueOnce(new ApiError(409, 'essay_price_unacknowledged'))
      .mockResolvedValueOnce(note({ id: 4, essay: 'A letter written by the vault.' }));
    const onFundingRequired = jest.fn();
    const view = render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
        onFundingRequired={onFundingRequired}
      />,
    );
    await waitFor(() =>
      expect(view.getByTestId('essay-ask-cost')).toHaveTextContent(/Your own API key pays/u),
    );
    expect(view.queryByTestId('essay-payer-changed')).toBeNull();

    await askForTheLetter(view.findByTestId);

    expect(await view.findByTestId('essay-payer-changed')).toBeTruthy();
    await waitFor(() =>
      expect(view.getByTestId('essay-ask-cost')).toHaveTextContent(/This letter spends one/u),
    );
    expect(view.queryByTestId('essay-error')).toBeNull();
    expect(onFundingRequired).not.toHaveBeenCalled();
    expect(mockEssay).toHaveBeenCalledTimes(1);
    expect(mockEssay).toHaveBeenLastCalledWith(4, {
      priceAcknowledged: true,
      disclosedRoute: 'app_provider',
    });

    await askForTheLetter(view.findByTestId);

    expect((await view.findByTestId('essay-text')).props.children).toBe(
      'A letter written by the vault.',
    );
    expect(mockEssay).toHaveBeenCalledTimes(2);
    expect(mockEssay).toHaveBeenLastCalledWith(4, {
      priceAcknowledged: true,
      disclosedRoute: 'vault_bound',
    });
  });
});

describe('letter payment scope follows the authenticated owner (#3262)', () => {
  it('does not publish A route under B while B route is still pending', async () => {
    let release = (_value: UsageResponse): void => undefined;
    mockUsage
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      )
      .mockReturnValue(new Promise(() => undefined));
    const currentNote = note();
    const view = render(
      <ResonanceEssayModal
        note={currentNote}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    setActiveUser(2);
    mockAuthState.token = 'test.eyJzdWIiOiIyIiwiZXhwIjo0MTAyNDQ0ODAwfQ.test';
    view.rerender(
      <ResonanceEssayModal
        note={currentNote}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => {
      release(usage(20, 12));
    });
    expect(mockUsage).toHaveBeenCalledTimes(2);
    expect(view.queryByTestId('essay-ask')).toBeNull();
    expect(view.queryByTestId('essay-open-settings')).toBeNull();
    expect(view.getByTestId('essay-ask-cost')).not.toHaveTextContent(/own API key pays/u);
    expect(mockEssay).not.toHaveBeenCalled();
  });
  it('rejects a captured A Ask handler after B replaces the mounted session', async () => {
    const currentNote = note();
    const view = render(
      <ResonanceEssayModal
        note={currentNote}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await view.findByTestId('essay-ask');
    const staleAsk = view
      .UNSAFE_getAllByType(TouchableOpacity)
      .find((button) => button.props.testID === 'essay-ask')?.props.onPress as () => void;
    expect(typeof staleAsk).toBe('function');
    setActiveUser(2);
    mockAuthState.token = 'test.eyJzdWIiOiIyIiwiZXhwIjo0MTAyNDQ0ODAwfQ.test';
    view.rerender(
      <ResonanceEssayModal
        note={currentNote}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => {
      staleAsk();
    });
    expect(mockEssay).not.toHaveBeenCalled();
  });
});

describe('letter price reads belong to the admitted credential', () => {
  it('does not read a price while namespace and rendered credential disagree', async () => {
    setActiveUser(2);
    render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => undefined);
    expect(mockUsage).not.toHaveBeenCalled();
  });
  it('passes the admitted credential explicitly to the usage request', async () => {
    render(
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => undefined);
    expect(mockUsage).toHaveBeenCalledWith('test.eyJzdWIiOiIxIiwiZXhwIjo0MTAyNDQ0ODAwfQ.test');
  });
});

describe("a vault care escalation answers the ask with the server's reviewed care (#3380)", () => {
  /** The care surface exactly as the server sends it; the modal must author none of it. */
  const CARE = {
    title: 'Server care title',
    message: 'Server care message, reviewed and sent as-is.',
    resources: [
      {
        kind: 'hotline' as const,
        name: 'Server hotline name',
        contact: 'Server hotline contact',
        what_it_is: 'Server hotline description.',
      },
      {
        kind: 'human' as const,
        name: 'Server human name',
        contact: 'Server human contact',
        what_it_is: 'Server human description.',
      },
    ],
  };
  const BLANK_COPY = "This note's essay isn't ready yet.";

  function escalated(): Promise<Marginalia> {
    return Promise.resolve({ ...note({ id: 4 }), care: CARE } as Marginalia);
  }

  function modal(onEssayLoaded = jest.fn()) {
    return (
      <ResonanceEssayModal
        note={note()}
        onClose={jest.fn()}
        onEssayLoaded={onEssayLoaded}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />
    );
  }

  it('shows the care card with every server field instead of a blank-letter error', async () => {
    mockEssay.mockImplementation(escalated);
    const onEssayLoaded = jest.fn();
    const { findByTestId, getByText, queryByTestId, queryByText } = render(modal(onEssayLoaded));

    await askForTheLetter(findByTestId);

    await findByTestId('care-support-card');
    expect(getByText(CARE.title)).toBeTruthy();
    expect(getByText(CARE.message)).toBeTruthy();
    for (const resource of CARE.resources) {
      expect(getByText(new RegExp(resource.name, 'u'))).toBeTruthy();
    }
    expect(queryByText(BLANK_COPY)).toBeNull();
    expect(queryByTestId('essay-error')).toBeNull();
    expect(queryByTestId('essay-retry')).toBeNull();
    expect(queryByTestId('essay-text')).toBeNull();
    expect(onEssayLoaded).not.toHaveBeenCalled();
    expect(mockEssay).toHaveBeenCalledTimes(1);
  });

  it('seats the care flush in the letter card, which already supplies the gutter (#3480)', async () => {
    mockEssay.mockImplementation(escalated);
    const { findByTestId } = render(modal());
    await askForTheLetter(findByTestId);

    const card = await findByTestId('care-support-card');
    const { margin, marginHorizontal } = StyleSheet.flatten(card.props.style);
    expect({ margin, marginHorizontal }).toEqual({ margin: 0, marginHorizontal: 0 });
  });

  it('gives the quoted passage’s room to the care, and to nothing else (#3480)', async () => {
    mockEssay.mockImplementation(escalated);
    const { findByTestId, getByTestId, queryByTestId } = render(modal());
    expect(getByTestId('essay-quote')).toBeTruthy();
    await askForTheLetter(findByTestId);

    await findByTestId('care-support-card');
    expect(queryByTestId('essay-quote')).toBeNull();
    expect(getByTestId('essay-close')).toBeTruthy();
  });

  it('keeps showing the care on a reopen, without asking again', async () => {
    mockEssay.mockImplementation(escalated);
    const { findByTestId, getByTestId, rerender } = render(modal());
    await askForTheLetter(findByTestId);
    await findByTestId('care-support-card');

    rerender(
      <ResonanceEssayModal note={null} onClose={jest.fn()} hasOwnKey onOpenSettings={jest.fn()} />,
    );
    rerender(
      <ResonanceEssayModal
        note={note({ id: 4 })}
        onClose={jest.fn()}
        hasOwnKey
        onOpenSettings={jest.fn()}
      />,
    );
    await act(async () => {});

    expect(getByTestId('care-support-card')).toBeTruthy();
    expect(mockEssay).toHaveBeenCalledTimes(1);
  });

  it('still treats a blank answer with no care as the retryable blank-letter state', async () => {
    mockEssay.mockResolvedValue({ ...note({ id: 4, essay: '' }), care: null } as Marginalia);
    const { findByTestId, getByText, queryByTestId } = render(modal());

    await askForTheLetter(findByTestId);

    await findByTestId('essay-retry');
    expect(getByText(BLANK_COPY)).toBeTruthy();
    expect(queryByTestId('care-support-card')).toBeNull();
  });
});
