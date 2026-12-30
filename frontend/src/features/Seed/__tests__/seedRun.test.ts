/* eslint-env jest */
/* global describe, test, expect */
import {
  EMPTY_SEED_RUN,
  isLandedSeedStatus,
  isRetryableSeedStatus,
  isSettledSeedStatus,
  seedRunReducer,
  seedRunTally,
  selectNextQueued,
  type SeedItemStatus,
  type SeedRunState,
  isSkippedSeedStatus,
  seedGroupCounts,
  tallyOfCounts,
  tallySeedItems,
  type SeedRunTally,
  type SettledSeedStatus,
} from '../seedRun';

/** A tally that is all zeros except where named. */
function counts(named: Partial<SeedRunTally>): SeedRunTally {
  return {
    total: 0,
    landed: 0,
    failed: 0,
    remaining: 0,
    skipped: 0,
    stopped: 0,
    awaitingAnswer: 0,
    staged: 0,
    unconfirmed: 0,
    ...named,
  };
}

function withThreeQueued(): SeedRunState {
  return seedRunReducer(EMPTY_SEED_RUN, {
    type: 'add',
    entries: [
      { id: 'a', name: 'first.md', status: 'queued' },
      { id: 'b', name: 'second.md', status: 'queued' },
      { id: 'c', name: 'third.md', status: 'queued' },
    ],
  });
}

describe('adding documents to a run', () => {
  test('keeps them in selection order', () => {
    expect(withThreeQueued().order).toEqual(['a', 'b', 'c']);
  });

  test('admits a document that is already settled, so its reason is visible', () => {
    const state = seedRunReducer(EMPTY_SEED_RUN, {
      type: 'add',
      entries: [{ id: 'x', name: 'installer.exe', status: 'unsupported_format' }],
    });

    expect(state.items.x?.status).toBe('unsupported_format');
    expect(selectNextQueued(state)).toBeNull();
  });

  test('appends a second pick after the first', () => {
    const state = seedRunReducer(withThreeQueued(), {
      type: 'add',
      entries: [{ id: 'd', name: 'fourth.md', status: 'queued' }],
    });

    expect(state.order).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('the sequential invariant', () => {
  test('offers the first queued document', () => {
    expect(selectNextQueued(withThreeQueued())?.id).toBe('a');
  });

  test('offers nothing while one document is uploading', () => {
    const state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });

    expect(state.items.a?.status).toBe('uploading');
    expect(selectNextQueued(state)).toBeNull();
  });

  test('offers the next only once the previous has settled', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });

    expect(selectNextQueued(state)?.id).toBe('b');
  });

  test('will not restart a document that has already settled', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'start', id: 'a' });

    expect(state.items.a?.status).toBe('ingested');
  });

  test('ignores actions naming a document the run does not hold', () => {
    const state = withThreeQueued();

    expect(seedRunReducer(state, { type: 'start', id: 'ghost' })).toBe(state);
    expect(seedRunReducer(state, { type: 'settle', id: 'ghost', status: 'failed' })).toBe(state);
  });
});

describe('one failure never abandons the rest', () => {
  test('a mid-list failure leaves the documents after it uploadable', () => {
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'start', id: 'b' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'failed' });

    expect(selectNextQueued(state)?.id).toBe('c');
  });

  test('holds each document its own settled outcome', () => {
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'capability_unsupported' });
    state = seedRunReducer(state, { type: 'settle', id: 'c', status: 'too_large' });

    expect(state.order.map((id) => state.items[id]?.status)).toEqual([
      'ingested',
      'capability_unsupported',
      'too_large',
    ]);
  });
});

