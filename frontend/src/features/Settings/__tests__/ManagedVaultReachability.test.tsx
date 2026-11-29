/* global describe, test, expect, beforeEach, jest */
import { fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';

import {
  checkedAtSentence,
  checkedStatusLine,
  ManagedVaultReachability,
} from '../ManagedVaultReachability';
import {
  VAULT_CHECKING_BUTTON,
  VAULT_CHECK_NOW_BUTTON,
  VAULT_CHECK_TOO_SOON,
  VAULT_REACHABILITY_UNKNOWN,
  VAULT_REACHABLE,
  VAULT_STILL_UNREACHABLE,
  VAULT_TRY_AGAIN_BUTTON,
  VAULT_UNREACHABLE,
} from '../vaultCopy';

import { ApiError, vault, type VaultReachabilityAnswer } from '@/api';
import { settle } from '@/testing/asyncSettle';
import { detectDeviceTimezone, formatTimeInTZ } from '@/utils/dateUtils';

/**
 * "Check now" on the managed vault card (#3406).
 *
 * The Creek pilot was down for two days while this card said "connected". The
 * control lets a writer ask whether the vault answers right now: one press, one
 * handshake, one plain sentence with the time it was asked. Nothing runs on
 * its own, so opening the screen never wakes a stopped vault.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api');
  return { ...actual, vault: { checkReachability: jest.fn() } };
});

const mockCheck = vault.checkReachability as jest.MockedFunction<typeof vault.checkReachability>;

const CHECKED_AT = '2026-10-31T11:24:00Z';
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

const expectedTime = formatTimeInTZ(new Date(CHECKED_AT), detectDeviceTimezone());

function answer(state: VaultReachabilityAnswer['state']): VaultReachabilityAnswer {
  return { state, checked_at: CHECKED_AT };
}

interface Settlers {
  resolve: (value: VaultReachabilityAnswer) => void;
  reject: (reason: unknown) => void;
}

async function pressCheck(view: ReturnType<typeof render>) {
  fireEvent.press(view.getByTestId('vault-check-now'));
  await settle();
}

beforeEach(() => {
  mockCheck.mockReset();
});

describe('ManagedVaultReachability', () => {
  test('never checks on its own: opening the card dials nothing', async () => {
    const view = render(<ManagedVaultReachability />);
    await settle();

    expect(mockCheck).not.toHaveBeenCalled();
    expect(view.getByText(VAULT_CHECK_NOW_BUTTON)).toBeTruthy();
    expect(view.queryByTestId('vault-reachability-result')).toBeNull();
  });

  test.each([
    ['reachable', VAULT_REACHABLE],
    ['unreachable', VAULT_UNREACHABLE],
    ['unknown', VAULT_REACHABILITY_UNKNOWN],
  ] as const)('a %s answer reads as one sentence with the time checked', async (state, copy) => {
    mockCheck.mockResolvedValueOnce(answer(state));
    const view = render(<ManagedVaultReachability />);

    await pressCheck(view);

    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(within(view.getByTestId('vault-reachability-result')).getByText(copy)).toBeTruthy();
    expect(view.getByText(`Checked ${expectedTime}.`)).toBeTruthy();
  });

  test('shows a pending state while the check is out, and takes no second press', async () => {
    let resolve: (value: VaultReachabilityAnswer) => void = () => undefined;
    mockCheck.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const view = render(<ManagedVaultReachability />);

    fireEvent.press(view.getByTestId('vault-check-now'));
    await settle();

    expect(view.getByText(VAULT_CHECKING_BUTTON)).toBeTruthy();
    expect(view.getByTestId('vault-check-now').props.accessibilityState).toMatchObject({
      busy: true,
      disabled: true,
    });
    fireEvent.press(view.getByTestId('vault-check-now'));
    expect(mockCheck).toHaveBeenCalledTimes(1);

    resolve(answer('reachable'));
    await settle();
    expect(view.getByText(VAULT_REACHABLE)).toBeTruthy();
    expect(view.getByText(VAULT_CHECK_NOW_BUTTON)).toBeTruthy();
  });

  test('a check refused for its budget says to wait, with no time it never checked', async () => {
    mockCheck.mockRejectedValueOnce(new ApiError(HTTP_TOO_MANY_REQUESTS, 'rate_limited'));
    const view = render(<ManagedVaultReachability />);

    await pressCheck(view);

    expect(view.getByText(VAULT_CHECK_TOO_SOON)).toBeTruthy();
    expect(view.queryByText(/^Checked /u)).toBeNull();
  });

  test('a check that could not be asked reads as "couldn\'t tell", never as an outage', async () => {
    mockCheck.mockRejectedValueOnce(new ApiError(HTTP_SERVER_ERROR, 'internal_error'));
    const view = render(<ManagedVaultReachability />);

    await pressCheck(view);

    expect(view.getByText(VAULT_REACHABILITY_UNKNOWN)).toBeTruthy();
    expect(view.queryByText(VAULT_UNREACHABLE)).toBeNull();
    expect(view.queryByText(/^Checked /u)).toBeNull();
  });

  test('a later press replaces the earlier answer', async () => {
    mockCheck
      .mockResolvedValueOnce(answer('unreachable'))
      .mockResolvedValueOnce(answer('reachable'));
    const view = render(<ManagedVaultReachability />);

    await pressCheck(view);
    expect(view.getByText(VAULT_UNREACHABLE)).toBeTruthy();
    await pressCheck(view);

    expect(view.queryByText(VAULT_UNREACHABLE)).toBeNull();
    expect(view.getByText(VAULT_REACHABLE)).toBeTruthy();
    expect(mockCheck).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['answers', (settleWith: Settlers) => settleWith.resolve(answer('reachable'))],
    ['fails', (settleWith: Settlers) => settleWith.reject(new ApiError(HTTP_SERVER_ERROR, 'x'))],
  ] as const)('a check that %s after the card is gone lands nothing', async (_label, finish) => {
    const settlers: Settlers = { resolve: () => undefined, reject: () => undefined };
    mockCheck.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        settlers.resolve = resolve;
        settlers.reject = reject;
      }),
    );
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = render(<ManagedVaultReachability />);
    fireEvent.press(view.getByTestId('vault-check-now'));
    view.unmount();

    finish(settlers);
    await settle();

    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  test('the result is announced politely to assistive technology', async () => {
    mockCheck.mockResolvedValueOnce(answer('reachable'));
    const view = render(<ManagedVaultReachability />);

    await pressCheck(view);

    expect(view.getByTestId('vault-reachability-live').props.accessibilityLiveRegion).toBe(
      'polite',
    );
    expect(
      within(view.getByTestId('vault-reachability-live')).getByText(VAULT_REACHABLE),
    ).toBeTruthy();
  });

  test('the live region is there before the first press, so the first answer is announced', () => {
    const view = render(<ManagedVaultReachability />);

    expect(view.getByTestId('vault-reachability-live').props.accessibilityLiveRegion).toBe(
      'polite',
    );
  });
});

/**
 * On a screen that has already said the vault is out (the Corpus dashboard),
 * the control is the way to try again, and its answer is one short status line:
 * the outage sentence stands above it and is never said a second time.
 */
describe('ManagedVaultReachability beside a notice that already says the vault is out', () => {
  test('is named for what it does: Try again', async () => {
    const view = render(<ManagedVaultReachability alreadySaidOut />);
    await settle();

    expect(mockCheck).not.toHaveBeenCalled();
    expect(view.getByText(VAULT_TRY_AGAIN_BUTTON)).toBeTruthy();
    expect(view.queryByText(VAULT_CHECK_NOW_BUTTON)).toBeNull();
    expect(view.getByTestId('vault-check-now').props.accessibilityLabel).toBe(
      VAULT_TRY_AGAIN_BUTTON,
    );
  });

  test('a vault still out reads as one status line, never the outage sentence again', async () => {
    mockCheck.mockResolvedValueOnce(answer('unreachable'));
    const view = render(<ManagedVaultReachability alreadySaidOut />);

    await pressCheck(view);

    expect(
      within(view.getByTestId('vault-reachability-result')).getByText(
        `${VAULT_STILL_UNREACHABLE} · checked ${expectedTime}`,
      ),
    ).toBeTruthy();
    expect(view.queryByText(VAULT_UNREACHABLE)).toBeNull();
    expect(view.queryByText(/^Checked /u)).toBeNull();
    expect(view.getByText(VAULT_TRY_AGAIN_BUTTON)).toBeTruthy();
  });

  test('a check that settled nothing says so on the same one line', async () => {
    mockCheck.mockResolvedValueOnce(answer('unknown'));
    const view = render(<ManagedVaultReachability alreadySaidOut />);

    await pressCheck(view);

    expect(view.getByText(`Couldn't tell just now · checked ${expectedTime}`)).toBeTruthy();
  });

  test('a check refused for its budget says to wait, with no time', async () => {
    mockCheck.mockRejectedValueOnce(new ApiError(HTTP_TOO_MANY_REQUESTS, 'rate_limited'));
    const view = render(<ManagedVaultReachability alreadySaidOut />);

    await pressCheck(view);

    expect(view.getByText(VAULT_CHECK_TOO_SOON)).toBeTruthy();
    expect(view.queryByText(/ · checked /u)).toBeNull();
  });

  test('a vault that answers hands over to the screen and says nothing of its own', async () => {
    mockCheck.mockResolvedValueOnce(answer('reachable'));
    const onReachable = jest.fn();
    const view = render(<ManagedVaultReachability alreadySaidOut onReachable={onReachable} />);

    await pressCheck(view);

    expect(onReachable).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('vault-reachability-result')).toBeNull();
    expect(view.queryByText(VAULT_REACHABLE)).toBeNull();
  });

  test('says Checking… and takes no second press while the one check is out', async () => {
    mockCheck.mockReturnValueOnce(new Promise(() => undefined));
    const view = render(<ManagedVaultReachability alreadySaidOut />);

    fireEvent.press(view.getByTestId('vault-check-now'));
    await settle();

    expect(view.getByText(VAULT_CHECKING_BUTTON)).toBeTruthy();
    expect(view.getByTestId('vault-check-now').props.accessibilityState).toMatchObject({
      busy: true,
      disabled: true,
    });
  });
});

describe('checkedAtSentence', () => {
  test('names the device-local time the vault was checked', () => {
    expect(checkedAtSentence(CHECKED_AT)).toBe(`Checked ${expectedTime}.`);
  });
});

describe('checkedStatusLine', () => {
  test('joins what was found and when on one line, without a full stop between', () => {
    expect(checkedStatusLine('Still not reachable', CHECKED_AT)).toBe(
      `Still not reachable · checked ${expectedTime}`,
    );
    expect(checkedStatusLine("Couldn't tell just now.", CHECKED_AT)).toBe(
      `Couldn't tell just now · checked ${expectedTime}`,
    );
  });

  test('claims no time when nothing was checked', () => {
    expect(checkedStatusLine(VAULT_CHECK_TOO_SOON, null)).toBe(VAULT_CHECK_TOO_SOON);
  });
});
