import { expect, test, type Page } from '@playwright/test';

import { signUp } from './journalHabitsBrowserSupport';

/**
 * A running writing timer can be moved out of the way (#3132).
 *
 * What only a laid-out page can answer: that the pill really follows the
 * pointer, that it stops at the edges of the screen instead of sliding under
 * the header or off the side, that dragging neither scrolls nor selects the
 * page beneath, and that the writing and Finish are usable where it was
 * dropped. The responder arithmetic itself is pinned by WritingTimerDrag.test.
 */
const PILL = 'writing-timer-pill';
const HANDLE = 'writing-timer-drag-handle';
const DESK = { width: 1280, height: 720 };
const DRAG_DISTANCE = 300;
/** The pointer's path, in steps, so the page sees moves rather than one jump. */
const DRAG_STEPS = 12;
/** Layout rounds to whole pixels; allow one either way. */
const SLACK_PX = 1;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function boxOf(page: Page, testId: string): Promise<Box> {
  const box = await page.getByTestId(testId).boundingBox();
  if (box === null) throw new Error(`${testId} has no laid-out box`);
  return box;
}

/** The box once layout has stopped moving it: the same through three reads. */
async function restingBox(page: Page, testId: string): Promise<Box> {
  let last = await boxOf(page, testId);
  let still = 0;
  await expect
    .poll(
      async () => {
        const next = await boxOf(page, testId);
        still = next.x === last.x && next.y === last.y ? still + 1 : 0;
        last = next;
        return still;
      },
      { intervals: [100] },
    )
    .toBeGreaterThanOrEqual(2);
  return last;
}

interface Point {
  x: number;
  y: number;
}

/** Take the timer by its grip and let go with the pointer at `to(grip)`. */
async function dragHandle(page: Page, to: (_grip: Point) => Point): Promise<void> {
  const handle = await boxOf(page, HANDLE);
  const grip = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
  const end = to(grip);
  await page.mouse.move(grip.x, grip.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: DRAG_STEPS });
  await page.mouse.up();
}

/** Wait for the pill to rest with its box where `where` says, within a pixel. */
async function expectPillAt(page: Page, where: (_pill: Box) => number, wanted: number) {
  await expect
    .poll(async () => Math.abs(where(await boxOf(page, PILL)) - wanted))
    .toBeLessThanOrEqual(SLACK_PX);
}

/** Whether a press at the control's middle reaches it rather than something over it. */
async function reachable(page: Page, testId: string): Promise<boolean> {
  const control = page.getByTestId(testId);
  await control.scrollIntoViewIfNeeded();
  return control.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return hit !== null && node.contains(hit);
  });
}

test('a running timer is dragged clear of the writing and stays on the screen', async ({
  page,
}, testInfo) => {
  await page.setViewportSize(DESK);
  await signUp(page, 'timer-drag');
  await page.getByTestId('journal-new-entry').click();
  const body = page.getByTestId('journal-body-input');
  await body.fill(Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the writing.`).join('\n'));

  await expect(page.getByTestId(HANDLE)).toHaveCount(0);
  await page.getByTestId('writing-timer-start').click();
  await expect(page.getByRole('button', { name: 'Move the timer' })).toBeVisible();

  const scroll = page.getByTestId('journal-page-scroll');
  await scroll.evaluate((node) => {
    node.scrollTop = 0;
  });
  const rail = await restingBox(page, PILL);
  await dragHandle(page, (grip) => ({ x: grip.x - DRAG_DISTANCE, y: grip.y }));

  await expectPillAt(page, (pill) => pill.x, rail.x - DRAG_DISTANCE);
  await expectPillAt(page, (pill) => pill.y, rail.y);
  expect(await scroll.evaluate((node) => node.scrollTop)).toBe(0);
  expect(await page.evaluate(() => String(getSelection()))).toBe('');
  // It floats over the page it was dropped on, so its own controls still answer.
  expect(await reachable(page, 'writing-timer-pause')).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('dragged.png') });

  // The page beneath is still the writer's: type into it, and reach Finish.
  await body.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' And one more thought.');
  await expect(body).toHaveValue(/And one more thought\.$/u);
  expect(await reachable(page, 'journal-finish-button')).toBe(true);

  // A pull past every edge stops at it: under the header, and at each side. The
  // grip is held by its middle, so the window's own corners ask for more than fits.
  const screen = await boxOf(page, 'journal-screen');
  await dragHandle(page, () => ({ x: 1, y: 1 }));
  await expectPillAt(page, (pill) => pill.x, screen.x);
  await expectPillAt(page, (pill) => pill.y, screen.y);
  await dragHandle(page, () => ({ x: DESK.width - 1, y: DESK.height - 1 }));
  await expectPillAt(page, (pill) => pill.x + pill.width, screen.x + screen.width);
  await expectPillAt(page, (pill) => pill.y + pill.height, screen.y + screen.height);
  await page.screenshot({ path: testInfo.outputPath('at-the-edge.png') });

  // The keyboard moves it too.
  await page.getByTestId(HANDLE).focus();
  await page.keyboard.press('ArrowLeft');
  await expect
    .poll(async () => {
      const pill = await boxOf(page, PILL);
      return pill.x + pill.width;
    })
    .toBeLessThan(screen.x + screen.width - SLACK_PX);

  // A narrower window never strands it outside.
  await page.setViewportSize({ width: 1100, height: 720 });
  await expect
    .poll(async () => {
      const pill = await boxOf(page, PILL);
      return pill.x >= 0 && pill.x + pill.width <= 1100 + SLACK_PX;
    })
    .toBe(true);
  await page.setViewportSize(DESK);

  // The next session starts back on the rail.
  await page.getByTestId('writing-timer-stop').click();
  await expect(page.getByTestId(HANDLE)).toHaveCount(0);
  await page.getByRole('button', { name: 'Open writing timer options' }).click();
  await page.getByTestId('writing-timer-start').click();
  await expect(page.getByTestId(HANDLE)).toBeVisible();
  await expectPillAt(page, (pill) => pill.x, rail.x);
});
