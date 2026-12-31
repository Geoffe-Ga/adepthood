import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { runBackendModule } from './laneDatabase';
import { freshLicenseKey } from './licenseKey';

import { ApiError, auth, course, setTokenGetter } from '@/api';
import type { ContentBody } from '@/api';
import { STAGE_DURATIONS_DAYS } from '@/constants/program';

/**
 * Issue #3070 -- every stage of the Course can be read, not only the first.
 *
 * `content_completeness --check` proves the vendored files hold an intro and
 * chapters for each stage. It cannot prove a reader is served them: that takes
 * the seeded rows, the calendar, the drip and the content directory agreeing on
 * the wire. So one account is carried through all ten stages, and at each one
 * its introduction and a chapter beyond it are read through the production client.
 *
 * Only the passage of time is arranged, out of band in the lane's own database
 * (`tests.e2e.program_anchor`, as the Map journey does): no request can move a
 * program's start into the past.
 */

// `@example.test` is a reserved TLD the signup validator rejects with 422.
const EMAIL_DOMAIN = '@example.com';
const PASSWORD = 'correct horse battery staple'; // pragma: allowlist secret
const TIMEZONE = 'UTC';
/** A stage still closed is masked: it answers as though it had no introduction. */
const HTTP_NOT_FOUND = 404;

/**
 * A week into a stage: far enough for the drip to have released more than the
 * chapter the introduction shares its text with, and far from both edges of the
 * stage, so a midnight passing mid-test changes nothing.
 */
const DAYS_INTO_STAGE = 7;
/** The shelf's second chapter: the first is the introduction's own page. */
const BEYOND_THE_INTRO = 1;

const STAGES = STAGE_DURATIONS_DAYS.map((_days, index) => index + 1);
const email = `e2e-course-every-stage-${randomUUID()}${EMAIL_DOMAIN}`;

/** Move the account's program start so that today is a week into `stage`. */
function walkInto(stage: number): void {
  const daysBefore = STAGE_DURATIONS_DAYS.slice(0, stage - 1).reduce((sum, days) => sum + days, 0);
  runBackendModule('tests.e2e.program_anchor', [
    'anchor',
    '--email',
    email,
    '--days-ago',
    String(daysBefore + DAYS_INTO_STAGE),
  ]);
}

/** Resolve with whatever a request rejected with; fail if it resolved instead. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('expected the request to reject, but it resolved');
}

/** A page someone can read: a title, and prose under it rather than headings alone. */
function expectReadable(body: ContentBody): void {
  expect(body.title.trim()).not.toBe('');
  const prose = body.body_markdown
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'));
  expect(prose.length).toBeGreaterThan(0);
}

describe('every stage of the Course against a live server', () => {
  const read: string[] = [];

  beforeAll(async () => {
    const { token } = await auth.signup({
      email,
      password: PASSWORD,
      timezone: TIMEZONE,
      license_key: freshLicenseKey(),
    });
    setTokenGetter(() => token);
  });

  afterAll(() => {
    setTokenGetter(null);
  });

  it.each(STAGES.slice(1))('keeps stage %i closed until the calendar opens it', async (stage) => {
    const refused = await rejection(course.stageIntroBody(stage));

    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(HTTP_NOT_FOUND);
  });

  it.each(STAGES)('reads the introduction and a chapter at stage %i', async (stage) => {
    walkInto(stage);

    const intro = await course.stageIntroBody(stage);
    const shelf = await course.stageContentAll(stage);
    const chapter = shelf[BEYOND_THE_INTRO];

    expectReadable(intro);
    expect(chapter?.is_locked).toBe(false);
    const page = await course.contentBody(chapter?.id ?? 0);
    expect(page.title).toBe(chapter?.title);
    expectReadable(page);
    read.push(intro.body_markdown, page.body_markdown);
  });

  it('served a different page every time, never one stage’s words for another’s', () => {
    expect(read).toHaveLength(STAGES.length * 2);
    expect(new Set(read).size).toBe(read.length);
  });
});
