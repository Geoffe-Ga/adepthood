/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import type { Invitation } from '@/api';
import { setActiveUser } from '@/storage/userScope';

let mockToken = 'account-a';
jest.mock('@/context/AuthContext', () => ({ useAuth: () => ({ token: mockToken }) }));

type RealUseState = (_initial: unknown) => [unknown, (_next: unknown) => void];

// When armed, record every state dispatch so the unmount guard test can assert
// that no dispatch reaches the hook after it has been torn down — the one signal
// React 18 leaves observable (a post-unmount setState is otherwise a silent no-op).
let mockUnmountTrackingArmed = false;
const mockPostUnmountDispatches: unknown[] = [];

function mockWrapUseState(realUseState: unknown): (_initial: unknown) => [unknown, unknown] {
  const useStateFn = realUseState as RealUseState;
  return (initial) => {
    const [value, setValue] = useStateFn(initial);
    const trackedSetValue = (next: unknown): void => {
      if (mockUnmountTrackingArmed) mockPostUnmountDispatches.push(next);
      setValue(next);
    };
    return [value, trackedSetValue];
  };
}

jest.mock('react', () => {
  const actual = jest.requireActual('react') as Record<string, unknown>;
  return { ...actual, useState: mockWrapUseState(actual.useState) };
});

const mockList = jest.fn() as jest.MockedFunction<(_token?: string) => Promise<Invitation[]>>;
const mockDismiss = jest.fn() as jest.MockedFunction<
  (_id: number, _token?: string) => Promise<void>
>;

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api') as Record<string, unknown>;
  return {
    ...actual,
    invitations: {
      list: (...a: unknown[]) => (mockList as unknown as (...x: unknown[]) => unknown)(...a),
      dismiss: (...a: unknown[]) => (mockDismiss as unknown as (...x: unknown[]) => unknown)(...a),
    },
  };
});

const { useInvitations } = require('../useInvitations');

function invitation(overrides: Partial<Invitation> = {}): Invitation {
  return {
    id: 1,
    target_type: 'habit',
    target_id: 10,
    kind: 'consistency',
    created_at: '2026-06-24T00:00:00Z',
    ...overrides,
  };
}

beforeEach(() => {
  mockToken = 'account-a';
  setActiveUser(1);
  mockList.mockReset();
  mockDismiss.mockReset();
  mockList.mockResolvedValue([]);
  mockDismiss.mockResolvedValue(undefined);
  mockUnmountTrackingArmed = false;
  mockPostUnmountDispatches.length = 0;
});

describe('useInvitations', () => {
  it('loads one pending invitation on mount', async () => {
    mockList.mockResolvedValue([invitation({ id: 1 })]);
    const { result } = renderHook(() => useInvitations());
    await waitFor(() => expect(result.current.invitations).toHaveLength(1));
    expect(result.current.invitations[0].id).toBe(1);
  });

  it('resolves to empty when list returns nothing (silence)', async () => {
    mockList.mockResolvedValue([]);
    const { result } = renderHook(() => useInvitations());
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1));
    expect(result.current.invitations).toHaveLength(0);
  });

  it('dismiss optimistically removes the item and calls invitations.dismiss once', async () => {
    mockList.mockResolvedValue([invitation({ id: 2 }), invitation({ id: 3 })]);
    let resolveDismiss: () => void = () => {};
    mockDismiss.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveDismiss = resolve;
      }),
    );
    const { result } = renderHook(() => useInvitations());
    await waitFor(() => expect(result.current.invitations).toHaveLength(2));

    act(() => {
      void result.current.dismiss(2);
    });

    expect(result.current.invitations.map((i: Invitation) => i.id)).toEqual([3]);
    expect(mockDismiss).toHaveBeenCalledWith(2, 'account-a');
    expect(mockDismiss).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveDismiss();
    });
    expect(result.current.invitations.map((i: Invitation) => i.id)).toEqual([3]);
  });

  it('dismiss reverts the optimistic removal when the API call rejects', async () => {
    mockList.mockResolvedValue([invitation({ id: 4 }), invitation({ id: 5 })]);
    mockDismiss.mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useInvitations());
    await waitFor(() => expect(result.current.invitations).toHaveLength(2));

    await act(async () => {
      await result.current.dismiss(4).catch(() => undefined);
    });

    expect(result.current.invitations.map((i: Invitation) => i.id)).toEqual([4, 5]);
  });

  it('per-id guard: a second dismiss for the same in-flight id does not double-fire the API', async () => {
    mockList.mockResolvedValue([invitation({ id: 6 }), invitation({ id: 7 })]);
    let resolveDismiss: () => void = () => {};
    mockDismiss.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveDismiss = resolve;
      }),
    );
    const { result } = renderHook(() => useInvitations());
    await waitFor(() => expect(result.current.invitations).toHaveLength(2));

    await act(async () => {
      void result.current.dismiss(6);
      void result.current.dismiss(6);
    });

    expect(mockDismiss).toHaveBeenCalledWith(6, 'account-a');
    expect(mockDismiss).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveDismiss();
    });
  });

  it('unmount guard: a late list resolution dispatches no state update on the dead hook', async () => {
    // A post-unmount setState is a silent no-op in React 18, so asserting on
    // `items` cannot distinguish the guard from its removal. Arm the state-
    // dispatch tracker instead and assert the late resolution reaches no setter.
    let resolveList: (_value: Invitation[]) => void = () => {};
    mockList.mockReturnValue(
      new Promise<Invitation[]>((resolve) => {
        resolveList = resolve;
      }),
    );

    const { result, unmount } = renderHook(() => useInvitations());
    unmount();
    mockUnmountTrackingArmed = true;

    await act(async () => {
      resolveList([invitation({ id: 8 })]);
      await Promise.resolve();
    });

    expect(mockPostUnmountDispatches).toHaveLength(0);
    expect(result.current.invitations).toHaveLength(0);
  });
});

