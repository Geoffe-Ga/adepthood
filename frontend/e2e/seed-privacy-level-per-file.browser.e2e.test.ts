import { expect, test } from '@playwright/test';

import {
  bundledCount,
  bundledSince,
  bundlePosts,
  chooseFolder,
  countsLine,
  digestOf,
  loginVaultOwner,
  membersOf,
  openSeedScreen,
  recordRequests,
  registerSeedSpec,
  reviewedPaths,
  runRow,
  startImport,
  uploadCount,
  uploadOf,
  uploadsSince,
  vaultLedger,
  withUploadBundles,
} from './seedBrowserSupport';

/**
 * Giving one file of a folder a privacy level of its own, in a real browser.
 *
 * What reads the outcome is the lane's Creek vault, through its ledger of what
 * arrived and at which level, as in `seed-folder-import.browser.e2e.test.ts`.
 * The vault takes bundles here, because that is where a wrong level would hide:
 * a bundle goes over at one level for every file in it. Stored outcomes are
 * asserted before the absence, so a vault the lane never reached cannot make
 * the absence pass.
 */

/** Spec-wide scratch space; the folder below lives here and goes with it. */
const { writeFolder } = registerSeedSpec('adepthood-seed-levels-');

test('a file marked with a level of its own reaches the vault at it, and an Intimate one never does', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const namespace = 'Levels Per File';
  const home = '# Home\n\nlevels sentinel home: left at the level for everything.\n';
  const work = '# Work\n\nlevels sentinel work: left at the level for everything.\n';
  const talk = '# Talk\n\nlevels sentinel talk: marked public.\n';
  const diary = '# Diary\n\nlevels sentinel diary: marked intimate.\n';
  const folder = writeFolder(namespace, {
    'Home/Index.md': home,
    'Private/Diary.md': diary,
    'Shared/Talk.md': talk,
    'Work/Index.md': work,
  });
  await withUploadBundles(page, async () => {
    const sent = recordRequests(page);
    await loginVaultOwner(page);
    await openSeedScreen(page);
    const before = await vaultLedger(page);
    await chooseFolder(page, folder);

    const paths = await reviewedPaths(page);
    const mark = async (path: string, level: 'public' | 'intimate'): Promise<void> => {
      const button = page.getByTestId(`seed-folder-level-${paths.indexOf(path)}`);
      await expect(button).toHaveText('Personal');
      await button.click();
      await page.getByTestId(`seed-folder-level-${paths.indexOf(path)}-${level}`).click();
    };
    await mark('Shared/Talk.md', 'public');
    await mark('Private/Diary.md', 'intimate');
    await expect(
      page.getByTestId(`seed-folder-intimate-${paths.indexOf('Private/Diary.md')}`),
    ).toBeVisible();
    await startImport(page);
    await expect(page.getByTestId('seed-summary')).toHaveText(countsLine({ landed: 3, failed: 1 }));

    // Stored outcomes first: the two unmarked notes share a bundle at the level
    // for everything, and the public one went alone, at its own.
    const after = await vaultLedger(page);
    const bundled = bundledSince(after, bundledCount(before));
    expect(bundled).toHaveLength(2);
    expect(uploadOf(bundled, digestOf(home)).tier).toBe('personal');
    expect(uploadOf(bundled, digestOf(work)).tier).toBe('personal');
    const alone = uploadsSince(after, uploadCount(before));
    expect(alone).toHaveLength(1);
    expect(uploadOf(alone, digestOf(talk)).tier).toBe('open');
    expect(bundlePosts(sent).flatMap(membersOf)).toEqual(['Home/Index.md', 'Work/Index.md']);

    // Then the absence: nothing of the Intimate note reached the vault, or left
    // the browser at all (#4197).
    expect(JSON.stringify(sent)).not.toContain('Diary.md');
    expect(after.received.map((entry) => entry.digest)).not.toContain(digestOf(diary));
    await expect(runRow(page, 'Private/Diary.md')).toContainText(
      'Marked Intimate, so it stayed on this device',
    );
  });
});