describe('what the run reports', () => {
  test('has nothing to say about an empty run', () => {
    expect(seedRunTally(EMPTY_SEED_RUN)).toEqual(counts({}));
  });

  test('counts every unsent document as still waiting', () => {
    expect(seedRunTally(withThreeQueued())).toEqual(counts({ total: 3, remaining: 3 }));
  });

  test('tallies what landed, what is waiting, and what did not land', () => {
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'vault_unavailable' });

    expect(seedRunTally(state)).toEqual(counts({ total: 3, landed: 1, remaining: 1, failed: 1 }));
  });

  test('counts a document kept by the corpus as landed, exactly as a vault one', () => {
    // Two destinations, one question: how much of what I chose is in. An
    // account with no vault reaches `in_corpus` and never `ingested`, so a
    // tally that only counted the vault's word would report zero for every
    // document such an account ever imported.
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'in_corpus' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'in_corpus' });
    state = seedRunReducer(state, { type: 'settle', id: 'c', status: 'consent_required' });

    expect(seedRunTally(state)).toEqual(counts({ total: 3, landed: 2, failed: 1 }));
  });

  test('counts a staged document on its own: never landed, failed or unconfirmed, and never resent', () => {
    // #4006, #4073. A busy vault kept it to file later: nobody can say it landed
    // yet, nothing went wrong, and Creek orders a resend behind the kept copy.
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'staged' });

    expect(isLandedSeedStatus('staged')).toBe(false);
    expect(isSettledSeedStatus('staged')).toBe(true);
    expect(isRetryableSeedStatus('staged')).toBe(false);
    expect(seedRunTally(state)).toEqual(counts({ total: 3, remaining: 2, staged: 1 }));
  });

  test('counts an upload nobody could confirm as failed, and again as unconfirmed', () => {
    // #3239, #3771. A degraded vault answer and a lost reply may both have been
    // kept: they are failed as far as anyone can see, and `unconfirmed` is the
    // part of `failed` that says so -- a sub-count, never a bucket of its own.
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'degraded' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'unconfirmed' });
    state = seedRunReducer(state, { type: 'settle', id: 'c', status: 'offline' });

    expect(seedRunTally(state)).toEqual(counts({ total: 3, failed: 3, unconfirmed: 2 }));
  });

  test.each<SettledSeedStatus>([
    'unsupported_format',
    'attachments_off',
    'too_large',
    'app_settings',
    'hidden_file',
    'unsafe_name',
    'name_collision',
    'subscriber_data',
    'unsupported_source',
  ])('counts %s as skipped, never as failed (#3771)', (status) => {
    const state = seedRunReducer(EMPTY_SEED_RUN, {
      type: 'add',
      entries: [{ id: 'x', name: 'export.json', status }],
    });

    expect(isSkippedSeedStatus(status)).toBe(true);
    expect(isRetryableSeedStatus(status)).toBe(false);
    expect(seedRunTally(state)).toEqual(counts({ total: 1, skipped: 1 }));
  });

  test('every document is in exactly one of the five counts (#3771)', () => {
    let state = seedRunReducer(EMPTY_SEED_RUN, {
      type: 'add',
      entries: [
        { id: 'a', name: 'a.md', status: 'queued' },
        { id: 'b', name: 'b.md', status: 'queued' },
        { id: 'c', name: 'c.md', status: 'queued' },
        { id: 'd', name: 'd.md', status: 'queued' },
        { id: 'e', name: 'data.csv', status: 'attachments_off' },
        { id: 'f', name: 'export.json', status: 'unsupported_format' },
      ],
    });
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'degraded' });
    state = seedRunReducer(state, { type: 'start', id: 'c' });
    state = seedRunReducer(state, { type: 'cancel', ids: ['d'] });

    const tally = seedRunTally(state);
    expect(tally).toEqual(
      counts({
        total: 6,
        landed: 1,
        failed: 1,
        remaining: 1,
        skipped: 2,
        stopped: 1,
        unconfirmed: 1,
      }),
    );
    expect(tally.landed + tally.failed + tally.remaining + tally.skipped + tally.stopped).toBe(
      tally.total,
    );
  });

  test('counts any set of documents the same way, such as one batch (#3771)', () => {
    expect(
      tallySeedItems([{ status: 'ingested' }, { status: 'queued' }, { status: 'hidden_file' }]),
    ).toEqual(counts({ total: 3, landed: 1, remaining: 1, skipped: 1 }));
  });

  test('clears back to an empty run', () => {
    expect(seedRunReducer(withThreeQueued(), { type: 'clear' })).toEqual(EMPTY_SEED_RUN);
  });
});

