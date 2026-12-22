import { expect, test, type Request } from '@playwright/test';

import { frontendUrl, logIn } from './journalHabitsBrowserSupport';
import {
  activateManagedVault,
  handOffUnresolvableAddressNext,
  pilotAccount,
} from './managedVaultBrowserSupport';

import {
  VAULT_CHECK_NOW_BUTTON,
  VAULT_CHECKING_BUTTON,
  VAULT_MANAGED_CONNECTED,
  VAULT_REACHABILITY_UNKNOWN,
} from '@/features/Settings/vaultCopy';

/**
 * "Check now" beside a managed vault (#3406, #3651): nothing is asked on open,
 * and one press asks once and says what it found.
 *
 * The lane's ordinary managed vault sits at a public address, so a check
 * against it finds whatever the runner's network allows. This one is handed
 * over at a name under `.invalid`, which RFC 2606 reserves and no resolver
 * answers, so the server's own dial guard refuses it the same way everywhere:
 * the check has no vault it may dial, and the honest answer is that it
 * couldn't tell. No control is relaxed to get there, and the answer is read
 * off the wire. The other two sentences need a vault the guard admits that
 * answers on cue, which the lane has none of; they are pinned below the seam.
 */

const PHONE = { width: 390, height: 844 } as const;
const CHECK_PATH = '/vault/connection/check';
const HTTP_OK = 200;
/** "Checked 11:24 AM.", in the device's own time. */
const CHECKED_AT = /^Checked \d{1,2}:\d{2}\s[AP]M\.$/u;

function isCheck(request: Request): boolean {
  return request.method() === 'POST' && new URL(request.url()).pathname === CHECK_PATH;
}

test('Check now asks only when pressed, and says it could not tell when no vault can be dialled', async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  const account = await pilotAccount(page.request, 'managed-check');
  await handOffUnresolvableAddressNext(page.request);
  await activateManagedVault(page.request, account.token);
  const checks: Request[] = [];
  page.on('request', (request) => {
    if (isCheck(request)) checks.push(request);
  });

  await logIn(page, account.email);
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-vault').click();
  await expect(page.getByText(VAULT_MANAGED_CONNECTED)).toBeVisible();
  const control = page.getByTestId('vault-check-now');
  await expect(control).toHaveText(VAULT_CHECK_NOW_BUTTON);
  await expect(page.getByTestId('vault-reachability-result')).toHaveCount(0);
  expect(checks, 'opening the screen checks nothing').toHaveLength(0);

  // Held in the browser for a moment, then continued unaltered, so the control
  // can be read while its one request is out.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${CHECK_PATH}`, async (route) => {
    await held;
    await route.continue();
  });
  const answered = page.waitForResponse((response) => isCheck(response.request()));
  await control.click();
  await expect(control).toHaveText(VAULT_CHECKING_BUTTON);
  await expect(control).toBeDisabled();
  release();

  const response = await answered;
  expect(response.status()).toBe(HTTP_OK);
  // A state and a time, and nothing else: no address, error text or provider.
  expect(await response.json()).toEqual({ state: 'unknown', checked_at: expect.any(String) });
  const result = page.getByTestId('vault-reachability-result');
  await expect(result.getByText(VAULT_REACHABILITY_UNKNOWN, { exact: true })).toBeVisible();
  await expect(result.getByText(CHECKED_AT)).toBeVisible();
  await expect(control).toHaveText(VAULT_CHECK_NOW_BUTTON);
  await expect(control).toBeEnabled();
  expect(checks, 'one press is one check').toHaveLength(1);
});
