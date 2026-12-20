import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { act } from '@testing-library/react-native';

import type { DepthPreferences, DepthPreferencesUpdate } from '../../api';

// Mock the entire api module before any store import resolves
jest.mock('../../api', () => ({
  depthPreferences: {
    get: jest.fn(() =>
      Promise.resolve({
        enable_habits: true,
        enable_practices: true,
        enable_course: true,
        enable_sangha: true,
        enable_journal: true,
        enable_prompts: true,
        enable_map: true,
      }),
    ),
    update: jest.fn(() =>
      Promise.resolve({
        enable_habits: true,
        enable_practices: true,
        enable_course: true,
        enable_sangha: true,
        enable_journal: true,
        enable_prompts: true,
        enable_map: true,
      }),
    ),
  },
}));

const mockApi = jest.requireMock('../../api') as {
  depthPreferences: {
    get: jest.Mock<(token?: string) => Promise<DepthPreferences>>;
    update: jest.Mock<
      (partial: DepthPreferencesUpdate, token?: string) => Promise<DepthPreferences>
    >;
  };
};

import { setActiveUser } from '@/storage/userScope';

const ALL_ON = {
  enable_habits: true,
  enable_practices: true,
  enable_course: true,
  enable_sangha: true,
  enable_journal: true,
  enable_prompts: true,
  enable_map: true,
};

