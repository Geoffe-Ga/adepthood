/* eslint-env jest */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

import PromptHistoryList from '../PromptHistoryList';
import { usePromptHistory } from '../usePromptHistory';

import type { PromptDetail, PromptListResponse } from '@/api';
import { setActiveUser, getActiveUser } from '@/storage/userScope';
import { settle } from '@/testing/asyncSettle';

const ACCOUNT_A = 'x.eyJzdWIiOiIxIiwiZXhwIjo0MDAwMDAwMDAwfQ.y';
const ACCOUNT_B = 'x.eyJzdWIiOiIyIiwiZXhwIjo0MDAwMDAwMDAwfQ.y';
let mockToken = ACCOUNT_A;
jest.mock('@/context/AuthContext', () => ({ useAuth: () => ({ token: mockToken }) }));
beforeEach(() => {
  mockToken = ACCOUNT_A;
  setActiveUser(1);
});
afterEach(() => {
  setActiveUser(null);
});

function answered(week: number, overrides: Partial<PromptDetail> = {}): PromptDetail {
  return {
    week_number: week,
    question: `Question for week ${week}?`,
    has_responded: true,
    response: `What I wrote in week ${week}.`,
    timestamp: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function page(items: PromptDetail[], hasMore = false): PromptListResponse {
  return { items, total: items.length, has_more: hasMore };
}

type Fetch = (
  _params?: { limit?: number; offset?: number },
  _token?: string,
) => Promise<PromptListResponse>;

function mount(fetchHistory: Fetch, visible = true): ReturnType<typeof render> {
  return render(
    <PromptHistoryList
      visible={visible}
      onWrite={jest.fn()}
      fetchHistory={fetchHistory as never}
    />,
  );
}

describe('PromptHistoryList', () => {
  it('requests unanswered past questions and lets the writer begin one', async () => {
    const item = answered(3, { has_responded: false, response: null, timestamp: null });
    const fetchHistory = jest.fn(async () => page([item]));
    const onWrite = jest.fn();
    const view = render(<PromptHistoryList onWrite={onWrite} fetchHistory={fetchHistory} />);
    const write = await view.findByTestId('prompt-history-write-3');
    expect(fetchHistory).toHaveBeenCalledWith(
      { limit: 20, offset: 0, include_unanswered: true },
      ACCOUNT_A,
    );
    expect(view.getByText(item.question)).toBeTruthy();
    expect(view.queryByTestId('prompt-history-response-3')).toBeNull();
    fireEvent.press(write);
    expect(onWrite).toHaveBeenCalledWith(item);
  });

  it('lists every past prompt with the answer the person wrote', async () => {
    const fetchHistory = jest.fn(async () => page([answered(3), answered(2)]));
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-row-3')).toBeTruthy());
    expect(utils.getByText('Question for week 3?')).toBeTruthy();
    expect(utils.getByText('What I wrote in week 3.')).toBeTruthy();
    expect(utils.getByTestId('prompt-history-row-2')).toBeTruthy();
  });

  it('does not fetch until it is opened', () => {
    const fetchHistory = jest.fn(async () => page([]));
    mount(fetchHistory as unknown as Fetch, false);
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it('offers more only while the server says there is more', async () => {
    const fetchHistory = jest.fn(async () => page([answered(3)], false));
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-row-3')).toBeTruthy());
    expect(utils.queryByTestId('prompt-history-more')).toBeNull();
  });

  it('appends the next page at the offset the first page ended on', async () => {
    const fetchHistory = jest.fn(async (params?: { limit?: number; offset?: number }) =>
      (params?.offset ?? 0) === 0 ? page([answered(3)], true) : page([answered(2)], false),
    );
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-more')).toBeTruthy());
    await act(async () => {
      fireEvent.press(utils.getByTestId('prompt-history-more'));
    });
    await waitFor(() => expect(utils.getByTestId('prompt-history-row-2')).toBeTruthy());
    expect(utils.getByTestId('prompt-history-row-3')).toBeTruthy();
    const second = fetchHistory.mock.calls[1];
    if (second === undefined) throw new Error('the second page was never requested');
    expect((second[0] as { offset?: number }).offset).toBe(1);
  });

  it('describes an empty timeline without implying that answers are required', async () => {
    const fetchHistory = jest.fn(async () => page([]));
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-empty')).toBeTruthy());
    expect(utils.getByTestId('prompt-history-empty').props.children).toBe(
      'No past prompts yet. Current prompts appear above.',
    );
  });

  it('reports a load failure instead of showing an empty history', async () => {
    const fetchHistory = jest.fn(async () => {
      throw new Error('history down');
    });
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-error')).toBeTruthy());
    expect(utils.queryByTestId('prompt-history-empty')).toBeNull();
  });

  it('keeps what already loaded, and the retry, when a later page fails', async () => {
    const fetchHistory = jest.fn(async (params?: { limit?: number; offset?: number }) => {
      if ((params?.offset ?? 0) === 0) return page([answered(3)], true);
      throw new Error('history down');
    });
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-more')).toBeTruthy());
    await act(async () => {
      fireEvent.press(utils.getByTestId('prompt-history-more'));
    });
    await waitFor(() => expect(utils.getByTestId('prompt-history-error')).toBeTruthy());
    // A transient failure on page two must not throw away page one, nor the
    // only control that can ask for page two again.
    expect(utils.getByTestId('prompt-history-row-3')).toBeTruthy();
    expect(utils.getByTestId('prompt-history-more')).toBeTruthy();
  });

  it('clears a page failure once a retry succeeds', async () => {
    let failNext = true;
    const fetchHistory = jest.fn(async (params?: { limit?: number; offset?: number }) => {
      if ((params?.offset ?? 0) === 0) return page([answered(3)], true);
      if (failNext) {
        failNext = false;
        throw new Error('history down');
      }
      return page([answered(2)], false);
    });
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-more')).toBeTruthy());
    await act(async () => {
      fireEvent.press(utils.getByTestId('prompt-history-more'));
    });
    await waitFor(() => expect(utils.getByTestId('prompt-history-error')).toBeTruthy());
    await act(async () => {
      fireEvent.press(utils.getByTestId('prompt-history-more'));
    });
    await waitFor(() => expect(utils.getByTestId('prompt-history-row-2')).toBeTruthy());
    expect(utils.queryByTestId('prompt-history-error')).toBeNull();
  });

  it('renders a prompt whose stored response is missing without crashing', async () => {
    const fetchHistory = jest.fn(async () => page([answered(4, { response: null })]));
    const utils = mount(fetchHistory as unknown as Fetch);
    await waitFor(() => expect(utils.getByTestId('prompt-history-row-4')).toBeTruthy());
    expect(utils.queryByTestId('prompt-history-response-4')).toBeNull();
  });
});

it('offers a plain entry from a past question without replacing its stored response', async () => {
  const onWrite = jest.fn();
  const item = answered(3, { default_title: 'An earlier question' });
  const view = render(
    <PromptHistoryList visible onWrite={onWrite} fetchHistory={async () => page([item])} />,
  );
  const write = await view.findByTestId('prompt-history-write-3');
  expect(write.props.accessibilityLabel).toBe(
    'Write about this: start a new entry from the week 3 prompt',
  );
  fireEvent.press(write);
  expect(onWrite).toHaveBeenCalledWith(item);
  expect(view.getByText('What I wrote in week 3.')).toBeTruthy();
});

it('can retry the first page without leaving Prompts', async () => {
  const fetchHistory = jest
    .fn<Fetch>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(page([answered(2)]));
  const view = mount(fetchHistory);
  fireEvent.press(await view.findByTestId('prompt-history-retry'));
  expect(await view.findByTestId('prompt-history-row-2')).toBeTruthy();
});

it('keeps a late history response in its original account when the active owner changes', async () => {
  const previousOwner = getActiveUser();
  let finish!: (_page: PromptListResponse) => void;
  const fetchHistory = jest
    .fn<Fetch>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(page([answered(2, { question: 'The incoming account question' })]));
  setActiveUser(1);
  try {
    const { result, rerender } = renderHook(() => usePromptHistory(true, fetchHistory));
    await act(async () => setActiveUser(2));
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    mockToken = ACCOUNT_B;
    rerender({});
    await waitFor(() =>
      expect(result.current.items[0]?.question).toBe('The incoming account question'),
    );
    await act(async () =>
      finish(page([answered(1, { question: 'The outgoing account question' })])),
    );
    expect(result.current.items.map((item: PromptDetail) => item.question)).toEqual([
      'The incoming account question',
    ]);
  } finally {
    await act(async () => setActiveUser(previousOwner));
  }
});

it('renders historical Markdown as readable text while keeping the original question for writing', async () => {
  const item = answered(3, { question: '**What matters?**', response: '- A *quiet* morning.' });
  const onWrite = jest.fn();
  const view = render(
    <PromptHistoryList visible onWrite={onWrite} fetchHistory={async () => page([item])} />,
  );
  expect(await view.findByText('What matters?')).toBeTruthy();
  expect(view.getByText('A quiet morning.')).toBeTruthy();
  fireEvent.press(view.getByTestId('prompt-history-write-3'));
  expect(onWrite).toHaveBeenCalledWith(item);
});

describe('coming back to a history that stayed mounted (#3489)', () => {
  const PAGE_SIZE = 20;
  const weeks = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => answered(from - i));
  /** Serves limit/offset pages over ``rows``, newest first, as the route does. */
  const serve = (rows: () => PromptDetail[]) =>
    jest.fn<Fetch>(async ({ limit = PAGE_SIZE, offset = 0 } = {}) =>
      page(rows().slice(offset, offset + limit), offset + limit < rows().length),
    );
  const at = (fetchHistory: Fetch, refreshKey: number) => (
    <PromptHistoryList
      onWrite={jest.fn()}
      fetchHistory={fetchHistory as never}
      refreshKey={refreshKey}
    />
  );
  const shown = (view: ReturnType<typeof render>) =>
    view
      .getAllByTestId(/^prompt-history-row-/)
      .map((row) => Number(String(row.props.testID).replace('prompt-history-row-', '')));

  async function openSecondPage(fetchHistory: Fetch) {
    const view = render(at(fetchHistory, 0));
    await settle();
    await act(async () => {
      fireEvent.press(view.getByTestId('prompt-history-more'));
    });
    return view;
  }

  async function comeBack(view: ReturnType<typeof render>, fetchHistory: Fetch) {
    await act(async () => view.rerender(at(fetchHistory, 1)));
  }

  it('keeps every loaded page on screen while it re-reads them in one request', async () => {
    let rows = weeks(23, 23);
    const fetchHistory = serve(() => rows);
    const view = await openSecondPage(fetchHistory);
    expect(shown(view)).toHaveLength(23);

    rows = rows.map((row) => (row.week_number === 1 ? answered(1, { response: 'Edited.' }) : row));
    view.rerender(at(fetchHistory, 1));
    expect(view.getByTestId('prompt-history-row-1')).toBeTruthy();
    expect(view.queryByTestId('prompt-history-loading')).toBeNull();
    await settle();

    expect(fetchHistory).toHaveBeenLastCalledWith(
      { limit: 23, offset: 0, include_unanswered: true },
      ACCOUNT_A,
    );
    expect(fetchHistory).toHaveBeenCalledTimes(3);
    expect(shown(view)).toHaveLength(23);
    expect(view.getByText('Edited.')).toBeTruthy();
  });

  it('keeps the oldest card when a week passed while the writer was away', async () => {
    let rows = weeks(23, 23);
    const fetchHistory = serve(() => rows);
    const view = await openSecondPage(fetchHistory);
    rows = weeks(24, 24);
    await comeBack(view, fetchHistory);
    expect(shown(view)).toEqual(rows.map((row) => row.week_number));
    expect(view.queryByTestId('prompt-history-more')).toBeNull();
  });

  it('drops what the server no longer has once the whole history came back', async () => {
    let rows = weeks(23, 23);
    const fetchHistory = serve(() => rows);
    const view = await openSecondPage(fetchHistory);
    rows = weeks(5, 5);
    await comeBack(view, fetchHistory);
    expect(shown(view)).toEqual([5, 4, 3, 2, 1]);
  });

  it('still offers earlier prompts after a return to the first page alone', async () => {
    const fetchHistory = serve(() => weeks(23, 23));
    const view = render(at(fetchHistory, 0));
    await settle();
    await comeBack(view, fetchHistory);
    expect(shown(view)).toHaveLength(PAGE_SIZE);
    expect(view.getByTestId('prompt-history-more')).toBeTruthy();
  });

  it('keeps the loaded pages, quietly, when the re-read fails', async () => {
    const fetchHistory = serve(() => weeks(23, 23));
    const view = await openSecondPage(fetchHistory);
    fetchHistory.mockRejectedValueOnce(new Error('offline'));
    await comeBack(view, fetchHistory);
    expect(shown(view)).toHaveLength(23);
    expect(view.queryByTestId('prompt-history-error')).toBeNull();
  });

  it('starts over on return when the first page never loaded', async () => {
    const fetchHistory = serve(() => weeks(3, 3));
    fetchHistory.mockRejectedValueOnce(new Error('offline'));
    const view = render(at(fetchHistory, 0));
    await settle();
    expect(view.getByTestId('prompt-history-error')).toBeTruthy();
    await comeBack(view, fetchHistory);
    expect(shown(view)).toEqual([3, 2, 1]);
    expect(view.queryByTestId('prompt-history-error')).toBeNull();
  });

  it('drops a re-read that lands after the account changed', async () => {
    const fetchHistory = serve(() => weeks(3, 3));
    const view = render(at(fetchHistory, 0));
    await settle();
    let finish!: (_page: PromptListResponse) => void;
    fetchHistory.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await comeBack(view, fetchHistory);
    await act(async () => {
      setActiveUser(2);
      mockToken = ACCOUNT_B;
      view.rerender(at(fetchHistory, 1));
    });
    await act(async () => finish(page([answered(9, { question: 'The outgoing question' })])));
    expect(view.queryByText('The outgoing question')).toBeNull();
    expect(shown(view)).toEqual([3, 2, 1]);
  });
});
