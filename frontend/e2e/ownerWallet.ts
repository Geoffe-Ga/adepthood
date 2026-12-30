import { test } from '@playwright/test';

import { runBackendModule } from './laneDatabase';
import { readLaneState } from './laneState';

/** The vault owner's two wallet counters and its audit rows. */
export interface OwnerWallet {
  monthly_messages_used: number;
  offering_balance: number;
  rows: unknown[];
}

function ownerEmail(): string {
  const email = readLaneState()?.vaultOwnerEmail ?? '';
  if (email === '') throw new Error('the lane recorded no vault owner');
  return email;
}

/** The bound owner's real wallet, read out of band (`tests.e2e.wallet_audit`). */
export function ownerWallet(): OwnerWallet {
  return JSON.parse(
    runBackendModule('tests.e2e.wallet_audit', ['show', '--email', ownerEmail()]),
  ) as OwnerWallet;
}

/**
 * Give back what this spec file spends from the lane's one vault owner.
 *
 * Every reading and letter on that account is charged to its real monthly
 * allowance of 20, and every spec on it shares the account. `money-copy` spends
 * all 20 by itself, so a file that ran first and kept its spending failed it
 * with a `402`: whether the lane passed depended on which files shared a shard.
 * Every browser spec that asks for the owner's readings calls this once, at the
 * top level (`__tests__/ownerWalletGuard.test.ts` holds them to it). The restore
 * only undoes spending; it never grants more than was recorded.
 */
export function giveBackOwnerSpending(): void {
  let recorded: OwnerWallet | undefined;
  test.beforeAll(() => {
    recorded = ownerWallet();
  });
  test.afterAll(() => {
    // A beforeAll that failed recorded nothing, so there is nothing to give back.
    if (recorded === undefined) return undefined;
    runBackendModule('tests.e2e.restore_allowance', [
      'restore',
      '--email',
      ownerEmail(),
      '--monthly-messages-used',
      String(recorded.monthly_messages_used),
      '--offering-balance',
      String(recorded.offering_balance),
    ]);
  });
}