describe('useDepthPreferencesStore', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Restore all-on defaults between tests
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    act(() => {
      useDepthPreferencesStore.getState().reset();
    });
  });

  it('initial state is all-on', () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    const state = useDepthPreferencesStore.getState();

    expect(state.enable_habits).toBe(true);
    expect(state.enable_practices).toBe(true);
    expect(state.enable_course).toBe(true);
    expect(state.enable_sangha).toBe(true);
  });

  it('load() stores the returned booleans', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');

    const serverResponse = {
      enable_habits: true,
      enable_practices: false,
      enable_course: true,
      enable_sangha: false,
      enable_journal: true,
      enable_prompts: true,
      enable_map: true,
    };
    mockApi.depthPreferences.get.mockResolvedValueOnce(serverResponse);

    await act(async () => {
      await useDepthPreferencesStore.getState().load('tok');
    });

    const state = useDepthPreferencesStore.getState();
    expect(state.enable_habits).toBe(true);
    expect(state.enable_practices).toBe(false);
    expect(state.enable_course).toBe(true);
    expect(state.enable_sangha).toBe(false);
  });

  it('load() calls depthPreferences.get with the supplied token', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    mockApi.depthPreferences.get.mockResolvedValueOnce(ALL_ON);

    await act(async () => {
      await useDepthPreferencesStore.getState().load('my-token');
    });

    expect(mockApi.depthPreferences.get).toHaveBeenCalledWith('my-token');
  });

  it('update() calls depthPreferences.update with the partial and sets RETURNED full state', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');

    const serverFull = {
      enable_habits: true,
      enable_practices: true,
      enable_course: false,
      enable_sangha: true,
      enable_journal: true,
      enable_prompts: true,
      enable_map: true,
    };
    mockApi.depthPreferences.update.mockResolvedValueOnce(serverFull);

    // Confirm the value is NOT set before promise resolves
    const stateBefore = useDepthPreferencesStore.getState().enable_course;
    expect(stateBefore).toBe(true);

    await act(async () => {
      await useDepthPreferencesStore.getState().update({ enable_course: false }, 'tok');
    });

    expect(mockApi.depthPreferences.update).toHaveBeenCalledWith({ enable_course: false }, 'tok');
    // State comes from the server response, not optimistic pre-set
    const state = useDepthPreferencesStore.getState();
    expect(state.enable_course).toBe(false);
    expect(state.enable_habits).toBe(true);
    expect(state.enable_practices).toBe(true);
    expect(state.enable_sangha).toBe(true);
  });

  it('update() does NOT optimistically pre-set before the promise resolves', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');

    let stateWhileInFlight: boolean | undefined;

    mockApi.depthPreferences.update.mockImplementationOnce(
      () =>
        new Promise<DepthPreferences>((resolve) => {
          // Capture store state BEFORE the promise resolves
          stateWhileInFlight = useDepthPreferencesStore.getState().enable_sangha;
          resolve({ ...ALL_ON, enable_sangha: false });
        }),
    );

    await act(async () => {
      await useDepthPreferencesStore.getState().update({ enable_sangha: false }, 'tok');
    });

    // Still true mid-flight (no optimistic update)
    expect(stateWhileInFlight).toBe(true);
    // Now reflects the server response
    expect(useDepthPreferencesStore.getState().enable_sangha).toBe(false);
  });

  it('load() failure resolves quietly and leaves the flags intact', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');

    mockApi.depthPreferences.get.mockRejectedValueOnce(new Error('network failure'));

    await act(async () => {
      await expect(useDepthPreferencesStore.getState().load('tok')).resolves.toBeUndefined();
    });

    const state = useDepthPreferencesStore.getState();
    // A failed read must not flip a ring — defaults remain all-on.
    expect(state.enable_habits).toBe(true);
    expect(state.enable_practices).toBe(true);
    expect(state.enable_course).toBe(true);
    expect(state.enable_sangha).toBe(true);
  });

  it('update() failure resolves quietly and leaves the flags intact', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');

    mockApi.depthPreferences.update.mockRejectedValueOnce(new Error('server error'));

    await act(async () => {
      await expect(
        useDepthPreferencesStore.getState().update({ enable_habits: false }, 'tok'),
      ).resolves.toBeUndefined();
    });

    // A failed update must not flip a ring.
    expect(useDepthPreferencesStore.getState().enable_habits).toBe(true);
  });

  it('reset() returns state to the all-on defaults', () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');

    act(() => {
      // Manually dirty the state to simulate a prior load
      useDepthPreferencesStore.setState({
        enable_habits: false,
        enable_practices: false,
        enable_course: false,
        enable_sangha: false,
        enable_journal: true,
        enable_prompts: true,
        enable_map: true,
      });
    });

    act(() => {
      useDepthPreferencesStore.getState().reset();
    });

    const state = useDepthPreferencesStore.getState();
    expect(state.enable_habits).toBe(true);
    expect(state.enable_practices).toBe(true);
    expect(state.enable_course).toBe(true);
    expect(state.enable_sangha).toBe(true);
  });

  it('selectors return their slices from state', () => {
    const {
      useDepthPreferencesStore,
      selectEnableHabits,
      selectEnablePractices,
      selectEnableCourse,
      selectEnableSangha,
    } = require('../useDepthPreferencesStore');

    act(() => {
      useDepthPreferencesStore.setState({
        enable_habits: true,
        enable_practices: false,
        enable_course: true,
        enable_sangha: false,
        enable_journal: true,
        enable_prompts: true,
        enable_map: true,
      });
    });

    const state = useDepthPreferencesStore.getState();
    expect(selectEnableHabits(state)).toBe(true);
    expect(selectEnablePractices(state)).toBe(false);
    expect(selectEnableCourse(state)).toBe(true);
    expect(selectEnableSangha(state)).toBe(false);
  });

  it('registers its reset with the shared store registry', () => {
    // Registry lets AuthContext.logout clear every store in one call
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    const { resetAllStores } = require('../registry');

    act(() => {
      useDepthPreferencesStore.setState({ enable_habits: false, enable_sangha: false });
    });
    expect(useDepthPreferencesStore.getState().enable_habits).toBe(false);

    act(() => resetAllStores());

    expect(useDepthPreferencesStore.getState().enable_habits).toBe(true);
    expect(useDepthPreferencesStore.getState().enable_sangha).toBe(true);
  });
});