describe('cancelling a run that is still going', () => {
  test('settles every document still waiting as one that never went', () => {
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'start', id: 'b' });

    const cancelled = seedRunReducer(state, { type: 'cancel' });

    expect(cancelled.items.a?.status).toBe('ingested');
    expect(cancelled.items.c?.status).toBe('cancelled');
  });

  test('leaves the document already in flight alone, because it has gone', () => {
    // The request is with the server. Calling it cancelled here would be the
    // screen saying one thing while the corpus holds another.
    let state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'cancel' });

    expect(state.items.a?.status).toBe('uploading');
  });

  test('offers the loop nothing further to send', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'cancel' });

    expect(selectNextQueued(state)).toBeNull();
  });

  test('stopping one batch settles only its own documents (#3772)', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'wait', id: 'a', cause: 'vault' });
    state = seedRunReducer(state, { type: 'cancel', ids: ['a', 'b'] });

    expect(state.items.a?.status).toBe('cancelled');
    expect(state.items.b?.status).toBe('cancelled');
    expect(state.items.c?.status).toBe('queued');
  });

  test('counts a cancelled document as stopped, neither failed nor skipped (#3771)', () => {
    const cancelled = seedRunReducer(withThreeQueued(), { type: 'cancel' });

    expect(seedRunTally(cancelled)).toEqual(counts({ total: 3, stopped: 3 }));
  });
});

describe('a document held for a moment (#3556)', () => {
  test('a queued document can wait its pace, and holds the run while it does', () => {
    const state = seedRunReducer(withThreeQueued(), { type: 'wait', id: 'a' });

    expect(state.items.a?.status).toBe('waiting');
    expect(selectNextQueued(state)).toBeNull();
  });

  test('a document refused with a 429 waits instead of settling', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
    state = seedRunReducer(state, { type: 'wait', id: 'a' });

    expect(state.items.a?.status).toBe('waiting');
    expect(seedRunTally(state)).toMatchObject({ remaining: 3, failed: 0 });
  });

  test('a waiting document goes over again once its wait is up', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'wait', id: 'a' });
    state = seedRunReducer(state, { type: 'start', id: 'a' });

    expect(state.items.a?.status).toBe('uploading');
  });

  test('a settled document never waits', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'settle', id: 'a', status: 'failed' });
    state = seedRunReducer(state, { type: 'wait', id: 'a' });

    expect(state.items.a?.status).toBe('failed');
  });

  test('stopping the run cancels a waiting document, since nothing of it is in flight', () => {
    let state = seedRunReducer(withThreeQueued(), { type: 'wait', id: 'a' });
    state = seedRunReducer(state, { type: 'cancel' });

    expect(state.items.a?.status).toBe('cancelled');
  });
});

describe('sending the ones that did not go again (#3556)', () => {
  function settledRun(): SeedRunState {
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'ingested' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'failed' });
    return seedRunReducer(state, { type: 'settle', id: 'c', status: 'rate_limited' });
  }

  test('requeues only the documents that can be sent again', () => {
    const state = seedRunReducer(settledRun(), { type: 'requeue', ids: ['a', 'b', 'c'] });

    expect(state.order.map((id) => state.items[id]?.status)).toEqual([
      'ingested',
      'queued',
      'queued',
    ]);
  });

  test('never requeues a document still on its way', () => {
    const state = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });

    expect(seedRunReducer(state, { type: 'requeue', ids: ['a'] }).items.a?.status).toBe(
      'uploading',
    );
  });

  test('ignores an id the run does not hold', () => {
    const state = settledRun();

    expect(seedRunReducer(state, { type: 'requeue', ids: ['zz'] })).toEqual(state);
  });

  test.each<SeedItemStatus>([
    'failed',
    'rate_limited',
    'offline',
    'unconfirmed',
    'degraded',
    'vault_unavailable',
  ])('%s can be sent again', (status) => {
    expect(isRetryableSeedStatus(status)).toBe(true);
  });

  test.each<SeedItemStatus>([
    'ingested',
    'in_corpus',
    'queued',
    'uploading',
    'waiting',
    'too_large',
    'managed_too_large',
    'unsupported_format',
    'unsupported_source',
    'consent_required',
    'tier_refused',
    'cancelled',
  ])('%s is not sent again by a retry', (status) => {
    expect(isRetryableSeedStatus(status)).toBe(false);
  });
});

describe('a run held for its connection or a session (#3868)', () => {
  function started(): SeedRunState {
    return seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
  }

  test.each([
    ['connection', 'connection_waiting'],
    ['session', 'session_waiting'],
  ] as const)('a %s hold holds the run, is still to go, and can go again', (cause, status) => {
    const held = seedRunReducer(started(), { type: 'wait', id: 'a', cause });

    expect(held.items.a?.status).toBe(status);
    expect(selectNextQueued(held)).toBeNull();
    expect(seedRunTally(held).remaining).toBe(3);
    expect(isRetryableSeedStatus(status)).toBe(false);
    expect(seedRunReducer(held, { type: 'start', id: 'a' }).items.a?.status).toBe('uploading');
    expect(seedRunReducer(held, { type: 'cancel' }).items.a?.status).toBe('cancelled');
  });
});

