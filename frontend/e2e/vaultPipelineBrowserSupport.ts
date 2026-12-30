import { expect, type Page } from '@playwright/test';

import { bearer } from './journalHabitsBrowserSupport';
import { runBackendModule } from './laneDatabase';
import { lane, vaultLedger } from './seedBrowserSupport';

/**
 * Shared drivers for the browser journeys that press a pass from "Your Corpus".
 *
 * The lane's vault answers every pass cleanly, so stages short of done are
 * arranged in the lane database (`tests.e2e.pipeline_stage_rows`); the vault's
 * batch pipeline is switched through its own lane controls; and what it was
 * asked for is read back from its own ledger.
 */

const STAGE_ROWS_HELPER = 'tests.e2e.pipeline_stage_rows';
const HTTP_OK = 200;

export interface PipelineEntry {
  method: string;
  path: string;
  linkMethod?: string;
}

export function stageRows(
  command: 'arrange' | 'show' | 'clear',
  extra: readonly string[] = [],
): unknown {
  return JSON.parse(
    runBackendModule(STAGE_ROWS_HELPER, [command, '--email', lane().vaultOwnerEmail, ...extra]),
  );
}

export async function vaultControl(page: Page, name: string): Promise<void> {
  const response = await page.request.post(`${lane().vaultUrl}/__lane/${name}`, {
    headers: bearer(lane().vaultApiKey),
  });
  expect(response.status()).toBe(HTTP_OK);
}

/** The passes the vault was asked for, in the order they arrived. */
export async function passesAsked(page: Page): Promise<PipelineEntry[]> {
  const ledger = await vaultLedger(page);
  return (ledger.received as PipelineEntry[]).filter(
    (entry) => entry.method === 'POST' && ['/v1/classifications', '/v1/links'].includes(entry.path),
  );
}
