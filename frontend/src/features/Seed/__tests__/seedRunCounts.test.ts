/* eslint-env jest */
/* global describe, test, expect */
import {
  EMPTY_SEED_RUN,
  isSeedSkipStatus,
  seedGroupCounts,
  seedRunReducer,
  seedRunTally,
  tallyOfCounts,
  tallySeedItems,
  type SeedItemStatus,
  type SeedRunAction,
  type SeedRunState,
  type SeedStatusCounts,
} from '../seedRun';

/**
 * The run keeps its own counts (#3882): one event moves one document from one
 * status to another, so the counts move by one each way instead of being
 * recounted by walking every document. A run of ten thousand files is the
 * designed case, and a recount per event is what made it crawl.
 */

/** Count statuses the slow way, for the reducer's counts to agree with. */
function recount(state: SeedRunState, ids: readonly string[] = state.order): SeedStatusCounts {
  const counts: Partial<Record<SeedItemStatus, number>> = {};
  for (const id of ids) {
    const status = state.items[id]?.status;
    if (status !== undefined) counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

const FIRST: readonly string[] = ['a', 'b', 'c', 'h'];
const SECOND: readonly string[] = ['d', 'e'];

/** Two batches, one with a hidden file it never sends, then a run's worth of events. */
const EVENTS: readonly SeedRunAction[] = [
  {
    type: 'add',
    group: 'first',
    entries: [
      { id: 'a', name: 'a.md', status: 'queued' },
      { id: 'b', name: 'b.md', status: 'queued' },
      { id: 'c', name: 'c.md', status: 'queued' },
      { id: 'h', name: '.hidden', status: 'hidden_file' },
    ],
  },
  {
    type: 'add',
    group: 'second',
    entries: [
      { id: 'd', name: 'd.md', status: 'queued' },
      { id: 'e', name: 'e.md', status: 'managed_too_large' },
    ],
  },
  { type: 'start', id: 'a' },
  { type: 'wait', id: 'a', cause: 'vault' },
  { type: 'start', id: 'a' },
  { type: 'settle', id: 'a', status: 'ingested' },
  { type: 'start', id: 'b' },
  { type: 'settle', id: 'b', status: 'unconfirmed' },
  { type: 'requeue', ids: ['b', 'a'] },
  { type: 'start', id: 'b' },
  { type: 'cancel', ids: ['c', 'd', 'h'] },
  { type: 'settle', id: 'b', status: 'degraded' },
];

/** Every state the run passes through. */
function states(): SeedRunState[] {
  const seen: SeedRunState[] = [];
  let state = EMPTY_SEED_RUN;
  for (const action of EVENTS) {
    state = seedRunReducer(state, action);
    seen.push(state);
  }
  return seen;
}

describe('the counts a run keeps as it goes (#3882)', () => {
  test('agree with a recount after every event', () => {
    for (const state of states()) {
      expect(state.counts).toEqual(recount(state));
    }
  });

  test('agree with a recount of each batch after every event', () => {
    for (const state of states()) {
      expect(seedGroupCounts(state, 'first')).toEqual(recount(state, FIRST));
      const second = recount(state, state.order.length > FIRST.length ? SECOND : []);
      expect(seedGroupCounts(state, 'second')).toEqual(second);
    }
  });

  test('keep no status at a count of zero', () => {
    const last = states().at(-1) ?? EMPTY_SEED_RUN;

    expect(last.counts).toEqual({
      ingested: 1,
      degraded: 1,
      cancelled: 2,
      hidden_file: 1,
      managed_too_large: 1,
    });
  });

  test('are what the tally reads, without walking the documents', () => {
    const last = states().at(-1) ?? EMPTY_SEED_RUN;
    const emptied: SeedRunState = { ...last, order: [], items: {} };

    expect(seedRunTally(emptied)).toEqual(tallySeedItems(Object.values(last.items)));
    expect(tallyOfCounts(seedGroupCounts(last, 'first'))).toEqual(
      tallySeedItems(FIRST.map((id) => ({ status: last.items[id]?.status ?? 'queued' }))),
    );
  });

  test('know nothing of a batch the run was never given', () => {
    expect(seedGroupCounts(states().at(-1) ?? EMPTY_SEED_RUN, 'never')).toEqual({});
  });

  test('count a document added without a batch in the run alone', () => {
    const state = seedRunReducer(EMPTY_SEED_RUN, {
      type: 'add',
      entries: [{ id: 'x', name: 'x.md', status: 'queued' }],
    });

    expect(state.counts).toEqual({ queued: 1 });
    expect(state.groups).toEqual({});
  });

  test('count a document added again under its own id once', () => {
    const once = seedRunReducer(EMPTY_SEED_RUN, {
      type: 'add',
      group: 'g',
      entries: [{ id: 'x', name: 'x.md', status: 'queued' }],
    });
    const twice = seedRunReducer(once, {
      type: 'add',
      group: 'g',
      entries: [{ id: 'x', name: 'x.md', status: 'hidden_file' }],
    });

    expect(twice.counts).toEqual({ hidden_file: 1 });
    expect(seedGroupCounts(twice, 'g')).toEqual({ hidden_file: 1 });
  });

  test('are left as they were by an event that changes nothing', () => {
    const last = states().at(-1) ?? EMPTY_SEED_RUN;

    expect(seedRunReducer(last, { type: 'requeue', ids: ['zz'] })).toBe(last);
    expect(seedRunReducer(last, { type: 'cancel', ids: ['a'] })).toBe(last);
  });

  test('start again from nothing when the run is cleared', () => {
    const cleared = seedRunReducer(states().at(-1) ?? EMPTY_SEED_RUN, { type: 'clear' });

    expect(cleared.counts).toEqual({});
    expect(cleared.groups).toEqual({});
  });
});

describe('the reasons a folder file is never sent (#3882)', () => {
  test.each<SeedItemStatus>([
    'unsupported_format',
    'attachments_off',
    'too_large',
    'app_settings',
    'hidden_file',
    'unsafe_name',
    'name_collision',
    'subscriber_data',
  ])('%s is decided on the device, before anything is sent', (status) => {
    expect(isSeedSkipStatus(status)).toBe(true);
  });

  test.each<SeedItemStatus>(['unsupported_source', 'managed_too_large', 'queued', 'ingested'])(
    '%s is not',
    (status) => {
      expect(isSeedSkipStatus(status)).toBe(false);
    },
  );
});
