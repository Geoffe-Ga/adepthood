import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockUpdate = jest.fn<(partial: Record<string, boolean>, token?: string) => Promise<void>>(
  () => Promise.resolve(),
);

jest.mock('@/store/useDepthPreferencesStore', () => ({
  update: (partial: Record<string, boolean>, token?: string) => mockUpdate(partial, token),
}));

import { completeWelcome } from '../completeWelcome';

import { ALL_SCREENS_ON } from '@/features/Depth/screens';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('completeWelcome (#4017)', () => {
  it('saves all six choices to the account before closing the welcome', async () => {
    const order: string[] = [];
    mockUpdate.mockImplementationOnce(() => {
      order.push('save');
      return Promise.resolve();
    });
    const markSeen = jest.fn(() => order.push('seen'));
    const choices = { ...ALL_SCREENS_ON, enable_journal: false };

    await completeWelcome(choices, 'tok', markSeen);

    expect(mockUpdate).toHaveBeenCalledWith(choices, 'tok');
    expect(order).toEqual(['save', 'seen']);
  });

  it('saves the defaults explicitly when they were accepted unchanged', async () => {
    await completeWelcome(ALL_SCREENS_ON, 'tok', jest.fn());

    expect(mockUpdate).toHaveBeenCalledWith(ALL_SCREENS_ON, 'tok');
  });

  it('writes nothing on Skip and still closes the welcome', async () => {
    const markSeen = jest.fn();

    await completeWelcome(null, 'tok', markSeen);

    expect(mockUpdate).not.toHaveBeenCalled();
    expect(markSeen).toHaveBeenCalledTimes(1);
  });

  it('closes the welcome even when the save fails; Settings still holds the switches', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('offline'));
    const markSeen = jest.fn();

    await completeWelcome(ALL_SCREENS_ON, undefined, markSeen);

    expect(markSeen).toHaveBeenCalledTimes(1);
  });
});