function deferredPreferences() {
  let resolve!: (_value: DepthPreferences) => void;
  const promise = new Promise<DepthPreferences>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('preference response ownership', () => {
  beforeEach(() => {
    setActiveUser(1);
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    useDepthPreferencesStore.getState().reset();
  });

  it.each(['load', 'update'] as const)('ignores %s after reset', async (operation) => {
    const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
    const pending = deferredPreferences();
    if (operation === 'load') mockApi.depthPreferences.get.mockReturnValueOnce(pending.promise);
    else mockApi.depthPreferences.update.mockReturnValueOnce(pending.promise);
    const work =
      operation === 'load' ? store.getState().load('a') : store.getState().update({}, 'a');
    store.getState().reset();
    pending.resolve({ ...ALL_ON, enable_course: false });
    await work;
    expect(store.getState().enable_course).toBe(true);
  });

  it.each(['load', 'update'] as const)('ignores %s from a previous account', async (operation) => {
    const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
    const pending = deferredPreferences();
    if (operation === 'load') mockApi.depthPreferences.get.mockReturnValueOnce(pending.promise);
    else mockApi.depthPreferences.update.mockReturnValueOnce(pending.promise);
    const work =
      operation === 'load' ? store.getState().load('a') : store.getState().update({}, 'a');
    setActiveUser(2);
    pending.resolve({ ...ALL_ON, enable_course: false });
    await work;
    expect(store.getState().enable_course).toBe(true);
  });

  it('keeps a confirmed choice when an earlier GET finishes late', async () => {
    const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
    const pending = deferredPreferences();
    mockApi.depthPreferences.get.mockReturnValueOnce(pending.promise);
    const read = store.getState().load('a');
    mockApi.depthPreferences.update.mockResolvedValueOnce({ ...ALL_ON, enable_course: false });
    await store.getState().update({ enable_course: false }, 'a');
    pending.resolve(ALL_ON);
    await read;
    expect(store.getState().enable_course).toBe(false);
  });

  it('keeps the newer confirmed PATCH when answers arrive backwards', async () => {
    const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
    const pending = deferredPreferences();
    mockApi.depthPreferences.update.mockReturnValueOnce(pending.promise);
    const first = store.getState().update({ enable_course: false }, 'a');
    mockApi.depthPreferences.update.mockResolvedValueOnce(ALL_ON);
    await store.getState().update({ enable_course: true }, 'a');
    pending.resolve({ ...ALL_ON, enable_course: false });
    await first;
    expect(store.getState().enable_course).toBe(true);
  });
});

it('preserves independently confirmed fields when PATCH snapshots arrive backwards', async () => {
  const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
  setActiveUser(1);
  store.getState().reset();
  const pending = deferredPreferences();
  mockApi.depthPreferences.update.mockReturnValueOnce(pending.promise);
  const first = store.getState().update({ enable_course: false }, 'a');
  mockApi.depthPreferences.update.mockResolvedValueOnce({ ...ALL_ON, enable_habits: false });
  await store.getState().update({ enable_habits: false }, 'a');
  pending.resolve({ ...ALL_ON, enable_course: false });
  await first;
  expect(store.getState().enable_course).toBe(false);
  expect(store.getState().enable_habits).toBe(false);
});

it('keeps a PATCH confirmation when a later GET read the field before the write committed', async () => {
  const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
  setActiveUser(1);
  store.getState().reset();
  const pending = deferredPreferences();
  mockApi.depthPreferences.update.mockReturnValueOnce(pending.promise);
  const write = store.getState().update({ enable_habits: false }, 'a');
  mockApi.depthPreferences.get.mockResolvedValueOnce(ALL_ON);
  await store.getState().load('a');
  pending.resolve({ ...ALL_ON, enable_habits: false });
  await write;
  expect(store.getState().enable_habits).toBe(false);
});

it('ignores a GET begun during a write even when its answer arrives after confirmation', async () => {
  const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
  setActiveUser(1);
  store.getState().reset();
  const writeAnswer = deferredPreferences();
  const readAnswer = deferredPreferences();
  mockApi.depthPreferences.update.mockReturnValueOnce(writeAnswer.promise);
  mockApi.depthPreferences.get.mockReturnValueOnce(readAnswer.promise);
  const write = store.getState().update({ enable_course: false }, 'a');
  const read = store.getState().load('a');
  writeAnswer.resolve({ ...ALL_ON, enable_course: false });
  await write;
  readAnswer.resolve(ALL_ON);
  await read;
  expect(store.getState().enable_course).toBe(false);
});

it('keeps a newer GET when two read answers arrive backwards', async () => {
  const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
  setActiveUser(1);
  store.getState().reset();
  const answer = deferredPreferences();
  mockApi.depthPreferences.get.mockReturnValueOnce(answer.promise);
  const earlier = store.getState().load('a');
  mockApi.depthPreferences.get.mockResolvedValueOnce({ ...ALL_ON, enable_course: false });
  await store.getState().load('a');
  answer.resolve(ALL_ON);
  await earlier;
  expect(store.getState().enable_course).toBe(false);
});

it('recovers untouched unknown fields from PATCH when the initial GET failed', async () => {
  const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
  setActiveUser(1);
  store.getState().reset();
  mockApi.depthPreferences.get.mockRejectedValueOnce(new Error('initial read unavailable'));
  await store.getState().load('a');
  mockApi.depthPreferences.update.mockResolvedValueOnce({
    ...ALL_ON,
    enable_habits: false,
    enable_course: false,
  });
  await store.getState().update({ enable_habits: false }, 'a');
  expect(store.getState().enable_habits).toBe(false);
  expect(store.getState().enable_course).toBe(false);
});

it('rejects an old read after account A returns through B even without a store reset', async () => {
  const { useDepthPreferencesStore: store } = require('../useDepthPreferencesStore');
  setActiveUser(1);
  store.getState().reset();
  const pending = deferredPreferences();
  mockApi.depthPreferences.get.mockReturnValueOnce(pending.promise);
  const read = store.getState().load('a');
  setActiveUser(2);
  setActiveUser(1);
  pending.resolve({ ...ALL_ON, enable_habits: false });
  await read;
  expect(store.getState().enable_habits).toBe(true);
});

describe('useDepthPreferencesStore screen flags (#4017)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    act(() => {
      useDepthPreferencesStore.getState().reset();
    });
  });

  it('starts with Journal, Prompts and Map on', () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    const state = useDepthPreferencesStore.getState();

    expect(state.enable_journal).toBe(true);
    expect(state.enable_prompts).toBe(true);
    expect(state.enable_map).toBe(true);
  });

  it('load() stores the screen flags the server returns', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    mockApi.depthPreferences.get.mockResolvedValueOnce({
      ...ALL_ON,
      enable_journal: false,
      enable_map: false,
    });

    await act(async () => {
      await useDepthPreferencesStore.getState().load('tok');
    });

    const state = useDepthPreferencesStore.getState();
    expect(state.enable_journal).toBe(false);
    expect(state.enable_prompts).toBe(true);
    expect(state.enable_map).toBe(false);
  });

  it('update() publishes a confirmed screen flag and leaves the others', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    mockApi.depthPreferences.update.mockResolvedValueOnce({ ...ALL_ON, enable_prompts: false });

    await act(async () => {
      await useDepthPreferencesStore.getState().update({ enable_prompts: false }, 'tok');
    });

    const state = useDepthPreferencesStore.getState();
    expect(state.enable_prompts).toBe(false);
    expect(state.enable_journal).toBe(true);
    expect(state.enable_map).toBe(true);
  });

  it('a refused update (e.g. the last screen) leaves every flag as it was', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    mockApi.depthPreferences.update.mockRejectedValueOnce(new Error('422'));

    await act(async () => {
      await useDepthPreferencesStore.getState().update({ enable_journal: false }, 'tok');
    });

    expect(useDepthPreferencesStore.getState().enable_journal).toBe(true);
  });

  it('reset() turns the screen flags back on', async () => {
    const { useDepthPreferencesStore } = require('../useDepthPreferencesStore');
    mockApi.depthPreferences.update.mockResolvedValueOnce({ ...ALL_ON, enable_map: false });
    await act(async () => {
      await useDepthPreferencesStore.getState().update({ enable_map: false }, 'tok');
    });

    act(() => {
      useDepthPreferencesStore.getState().reset();
    });

    expect(useDepthPreferencesStore.getState().enable_map).toBe(true);
  });

  it('exposes a selector for each screen flag', () => {
    const store = require('../useDepthPreferencesStore');
    const state = { ...ALL_ON, enable_journal: false, enable_prompts: false, enable_map: false };

    expect(store.selectEnableJournal(state)).toBe(false);
    expect(store.selectEnablePrompts(state)).toBe(false);
    expect(store.selectEnableMap(state)).toBe(false);
  });
});
