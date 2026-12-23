import { expect, test, type Page } from '@playwright/test';

import { signUp } from './journalHabitsBrowserSupport';
import { runBackendModule } from './laneDatabase';

/**
 * Issue #3697 -- a stage's Spiral colour on the Map is the one its
 * `coursestage` row holds, all the way through.
 *
 * The seam is `coursestage.spiral_dynamics_color` -> `GET /stages` ->
 * `toStageData` -> the colour the magnifier speaks and the one the stage's
 * detail sheet is edged in. Since #2666 `STAGE_ORDER` is only an offline
 * fallback, and it agrees with the seeded rows, so nothing short of moving a
 * row can tell a client that reads the server from one that does not.
 *
 * So this spec moves one, as `map-stage-persona` does for the persona: it reads
 * the colour spoken for the stage, rewrites the row out of band
 * (`tests.e2e.stage_copy set-field`, which reports the value it replaced),
 * requires the replaced value to be exactly the one spoken, then reloads and
 * requires the Map to follow. The row is put back before the file ends.
 */

const COPY_MODULE = 'tests.e2e.stage_copy';
const COLOUR_FIELD = 'spiral_dynamics_color';

/** The stage a new account stands on, which is the one the magnifier opens over. */
const LENS_STAGE = 1;
/** Another stage's colour: known to the palette, and never stage 1's offline answer. */
const REWRITTEN_COLOUR = 'Teal';
/** `STAGE_COLORS.Teal` (`#50c9c3`), as the browser computes it. */
const REWRITTEN_COLOUR_RGB = 'rgb(80, 201, 195)';

/** What `set-field` reports: the value now stored and the one it replaced. */
interface FieldWrite {
  value: string;
  previous: string;
}

/** Write the stage's colour straight into the lane database, reporting the old one. */
function writeColour(colour: string): FieldWrite {
  return JSON.parse(
    runBackendModule(COPY_MODULE, [
      'set-field',
      '--stage',
      String(LENS_STAGE),
      '--field',
      COLOUR_FIELD,
      '--value',
      colour,
    ]),
  ) as FieldWrite;
}

/** The colour the magnifier says its stage is, from "... stage 1 · BEIGE, ...". */
async function spokenColour(page: Page): Promise<string> {
  const lens = page.getByTestId('map-magnifier');
  const spoken = new RegExp(`stage ${String(LENS_STAGE)} · ([^,.]+)`, 'u');
  await expect(lens).toHaveAttribute('aria-label', spoken);
  return spoken.exec((await lens.getAttribute('aria-label')) ?? '')?.[1] ?? '';
}

let seeded: string | null = null;

test.afterAll(() => {
  // The lane shares one database across every journey, so the row goes back
  // even when an assertion ended the test early.
  if (seeded !== null) writeColour(seeded);
});

test("the Map's stage colour is the one the coursestage row holds", async ({ page }) => {
  await signUp(page, 'map-stage-colour');
  await page.getByRole('button', { name: 'Open Journal menu' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Map', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open Map menu' })).toBeVisible();

  const before = await spokenColour(page);
  const written = writeColour(REWRITTEN_COLOUR);
  seeded = written.previous;

  // The colour spoken is the row's own, and the rewrite really is a change.
  expect(written.previous.toUpperCase()).toBe(before);
  expect(before).not.toBe(REWRITTEN_COLOUR.toUpperCase());

  await page.reload();
  await expect(page.getByRole('button', { name: 'Open Map menu' })).toBeVisible();

  // Heard and seen: a client answering from its own colour list still says the old one.
  await expect.poll(() => spokenColour(page)).toBe(REWRITTEN_COLOUR.toUpperCase());
  await page.getByTestId('map-magnifier').click();
  await expect(page.getByTestId('stage-modal')).toHaveCSS(
    'border-left-color',
    REWRITTEN_COLOUR_RGB,
  );

  const restored = writeColour(written.previous);
  seeded = null;
  expect(restored.value.toUpperCase()).toBe(before);
});
