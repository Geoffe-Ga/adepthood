import { expect, test } from '@playwright/test';

import { backendUrl } from './journalHabitsBrowserSupport';
import {
  chooseFolder,
  countsLine,
  digestOf,
  expectLanded,
  fileReads,
  importPosts,
  IMPORT_ROUTE,
  loginVaultOwner,
  openSeedScreen,
  recordFileReads,
  recordRequests,
  registerSeedSpec,
  runRow,
  startImport,
  uploadCount,
  uploadsSince,
  vaultLedger,
} from './seedBrowserSupport';

/**
 * A device that goes offline mid-run pauses the run, and the run carries on by
 * itself when the device is back (#3868).
 *
 * Before #3868 each remaining document was read, encoded and settled `offline`
 * within seconds, and the person was left with "Try those again". Now the
 * document whose turn it is waits, unread, for the connection; everything behind
 * it stays queued; and the same document goes as soon as the device is online.
 *
 * Nothing is faked on adepthood's side. Chromium itself goes offline
 * (`BrowserContext.setOffline`), which is what the app's own connectivity signal
 * reads through NetInfo, just as the third document's answer is on its way
 * back. That answer is held until the app shows it is offline, so the fourth
 * document's turn comes while the device is offline -- the moment the issue
 * names, made deterministic rather than raced. Then the device comes back, and
 * the stored outcome is read from the lane's Creek vault: every note created
 * once, and not one request spent on the time offline.
 */

const NOTE_COUNT = 5;
const LANDED_BEFORE_THE_BLIP = 3;
/** Longer than the run's own re-check of the device, so a wrong send would show. */
const OFFLINE_HOLD_MS = 8_000;

/** The row and progress line while the run waits; the issue's own words open both. */
const CONNECTION_WAITING_START = 'Waiting for your connection.';

const { writeFolder } = registerSeedSpec('adepthood-seed-offline-pause-');

function offlineFolderNotes(): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < NOTE_COUNT; index += 1) {
    files[`Notes/offline-${index}.md`] =
      `offline pause sentinel 3868 note ${index}: sent around a dropped connection.\n`;
  }
  return files;
}

test('a run that loses its connection after document 3 pauses, then finishes on its own', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const files = offlineFolderNotes();
  const paths = Object.keys(files).sort();
  const folder = writeFolder('Offline Pause 3868', files);
  const sent = recordRequests(page);
  await recordFileReads(page);
  await loginVaultOwner(page);
  await openSeedScreen(page);
  const before = await vaultLedger(page);

  // The third answer comes back to a device that has just gone offline.
  let imports = 0;
  await page.route(`**${IMPORT_ROUTE}`, async (route) => {
    imports += 1;
    if (imports === LANDED_BEFORE_THE_BLIP) {
      const answer = await route.fetch();
      await page.context().setOffline(true);
      await expect(page.getByTestId('offline-banner')).toBeVisible();
      await route.fulfill({ response: answer });
    } else {
      await route.continue();
    }
  });

  await chooseFolder(page, folder);
  const fourth = paths[LANDED_BEFORE_THE_BLIP] ?? '';
  const readsOfFourth = async (): Promise<number> =>
    (await fileReads(page)).filter((read) => read.endsWith(fourth)).length;
  // The review may look at a file; what matters is the send never opening it.
  const reviewed = await readsOfFourth();
  await startImport(page);

  // The screen: three landed, the fourth waits for the connection, the rest wait their turn.
  for (const path of paths.slice(0, LANDED_BEFORE_THE_BLIP)) await expectLanded(page, path);
  await expect(runRow(page, fourth)).toContainText(CONNECTION_WAITING_START);
  await expect(page.getByTestId('seed-progress')).toContainText(CONNECTION_WAITING_START);
  await page.waitForTimeout(OFFLINE_HOLD_MS);
  await expect(runRow(page, fourth)).toContainText(CONNECTION_WAITING_START);
  for (const path of paths.slice(LANDED_BEFORE_THE_BLIP + 1)) {
    await expect(runRow(page, path)).toContainText('Waiting its turn.');
  }
  // The wire: nothing went while offline, and the fourth file was never opened.
  expect(importPosts(sent)).toHaveLength(LANDED_BEFORE_THE_BLIP);
  expect(await readsOfFourth()).toBe(reviewed);
  await page.unroute(`**${IMPORT_ROUTE}`);

  await page.context().setOffline(false);
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);

  await expect(page.getByTestId('seed-summary')).toHaveText(countsLine({ landed: NOTE_COUNT }), {
    timeout: 60_000,
  });
  for (const path of paths) await expectLanded(page, path);
  await expect(page.getByTestId('seed-retry-button')).toHaveCount(0);

  // Exactly one request per note, each to the real server: the time offline cost none.
  const posts = importPosts(sent);
  expect(posts).toHaveLength(NOTE_COUNT);
  expect(posts.every((entry) => entry.url.startsWith(backendUrl()))).toBe(true);
  // Stored outcome: every note created once, at the digest computed here.
  const created = uploadsSince(await vaultLedger(page), uploadCount(before)).filter(
    (entry) => entry.action === 'created',
  );
  expect(created.map((entry) => entry.digest).sort()).toEqual(
    Object.values(files)
      .map((text) => digestOf(text))
      .sort(),
  );
});
