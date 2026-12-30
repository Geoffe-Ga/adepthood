import { expect, test } from '@playwright/test';

import { bearer } from './journalHabitsBrowserSupport';
import {
  bundledCount,
  bundledSince,
  bundlePosts,
  chooseFolder,
  countsLine,
  digestOf,
  expectLanded,
  expectNoneIn,
  importPosts,
  lane,
  loginVaultOwner,
  membersOf,
  openSeedScreen,
  recordRequests,
  registerSeedSpec,
  sensitiveNeedles,
  startImport,
  uploadCount,
  uploadFragments,
  vaultLedger,
  withUploadBundles,
  type LedgerUpload,
  type VaultLedger,
} from './seedBrowserSupport';

/**
 * A large folder arrives in several bundles, in a real browser (#3993).
 *
 * A writer hands over a whole notes folder -- more notes than one bundle may
 * declare -- and the device packs them into ZIP bundles, sending each as one
 * `POST /corpus/import/bundle` rather than one request per note. The lane's
 * Creek vault is opted into contract 0.58 for this journey only: it opens each
 * ZIP, refuses it whole unless it holds exactly the declared members, and files
 * every member as a lone upload of it would be. The device asks with a small
 * first bundle, then sends full ones once the vault has answered it member by
 * member. The vault is also armed to defer the first bundle's last member, as Creek does when a bundle's time budget runs
 * out, so the journey proves a deferred note goes again in a later bundle and
 * is never shown as failed.
 *
 * Stored outcomes come first, read off the vault's own ledger by digest; then
 * the wire; then the screen.
 */

const { writeFolder } = registerSeedSpec('adepthood-seed-bundles-');

/** Creek's `MAX_BUNDLE_MEMBERS`, which the device mirrors. */
const MAX_BUNDLE_MEMBERS = 500;
/** The device's small first bundle, before the vault has shown it takes bundles. */
const FIRST_BUNDLE_MEMBERS = 3;
/**
 * Enough notes for three bundles: the small first one (its last member
 * deferred), a full one starting with that deferred note, and the rest.
 */
const LEFT_FOR_THE_LAST = 3;
const NOTE_COUNT = FIRST_BUNDLE_MEMBERS + MAX_BUNDLE_MEMBERS - 1 + LEFT_FOR_THE_LAST;
const PAD = 3;

/** Notes `from` up to, not including, `to`, by index. */
function range(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, offset) => from + offset);
}

function pathOf(index: number): string {
  return `Daily/note-${String(index).padStart(PAD, '0')}.md`;
}

function textOf(index: number): string {
  return `# Note ${index}\n\nbundle sentinel 3993: the note numbered ${index}.\n`;
}

/** Each bundle the vault filed this run, in order, as its ledger rows. */
function byBundle(members: readonly LedgerUpload[]): LedgerUpload[][] {
  return [...new Set(members.map((member) => member.bundle))].map((bundle) =>
    members.filter((member) => member.bundle === bundle),
  );
}

/** The digests of notes `from` up to, not including, `to`. */
function digestsOf(from: number, to: number): string[] {
  return range(from, to).map(textOf).map(digestOf);
}

/**
 * The small first bundle's last member was deferred, nothing of it written;
 * the next carried that note again in a full bundle of as many members as one
 * may declare; the last carried the rest. Every note is one fragment.
 */
function expectFiledInThreeBundles(members: readonly LedgerUpload[], after: VaultLedger): void {
  const deferredIndex = FIRST_BUNDLE_MEMBERS - 1;
  const fullEnd = deferredIndex + MAX_BUNDLE_MEMBERS;
  const [first = [], second = [], third = []] = byBundle(members);
  expect(byBundle(members)).toHaveLength(3);
  expect(first.map((member) => member.action)).toEqual(['created', 'created', 'deferred']);
  expect(first.map((member) => member.digest)).toEqual(digestsOf(0, FIRST_BUNDLE_MEMBERS));
  expect(second.map((member) => member.digest)).toEqual(digestsOf(deferredIndex, fullEnd));
  expect(third.map((member) => member.digest)).toEqual(digestsOf(fullEnd, NOTE_COUNT));
  for (const member of [...second, ...third]) expect(member.action).toBe('created');
  // The deferred note went again under the same identity: one fragment per note.
  expect(second[0]?.externalId).toBe(first.at(-1)?.externalId);
  const ids = new Set(members.map((member) => member.externalId));
  expect(ids.size).toBe(NOTE_COUNT);
  const fragments = uploadFragments(after).filter((fragment) => ids.has(fragment.externalId));
  expect(fragments.map((fragment) => fragment.digest).sort()).toEqual(
    digestsOf(0, NOTE_COUNT).sort(),
  );
}

test('a folder larger than one bundle goes over in several, each note with its own row', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const namespace = 'Large Folder 3993';
  const notes = Object.fromEntries(
    Array.from({ length: NOTE_COUNT }, (_, index) => [pathOf(index), textOf(index)]),
  );
  const folder = writeFolder(namespace, notes);
  const deferredIndex = FIRST_BUNDLE_MEMBERS - 1;
  const fullEnd = deferredIndex + MAX_BUNDLE_MEMBERS;
  const sent = recordRequests(page);
  await loginVaultOwner(page);
  await openSeedScreen(page);

  await withUploadBundles(page, async () => {
    const state = lane();
    const armed = await page.request.post(`${state.vaultUrl}/__lane/defer-bundle-members`, {
      headers: bearer(state.vaultApiKey),
      data: { count: 1 },
    });
    expect(armed.status()).toBe(200);
    const before = await vaultLedger(page);

    await chooseFolder(page, folder);
    await expect(page.getByTestId('seed-folder-notes')).toHaveText(`${NOTE_COUNT} notes selected`);
    await startImport(page);
    await expect(page.getByTestId('seed-summary')).toHaveText(countsLine({ landed: NOTE_COUNT }), {
      timeout: 120_000,
    });

    // Stored outcomes first.
    const after = await vaultLedger(page);
    expectFiledInThreeBundles(bundledSince(after, bundledCount(before)), after);
    // No note went alone.
    expect(uploadCount(after)).toBe(uploadCount(before));

    // Then the wire: three bundle requests in manifest order, and no lone import.
    const posts = bundlePosts(sent);
    expect(posts.map(membersOf)).toEqual([
      range(0, FIRST_BUNDLE_MEMBERS).map(pathOf),
      range(deferredIndex, fullEnd).map(pathOf),
      range(fullEnd, NOTE_COUNT).map(pathOf),
    ]);
    expect(importPosts(sent)).toEqual([]);
    // The run's one pass is pressed for the notes that landed, not the requests made.
    await expect
      .poll(() =>
        sent
          .filter(
            (entry) => entry.method === 'POST' && entry.url.endsWith('/corpus/import/complete'),
          )
          .map((entry) => (JSON.parse(entry.body ?? '{}') as { landed?: number }).landed),
      )
      .toEqual([NOTE_COUNT]);

    // Then the screen: each note its own row (the list is virtualised, so the
    // first is read; the summary above already counts all of them landed,
    // the deferred one too, and none failed).
    await expectLanded(page, pathOf(0));
    await expect(page.getByTestId('seed-retry-button')).toHaveCount(0);

    // No request line names the folder or carries a note in the clear.
    expectNoneIn(
      sent.map((entry) => entry.url),
      sensitiveNeedles(namespace, [textOf(0), textOf(deferredIndex)]),
    );
  });
});