describe('a document waiting out a busy vault (#3770)', () => {
  function started(): SeedRunState {
    return seedRunReducer(withThreeQueued(), { type: 'start', id: 'a' });
  }

  test('is held as vault_waiting, apart from the pace', () => {
    const vault = seedRunReducer(started(), { type: 'wait', id: 'a', cause: 'vault' });
    const pace = seedRunReducer(started(), { type: 'wait', id: 'a', cause: 'pace' });
    const unnamed = seedRunReducer(started(), { type: 'wait', id: 'a' });

    expect(vault.items.a?.status).toBe('vault_waiting');
    expect(pace.items.a?.status).toBe('waiting');
    expect(unnamed.items.a?.status).toBe('waiting');
  });

  test('holds the run, counts as still waiting, and can go again', () => {
    const held = seedRunReducer(started(), { type: 'wait', id: 'a', cause: 'vault' });

    expect(selectNextQueued(held)).toBeNull();
    expect(seedRunTally(held).remaining).toBe(3);
    expect(seedRunReducer(held, { type: 'start', id: 'a' }).items.a?.status).toBe('uploading');
  });

  test('is cancelled with the rest when the run stops', () => {
    const held = seedRunReducer(started(), { type: 'wait', id: 'a', cause: 'vault' });

    expect(seedRunReducer(held, { type: 'cancel' }).items.a?.status).toBe('cancelled');
  });

  test('settled as vault_busy is a refusal that a retry may send again', () => {
    const settled = seedRunReducer(started(), { type: 'settle', id: 'a', status: 'vault_busy' });

    expect(isRetryableSeedStatus('vault_busy')).toBe(true);
    expect(seedRunTally(settled).failed).toBe(1);
    expect(seedRunTally(settled).unconfirmed).toBe(0);
  });
});

describe('a name already taken by a different document (#3992)', () => {
  function conflicted(): SeedRunState {
    let state = withThreeQueued();
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'name_conflict' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'ingested' });
    return seedRunReducer(state, { type: 'settle', id: 'c', status: 'failed' });
  }

  test('is settled, never retried, and counted apart as waiting on an answer', () => {
    const state = conflicted();

    expect(isSettledSeedStatus('name_conflict')).toBe(true);
    expect(isRetryableSeedStatus('name_conflict')).toBe(false);
    expect(seedRunTally(state)).toEqual(
      counts({ total: 3, landed: 1, failed: 1, awaitingAnswer: 1 }),
    );
  });

  test('an answer puts only the conflicted documents back in line', () => {
    const answered = seedRunReducer(conflicted(), { type: 'answer', ids: ['a', 'b', 'c'] });

    expect(answered.items.a?.status).toBe('queued');
    expect(answered.items.b?.status).toBe('ingested');
    expect(answered.items.c?.status).toBe('failed');
    expect(selectNextQueued(answered)?.id).toBe('a');
  });

  test('an answer for nothing conflicted changes nothing', () => {
    const state = conflicted();

    expect(seedRunReducer(state, { type: 'answer', ids: ['b', 'missing'] })).toBe(state);
  });

  test('a retry never sends a conflicted document', () => {
    const state = conflicted();

    expect(seedRunReducer(state, { type: 'requeue', ids: ['a'] }).items.a?.status).toBe(
      'name_conflict',
    );
  });

  test('records the name a document was kept under, and forgets it on the next outcome', () => {
    let state = seedRunReducer(conflicted(), { type: 'answer', ids: ['a'] });
    state = seedRunReducer(state, {
      type: 'settle',
      id: 'a',
      status: 'ingested',
      storedAs: 'first (2).md',
    });

    expect(state.items.a).toEqual({
      id: 'a',
      name: 'first.md',
      status: 'ingested',
      storedAs: 'first (2).md',
    });

    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'degraded' });
    expect(state.items.a).not.toHaveProperty('storedAs');
  });
});

