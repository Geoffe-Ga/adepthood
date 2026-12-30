import { join } from 'node:path';

import { expect, test, type Response } from '@playwright/test';

import { backendUrl } from './journalHabitsBrowserSupport';
import {
  countsLine,
  expectLanded,
  importPosts,
  IMPORT_ROUTE,
  loginVaultOwner,
  openSeedScreen,
  recordRequests,
  registerSeedSpec,
  uploadCount,
  uploadsSince,
  vaultLedger,
} from './seedBrowserSupport';

/**
 * A conversation export too large to send in one request, in a real browser.
 *
 * A document reaches a managed Corpus in a single request of about a megabyte,
 * and nearly every real ChatGPT or Discord export is far past that. So the app
 * opens the export in the page, takes only its conversations, and sends them as
 * small `.zip` parts, each a complete export in its own right.
 *
 * The file goes through Chromium's own file chooser, the parts through the real
 * server, and what was kept is read back from the lane's vault through its own
 * ledger. That vault stores a `.zip` whole and does not unpack it; that Creek's
 * unpacker reads these parts is checked against creek-tools, not here.
 */

/** Spec-wide scratch space; the file below lives here and goes with it. */
const { writeFolder } = registerSeedSpec('adepthood-seed-large-export-');

/** The most one part may weigh: `EXPORT_PART_MAX_BYTES` in `splitSeedExport.ts`. */
const PART_MAX_BYTES = 700 * 1024;

/** Text that barely compresses, the same every run, so parts are sized by content. */
function filler(length: number, seed: number): string {
  let state = seed;
  let text = '';
  while (text.length < length) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    text += state.toString(36);
  }
  return text.slice(0, length);
}

/** A ChatGPT `conversations.json` of about 1.9 MB: far past what one request carries. */
const LARGE_CONVERSATIONS = JSON.stringify(
  Array.from({ length: 30 }, (_unused, index) => ({
    title: `large sentinel ${String(index)}`,
    create_time: 1_700_000_000 + index,
    mapping: {
      root: { id: 'root', message: null, parent: null, children: ['a'] },
      a: {
        id: 'a',
        parent: 'root',
        children: [],
        message: {
          author: { role: 'user' },
          create_time: 1_700_000_000 + index,
          content: { content_type: 'text', parts: [filler(62_000, index + 1)] },
        },
      },
    },
  })),
);

test('a conversation export too large for one request goes over in parts that each fit', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const folder = writeFolder('Large export', { 'big-export.json': LARGE_CONVERSATIONS });
  const sent = recordRequests(page);
  await loginVaultOwner(page);
  await openSeedScreen(page);
  const before = await vaultLedger(page);
  // What the real server answered each part it was sent, in order.
  const answers: Promise<{ vault_status: string | null }>[] = [];
  page.on('response', (response: Response) => {
    if (
      response.request().method() === 'POST' &&
      response.url() === `${backendUrl()}${IMPORT_ROUTE}`
    ) {
      answers.push(response.json() as Promise<{ vault_status: string | null }>);
    }
  });

  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('seed-choose-button').click();
  await (await chooser).setFiles([join(folder, 'big-export.json')]);

  await expectLanded(page, 'big-export.part-0001.zip');
  await expect(page.getByTestId('seed-notice')).toContainText(
    'big-export.json is too large to send in one piece, so its conversations are going over in',
  );
  await expect(page.getByTestId('seed-summary')).toContainText(
    '0 failed · 0 remaining · 0 skipped',
  );

  const posts = importPosts(sent).map(
    (entry) => JSON.parse(entry.body ?? '{}') as { filename: string; content_base64: string },
  );
  expect(posts.length).toBeGreaterThan(1);
  await expect(page.getByTestId('seed-summary')).toHaveText(countsLine({ landed: posts.length }));
  // Every request is a part, in order, and none is larger than a part may be.
  expect(posts.map((post) => post.filename)).toEqual(
    posts.map((_post, index) => `big-export.part-${String(index + 1).padStart(4, '0')}.zip`),
  );
  for (const post of posts) {
    expect(Buffer.from(post.content_base64, 'base64').length).toBeLessThanOrEqual(PART_MAX_BYTES);
  }
  // The server answered every part accepted, the vault kept each one, and
  // the file as it was chosen never left.
  expect((await Promise.all(answers)).map((answer) => answer.vault_status)).toEqual(
    posts.map(() => 'accepted'),
  );
  const uploads = uploadsSince(await vaultLedger(page), uploadCount(before));
  expect(uploads.map((upload) => upload.action)).toEqual(posts.map(() => 'created'));
});