function pendingDismissal() {
  let resolve!: () => void;
  let reject!: (_reason: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('independent invitation declines', () => {
  it.each([true, false])(
    'restores only the failed row (success first: %s)',
    async (successFirst) => {
      mockList.mockResolvedValue([
        invitation({ id: 1 }),
        invitation({ id: 2 }),
        invitation({ id: 3 }),
      ]);
      const failed = pendingDismissal();
      const succeeded = pendingDismissal();
      mockDismiss.mockImplementation((id) => (id === 1 ? failed.promise : succeeded.promise));
      const { result } = renderHook(() => useInvitations());
      await waitFor(() => expect(result.current.invitations).toHaveLength(3));
      let first!: Promise<void>;
      let second!: Promise<void>;
      act(() => {
        first = result.current.dismiss(1).catch(() => undefined);
        second = result.current.dismiss(2);
      });
      await act(async () => {
        if (successFirst) {
          succeeded.resolve();
          await second;
        }
        failed.reject(new Error('offline'));
        await first;
      });
      expect(result.current.invitations.map((item: Invitation) => item.id)).toEqual([1, 3]);
      if (!successFirst)
        await act(async () => {
          succeeded.resolve();
          await second;
        });
      expect(result.current.invitations.map((item: Invitation) => item.id)).toEqual([1, 3]);
    },
  );

  it('does not restore a failed old-account decline into the new account', async () => {
    mockList.mockResolvedValueOnce([invitation({ id: 1 })]);
    const pending = pendingDismissal();
    mockDismiss.mockReturnValueOnce(pending.promise);
    const { result, rerender } = renderHook(() => useInvitations());
    await waitFor(() => expect(result.current.invitations).toHaveLength(1));
    let dismissal!: Promise<void>;
    act(() => {
      dismissal = result.current.dismiss(1).catch(() => undefined);
    });
    mockList.mockResolvedValueOnce([invitation({ id: 9 })]);
    setActiveUser(2);
    mockToken = 'account-b';
    rerender({});
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    await act(async () => {
      pending.reject(new Error('old account offline'));
      await dismissal;
    });
    expect(result.current.invitations.map((item: Invitation) => item.id)).toEqual([9]);
  });
});

it('restores two failed declines in original order even when failures arrive backwards', async () => {
  mockList.mockResolvedValue([invitation({ id: 1 }), invitation({ id: 2 }), invitation({ id: 3 })]);
  const one = pendingDismissal();
  const two = pendingDismissal();
  mockDismiss.mockImplementation((id) => (id === 1 ? one.promise : two.promise));
  const { result } = renderHook(() => useInvitations());
  await waitFor(() => expect(result.current.invitations).toHaveLength(3));
  let first!: Promise<void>;
  let second!: Promise<void>;
  act(() => {
    first = result.current.dismiss(1).catch(() => undefined);
    second = result.current.dismiss(2).catch(() => undefined);
  });
  await act(async () => {
    two.reject(new Error('offline'));
    await second;
  });
  expect(result.current.invitations.map((item: Invitation) => item.id)).toEqual([2, 3]);
  await act(async () => {
    one.reject(new Error('offline'));
    await first;
  });
  expect(result.current.invitations.map((item: Invitation) => item.id)).toEqual([1, 2, 3]);
});

it('ignores a late list from the previous account', async () => {
  let resolve!: (_value: Invitation[]) => void;
  mockList.mockReturnValueOnce(
    new Promise<Invitation[]>((done) => {
      resolve = done;
    }),
  );
  const { result, rerender } = renderHook(() => useInvitations());
  mockList.mockResolvedValueOnce([invitation({ id: 9 })]);
  setActiveUser(2);
  mockToken = 'account-b';
  rerender({});
  await waitFor(() => expect(result.current.invitations[0]?.id).toBe(9));
  await act(async () => {
    resolve([invitation({ id: 1 })]);
  });
  expect(result.current.invitations.map((item: Invitation) => item.id)).toEqual([9]);
});

it('keeps a pending decline absent across same-account token rotation', async () => {
  mockList.mockResolvedValue([invitation({ id: 1 })]);
  const pending = pendingDismissal();
  mockDismiss.mockReturnValueOnce(pending.promise);
  const { result, rerender } = renderHook(() => useInvitations());
  await waitFor(() => expect(result.current.invitations).toHaveLength(1));
  let work!: Promise<void>;
  act(() => {
    work = result.current.dismiss(1);
  });
  mockToken = 'account-a-refreshed';
  rerender({});
  await act(async () => {
    pending.resolve();
    await work;
  });
  expect(mockList).toHaveBeenCalledTimes(1);
  expect(result.current.invitations).toEqual([]);
});

it('reads the list again when an unscoped session changes its token', async () => {
  // A stored token whose subject will not parse leaves no account in scope, so
  // the token is the only owner there is (``invitationOwner``).
  setActiveUser(null);
  mockList.mockResolvedValueOnce([invitation({ id: 1 })]);
  const { result, rerender } = renderHook(() => useInvitations());
  await waitFor(() => expect(result.current.invitations[0]?.id).toBe(1));
  mockList.mockResolvedValueOnce([invitation({ id: 2 })]);
  mockToken = 'unscoped-refreshed';
  rerender({});
  await waitFor(() => expect(result.current.invitations[0]?.id).toBe(2));
  expect(mockList).toHaveBeenCalledTimes(2);
});

it('old-account cleanup cannot unlock the new account pending guard for a reused id', async () => {
  mockList.mockResolvedValue([invitation({ id: 1 })]);
  const oldAnswer = pendingDismissal();
  const newAnswer = pendingDismissal();
  mockDismiss.mockReturnValueOnce(oldAnswer.promise).mockReturnValueOnce(newAnswer.promise);
  const { result, rerender } = renderHook(() => useInvitations());
  await waitFor(() => expect(result.current.invitations).toHaveLength(1));
  let oldWork!: Promise<void>;
  act(() => {
    oldWork = result.current.dismiss(1);
  });
  setActiveUser(2);
  mockToken = 'account-b';
  rerender({});
  await waitFor(() => expect(result.current.invitations).toHaveLength(1));
  let newWork!: Promise<void>;
  act(() => {
    newWork = result.current.dismiss(1);
  });
  await act(async () => {
    oldAnswer.resolve();
    await oldWork;
  });
  await act(async () => {
    await result.current.dismiss(1);
  });
  expect(mockDismiss).toHaveBeenCalledTimes(2);
  expect(result.current.invitations).toEqual([]);
  await act(async () => {
    newAnswer.resolve();
    await newWork;
  });
});

describe('useInvitations refresh (#3142)', () => {
  it('re-reads the list when its refresh key moves, and not otherwise', async () => {
    mockList.mockResolvedValue([invitation({ id: 1 }), invitation({ id: 2 })]);
    const { result, rerender } = renderHook(({ key }: { key: number }) => useInvitations(key), {
      initialProps: { key: 0 },
    });
    await waitFor(() => expect(result.current.invitations).toHaveLength(2));
    expect(mockList).toHaveBeenCalledTimes(1);

    rerender({ key: 0 });
    expect(mockList).toHaveBeenCalledTimes(1);

    // Dismissed elsewhere (the Notification Center): the next read omits it.
    mockList.mockResolvedValue([invitation({ id: 2 })]);
    rerender({ key: 1 });
    await waitFor(() =>
      expect(result.current.invitations.map((i: Invitation) => i.id)).toEqual([2]),
    );
    expect(mockList).toHaveBeenCalledTimes(2);
  });
});