describe('a bundle of documents going over as one request (#3993)', () => {
  test('starts and holds every document of the bundle in one action', () => {
    const started = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a', ids: ['a', 'b'] });
    expect(started.items.a?.status).toBe('uploading');
    expect(started.items.b?.status).toBe('uploading');
    expect(started.items.c?.status).toBe('queued');

    const held = seedRunReducer(started, {
      type: 'wait',
      id: 'a',
      ids: ['a', 'b'],
      cause: 'vault',
    });
    expect(held.items.a?.status).toBe('vault_waiting');
    expect(held.items.b?.status).toBe('vault_waiting');
    expect(held.counts).toEqual({ vault_waiting: 2, queued: 1 });
  });

  test('settles each document of the bundle at its own outcome in one action', () => {
    const started = seedRunReducer(withThreeQueued(), { type: 'start', id: 'a', ids: ['a', 'b'] });
    const settled = seedRunReducer(started, {
      type: 'settle_many',
      outcomes: [
        { id: 'a', status: 'ingested' },
        { id: 'b', status: 'unsupported_source' },
        { id: 'missing', status: 'ingested' },
      ],
    });
    expect(settled.items.a?.status).toBe('ingested');
    expect(settled.items.b?.status).toBe('unsupported_source');
    expect(seedRunTally(settled)).toEqual(
      counts({ total: 3, landed: 1, skipped: 1, remaining: 1 }),
    );
  });

  test('puts a deferred document back in line, unsettled and not failed', () => {
    const started = seedRunReducer(withThreeQueued(), {
      type: 'start',
      id: 'a',
      ids: ['a', 'b', 'c'],
    });
    const settled = seedRunReducer(started, { type: 'settle', id: 'a', status: 'ingested' });
    const deferred = seedRunReducer(settled, { type: 'defer', ids: ['a', 'b'] });
    // A settled document stays settled; only the one still in flight goes back.
    expect(deferred.items.a?.status).toBe('ingested');
    expect(deferred.items.b?.status).toBe('queued');
    expect(deferred.items.c?.status).toBe('uploading');
    expect(seedRunTally(deferred)).toEqual(counts({ total: 3, landed: 1, remaining: 2 }));
  });

  test('a defer naming nothing in flight changes nothing', () => {
    const state = withThreeQueued();
    expect(seedRunReducer(state, { type: 'defer', ids: ['a', 'missing'] })).toBe(state);
  });
});

describe('a staged document whose job has settled (#4073)', () => {
  /** Three documents, one batch: `a` and `b` staged, `c` landed. */
  function stagedBatch(): SeedRunState {
    let state = seedRunReducer(EMPTY_SEED_RUN, {
      type: 'add',
      group: 'batch-1',
      entries: [
        { id: 'a', name: 'first.md', status: 'queued' },
        { id: 'b', name: 'second.md', status: 'queued' },
        { id: 'c', name: 'third.md', status: 'queued' },
      ],
    });
    state = seedRunReducer(state, { type: 'settle', id: 'a', status: 'staged' });
    state = seedRunReducer(state, { type: 'settle', id: 'b', status: 'staged' });
    return seedRunReducer(state, { type: 'settle', id: 'c', status: 'ingested' });
  }

  test('the row takes the outcome its job came to, and the counts follow it', () => {
    const followed = seedRunReducer(stagedBatch(), {
      type: 'follow_staged',
      outcomes: [{ id: 'a', status: 'ingested' }],
    });

    expect(followed.items.a?.status).toBe('ingested');
    expect(seedRunTally(followed)).toEqual(counts({ total: 3, landed: 2, staged: 1 }));
    expect(tallyOfCounts(seedGroupCounts(followed, 'batch-1'))).toEqual(
      counts({ total: 3, landed: 2, staged: 1 }),
    );
  });

  test('a failed job counts as its synchronous twin does', () => {
    const followed = seedRunReducer(stagedBatch(), {
      type: 'follow_staged',
      outcomes: [
        { id: 'a', status: 'degraded' },
        { id: 'b', status: 'unsupported_source' },
      ],
    });

    expect(seedRunTally(followed)).toEqual(
      counts({ total: 3, landed: 1, failed: 1, unconfirmed: 1, skipped: 1 }),
    );
  });

  test('moves only a document that is still staged', () => {
    const state = stagedBatch();
    const followed = seedRunReducer(state, {
      type: 'follow_staged',
      outcomes: [
        { id: 'c', status: 'degraded' },
        { id: 'missing', status: 'ingested' },
      ],
    });

    expect(followed).toBe(state);
  });
});
