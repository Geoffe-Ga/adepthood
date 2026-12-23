import type { Locator, Page } from '@playwright/test';

/** The writing field, a real `<textarea>` under the styled mirror. */
export const body = (page: Page): Locator => page.getByTestId('journal-body-input');

/** Where the field's own caret or selection stands. */
export async function selection(field: Locator): Promise<[number, number]> {
  return field.evaluate((element) => {
    const area = element as HTMLTextAreaElement;
    return [area.selectionStart, area.selectionEnd];
  });
}

/** Focus the field and select from `start` to `end`. */
export async function selectRange(field: Locator, start: number, end: number): Promise<void> {
  await field.evaluate(
    (element, [from, to]) => {
      const area = element as HTMLTextAreaElement;
      area.focus();
      area.setSelectionRange(from!, to!);
    },
    [start, end],
  );
}
