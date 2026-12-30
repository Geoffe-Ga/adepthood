/* eslint-env jest */
/* global describe, test, expect */
import { MANAGED_SEED_DOCUMENT_LABEL, MAX_SEED_DOCUMENT_LABEL } from '../readSeedDocument';
import {
  CORPUS_CTA_BY_DESTINATION,
  SEED_CONSENT_LINK_LABEL,
  SEED_CONSENT_PROMPT,
  SEED_BACKGROUND_NOTE,
  SEED_KEEP_TAB_OPEN_LINE,
  SEED_LEAVE_BROWSER_WARNING,
  SEED_RESUMED_AFTER_AWAY_LINE,
  seedStoppedRunLine,
  SEED_STOP_ALL_LABEL,
  SEED_STOP_BATCH_LABEL,
  seedBatchHeaderLine,
  seedExportOpeningNotice,
  seedExportPartsNotice,
  uploadQueueIndicatorLine,
  SEED_ROW_DESCRIPTION,
  SEED_ROW_LABEL,
  SEED_ROW_VAULT_FIRST_DESCRIPTION,
  SEED_STATUS_LINES,
  SEED_VAULT_INVITATION,
  SEED_VAULT_INVITATION_LINK_LABEL,
  VAULT_FIRST_CTA,
  VAULT_GATE_COPY,
  SEED_PAUSED_PROGRESS_LINE,
  SEED_VAULT_BUSY_PROGRESS_LINE,
  seedProgressLine,
  seedRetryLabel,
  seedStagedCountLine,
  seedSummaryLine,
  seedUnconfirmedLine,
  seedShowSkippedLabel,
  seedSkippedFoldLine,
  SEED_KEEP_BOTH_LABEL,
  SEED_REPLACE_LABEL,
  seedConflictsLine,
  seedKeepAllLabel,
  seedKeepBothAccessibilityLabel,
  seedKeptAsLine,
  seedReplaceAccessibilityLabel,
  seedReplaceAllLabel,
} from '../seedCopy';
import type { SeedItemStatus, SeedRunTally } from '../seedRun';

import type { CorpusDestination } from '@/features/Journal/corpusDestination';
import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';
import { VAULT_ROW_LABEL } from '@/features/Settings/vaultCopy';

/**
 * A run tally from its sendable counts: landed, still to go, failed, and of
 * those failed how many nobody could confirm. Nothing skipped or stopped
 * unless named.
 */
function tally(
  total: number,
  landed: number,
  remaining: number,
  failed: number,
  unconfirmed = 0,
  extra: Partial<Pick<SeedRunTally, 'skipped' | 'stopped' | 'awaitingAnswer' | 'staged'>> = {},
): SeedRunTally {
  return {
    total,
    landed,
    remaining,
    failed,
    unconfirmed,
    skipped: extra.skipped ?? 0,
    stopped: extra.stopped ?? 0,
    awaitingAnswer: extra.awaitingAnswer ?? 0,
    staged: extra.staged ?? 0,
  };
}

const EVERY_STATUS: readonly SeedItemStatus[] = [
  'queued',
  'waiting',
  'connection_waiting',
  'session_waiting',
  'uploading',
  'ingested',
  'vault_unavailable',
  'capability_unsupported',
  'degraded',
  'in_corpus',
  'consent_required',
  'tier_refused',
  'format_unreadable',
  'not_text',
  'empty_document',
  'document_too_long',
  'unclassified',
  'vault_required',
  'unsupported_format',
  'attachments_off',
  'app_settings',
  'hidden_file',
  'unsafe_name',
  'name_collision',
  'subscriber_data',
  'unsupported_source',
  'staged',
  'too_large',
  'managed_too_large',
  'unreadable',
  'failed',
  'rate_limited',
  'unconfirmed',
  'offline',
  'cancelled',
];

describe('what each outcome says', () => {
  test('every status has its own line', () => {
    const lines = EVERY_STATUS.map((status) => SEED_STATUS_LINES[status]);

    expect(lines.filter(Boolean)).toHaveLength(EVERY_STATUS.length);
    expect(new Set(lines).size).toBe(EVERY_STATUS.length);
  });

  test('a vault that cannot take files yet does not read as a failure', () => {
    const line = SEED_STATUS_LINES.capability_unsupported;

    expect(line).not.toBe(SEED_STATUS_LINES.failed);
    expect(line).not.toBe(SEED_STATUS_LINES.degraded);
    expect(line.toLowerCase()).toContain('yet');
  });

  test('the unsupported line does not pin the gap on the vault alone', () => {
    // One status covers three causes: a vault too old to take files, a vault
    // whose version this app cannot negotiate with, and a document marked
    // Intimate, which the vault wire cannot express at all. Nothing here can
    // tell which, so "update your vault" would be advice that sometimes cannot
    // work — and the person following it has no way to know when.
    expect(SEED_STATUS_LINES.capability_unsupported).toContain('Adepthood');
  });

  test('the unsupported line names the one remedy the person controls', () => {
    // An Intimate document can never be uploaded at that tier, so a line that
    // only said "wait for one of you to catch up" would leave the person waiting
    // for something that is never coming. Choosing another tier is the fix, and
    // it is theirs to make.
    expect(SEED_STATUS_LINES.capability_unsupported).toContain('Intimate');
  });

  test('an unconfirmed upload never claims the vault was left unchanged', () => {
    // #3052. `degraded` is answered after the document went over the wire, and
    // a vault can keep it and then lose its reply, so the line may only say the
    // outcome is unconfirmed.
    const line = SEED_STATUS_LINES.degraded;

    expect(line.toLowerCase()).toContain('confirm');
    expect(line).not.toMatch(/nothing|wasn't stored|unchanged|never sent|wasn't sent/i);
    expect(line).not.toBe(SEED_STATUS_LINES.failed);
  });

  test('a lost answer says it could not be confirmed, never that nothing was stored', () => {
    // #3239. A timeout, a dropped connection, or an answer the app cannot read
    // can each follow a request the server already kept, so the line says the
    // outcome is unconfirmed and that sending again is safe, as #3238 does.
    const line = SEED_STATUS_LINES.unconfirmed;

    expect(line.toLowerCase()).toContain('confirm');
    expect(line.toLowerCase()).toContain('updates in place');
    expect(line).not.toMatch(/nothing|wasn't stored|unchanged|never sent|wasn't sent/i);
    // No destination is named: which one answered is exactly what was lost.
    expect(line).not.toMatch(/vault|corpus/iu);
    expect(line).not.toBe(SEED_STATUS_LINES.degraded);
    expect(ranksOrShames(line)).toBe(false);
  });

  test('a device that was offline says the document was never sent', () => {
    const line = SEED_STATUS_LINES.offline;

    expect(line.toLowerCase()).toContain('offline');
    expect(line).toMatch(/wasn't sent/);
    expect(ranksOrShames(line)).toBe(false);
  });

  test.each(['connection_waiting', 'session_waiting'] as const)(
    'a run held for its %s says what it waits for, and that it carries on by itself (#3868)',
    (status) => {
      const line = SEED_STATUS_LINES[status];

      expect(line).toMatch(/^Waiting for /u);
      expect(line).toMatch(/by itself/u);
      expect(line).not.toMatch(/fail|vault|creek/iu);
      expect(ranksOrShames(line)).toBe(false);
    },
  );

  test('a definite refusal keeps saying nothing was stored', () => {
    // `failed` is now only a 4xx answer to the one attempt there was, where the
    // server turned the document away, so "nothing was stored" is a fact.
    expect(SEED_STATUS_LINES.failed).toContain('nothing was stored');
  });

  test('the size refusal names the limit', () => {
    expect(SEED_STATUS_LINES.too_large).toContain(MAX_SEED_DOCUMENT_LABEL);
  });

  test('the managed size refusal is final, says nothing was stored, and names the smaller limit', () => {
    // #3051. The same file can never fit the managed vault's request ceiling, so
    // the line is a refusal of this document -- never an invitation to send it
    // again, and never the rate limit's "give it a minute".
    const line = SEED_STATUS_LINES.managed_too_large;

    expect(line).toContain(MANAGED_SEED_DOCUMENT_LABEL);
    expect(line).toContain('Too large for where your Corpus is kept');
    expect(line.toLowerCase()).toContain('nothing was stored');
    expect(line).not.toMatch(/try again|send it again|give it a minute/i);
    expect(line).not.toBe(SEED_STATUS_LINES.too_large);
    expect(ranksOrShames(line)).toBe(false);
  });

  test('a document kept in the app is not described as being in a connected Corpus', () => {
    // The two destinations are different places with different guarantees, and
    // an account with no vault has nothing a "your Corpus" sentence could refer to.
    expect(SEED_STATUS_LINES.in_corpus).toContain('writing');
    expect(SEED_STATUS_LINES.in_corpus).not.toMatch(/vault|corpus/iu);
    expect(SEED_STATUS_LINES.in_corpus).not.toBe(SEED_STATUS_LINES.ingested);
  });

  test('a document with nowhere to live is told where that place is set up', () => {
    // #3016. True for every account the server answers this for: one with no
    // vault, one whose vault is still being prepared, one whose vault could not
    // be reached at its stored address. So it never says "set one up" alone.
    const line = SEED_STATUS_LINES.vault_required;

    expect(line).toContain('Nothing was stored');
    expect(line).toContain(VAULT_ROW_LABEL);
    expect(line.toLowerCase()).toContain('check on it');
    expect(line).not.toMatch(/vault|corpus|creek/iu);
    expect(line).not.toBe(SEED_STATUS_LINES.failed);
    expect(ranksOrShames(line)).toBe(false);
  });

  test('a document in the connected Corpus says so by name', () => {
    expect(SEED_STATUS_LINES.ingested).toBe(
      'In your Corpus. It will show up in reflections from here on.',
    );
  });

  test('the consent answer names the setting and does not read as a failure', () => {
    const line = SEED_STATUS_LINES.consent_required;

    expect(line).not.toBe(SEED_STATUS_LINES.failed);
    expect(line.toLowerCase()).toContain('turn that on');
    expect(SEED_CONSENT_LINK_LABEL.toLowerCase()).toContain('setting');
  });

  test('the intimate refusal says why, and names the remedy the person holds', () => {
    const line = SEED_STATUS_LINES.tier_refused;

    expect(line).toContain('Intimate');
    expect(line).toContain('AI');
    expect(line.toLowerCase()).toContain('privacy level');
  });

  test('the unreadable-format answer says what can be read instead', () => {
    // The formats named are the ones the reader enforces: markdown and plain
    // text. A line that promised more would be a promise the code refuses.
    expect(SEED_STATUS_LINES.format_unreadable).toContain('Markdown');
    expect(SEED_STATUS_LINES.format_unreadable).toContain('plain text');
  });

  test('nothing sold: the consent prompt states the fact and offers the way there', () => {
    expect(SEED_CONSENT_PROMPT).toContain('Nothing was stored');
    expect(ranksOrShames(SEED_CONSENT_PROMPT)).toBe(false);
  });
});

describe('the words a person reads beneath a document', () => {
  // Storage and request vocabulary — tiers and entries, the batch, the
  // encoding — is the system's own. A person brought in their writing and chose
  // how private it is, and the lines say it in those words.
  const PLUMBING = /\btiers?\b|\bbatch\b|UTF-8|language model|\bimported\b|in flight/i;
  // "your Corpus" is the app's name for the place (epic #3802) and takes a
  // capital. The common noun, lowercase, is still the system's word.
  const COMMON_NOUN_CORPUS = /\bcorpus\b/u;

  test.each(EVERY_STATUS)('%s talks about writing, not plumbing', (status) => {
    expect(SEED_STATUS_LINES[status]).not.toMatch(PLUMBING);
    expect(SEED_STATUS_LINES[status]).not.toMatch(COMMON_NOUN_CORPUS);
  });

  test.each(EVERY_STATUS)('%s never says "vault"', (status) => {
    expect(SEED_STATUS_LINES[status]).not.toMatch(/vault/iu);
  });

  test.each([
    SEED_CONSENT_PROMPT,
    SEED_CONSENT_LINK_LABEL,
    SEED_BACKGROUND_NOTE,
    SEED_LEAVE_BROWSER_WARNING,
    ...VAULT_GATE_COPY,
  ])('talks about writing, not plumbing: %s', (line) => {
    expect(line).not.toMatch(PLUMBING);
    expect(line).not.toMatch(/corpus/iu);
  });
});

describe('the run summary (#3771)', () => {
  test('says nothing before anything is picked', () => {
    expect(seedSummaryLine(tally(0, 0, 0, 0))).toBeNull();
  });

  test('names the four counts in order: landed, failed, remaining, skipped', () => {
    const line = seedSummaryLine(tally(73, 12, 40, 3, 0, { skipped: 18 }));

    expect(line).toBe('12 landed · 3 failed · 40 remaining · 18 skipped');
  });

  test('always shows all four, zeros included, so the shape never moves', () => {
    expect(seedSummaryLine(tally(3, 3, 0, 0))).toBe(
      '3 landed · 0 failed · 0 remaining · 0 skipped',
    );
    expect(seedSummaryLine(tally(60, 3, 37, 0, 0, { skipped: 20 }))).toBe(
      '3 landed · 0 failed · 37 remaining · 20 skipped',
    );
  });

  test('says how many wait on an answer only when some do (#3992)', () => {
    expect(seedSummaryLine(tally(3, 1, 0, 0, 0, { awaitingAnswer: 2 }))).toBe(
      '1 landed · 0 failed · 0 remaining · 0 skipped · 2 waiting on your answer',
    );
  });

  test('gives what the vault kept to file later a count of its own (#4073)', () => {
    // Staged is neither landed nor failed nor unconfirmed: the vault answered
    // that it holds the document and files it once free, and nothing more.
    const line = seedSummaryLine(tally(4, 1, 0, 0, 0, { staged: 3 }));

    expect(line).toBe(
      '1 landed · 0 failed · 0 remaining · 0 skipped · 3 kept by your Corpus, filed once it is free',
    );
    expect(seedUnconfirmedLine(tally(4, 1, 0, 0, 0, { staged: 3 }))).toBeNull();
  });

  test('says nothing of staged documents when there are none', () => {
    expect(seedSummaryLine(tally(2, 2, 0, 0))).not.toContain('kept');
  });

  test('the staged count promises no more than the vault answered', () => {
    const line = seedStagedCountLine(1);

    expect(line).toBe('1 kept by your Corpus, filed once it is free');
    expect(line).not.toMatch(/landed|stored|in your corpus|again|soon|minute|hour/iu);
    expect(ranksOrShames(line)).toBe(false);
  });

  test('adds what was stopped only when something was', () => {
    expect(seedSummaryLine(tally(5, 1, 0, 0, 0, { stopped: 4 }))).toBe(
      '1 landed · 0 failed · 0 remaining · 0 skipped · 4 stopped',
    );
  });

  test('keeps the unconfirmed inside failed, with a sub-line of its own', () => {
    // #3239. A lost reply may have landed, so the sub-line says so rather than
    // letting "failed" claim it never arrived.
    const run = tally(4, 1, 0, 3, 2);

    expect(seedSummaryLine(run)).toBe('1 landed · 3 failed · 0 remaining · 0 skipped');
    expect(seedUnconfirmedLine(run)).toBe(
      "2 of those couldn't be confirmed — they may have arrived. Sending again updates in " +
        'place rather than making a second copy.',
    );
    expect(seedUnconfirmedLine(tally(2, 1, 0, 1, 1))).toMatch(
      /^1 of those couldn't be confirmed — it may have arrived\./u,
    );
    expect(seedUnconfirmedLine(tally(3, 2, 0, 1))).toBeNull();
  });

  test('neither ranks nor shames, and claims no destination it was not told', () => {
    // One pick reaches one destination, but which one is the server's answer
    // per request. A summary naming "your vault" would be the one sentence on
    // this screen that nothing could check.
    const lines = [
      seedSummaryLine(tally(3, 1, 2, 0)),
      seedSummaryLine(tally(3, 3, 0, 0)),
      seedSummaryLine(tally(3, 2, 0, 1)),
      seedSummaryLine(tally(4, 1, 0, 3, 2)),
      seedUnconfirmedLine(tally(4, 1, 0, 3, 2)),
    ];

    for (const line of lines) {
      expect(String(line).toLowerCase()).not.toContain('vault');
      expect(String(line).toLowerCase()).not.toContain('corpus');
      expect(ranksOrShames(String(line))).toBe(false);
    }
  });
});

describe('a skipped file says why, and that nothing was sent (#3771)', () => {
  const SKIPPED: readonly SeedItemStatus[] = [
    'unsupported_format',
    'attachments_off',
    'too_large',
    'app_settings',
    'hidden_file',
    'unsafe_name',
    'name_collision',
    'subscriber_data',
  ];

  test.each(SKIPPED)('%s opens with "Skipped ·" and says it was never sent', (status) => {
    const line = SEED_STATUS_LINES[status];

    expect(line.startsWith('Skipped · ')).toBe(true);
    expect(line).toMatch(/never sent|neither was sent|never was/u);
    expect(ranksOrShames(line)).toBe(false);
  });

  test('a stat or subscriber file says what it lists and that it stays here (#3798)', () => {
    const line = SEED_STATUS_LINES.subscriber_data;

    expect(line).toBe(
      'Skipped · a list of who received or opened a post, so it stays on this device and ' +
        'was never sent.',
    );
    expect(line).not.toMatch(/creek|vault|corpus/iu);
  });

  test('the examples read as the issue gives them', () => {
    expect(SEED_STATUS_LINES.attachments_off).toMatch(/^Skipped · attachments are off/u);
    expect(SEED_STATUS_LINES.unsupported_format).toMatch(
      /^Skipped · your Corpus doesn't read this type/u,
    );
  });

  test('a staged document says the vault kept it and asks for nothing (#4006)', () => {
    const line = SEED_STATUS_LINES.staged;

    expect(line).toContain('kept');
    expect(line.toLowerCase()).not.toContain('again');
    expect(line).not.toBe(SEED_STATUS_LINES.ingested);
  });

  test('a type the vault turned away says nothing was stored and offers no resend', () => {
    const line = SEED_STATUS_LINES.unsupported_source;

    expect(line.startsWith('Skipped · ')).toBe(true);
    expect(line).toContain('nothing was stored');
    expect(line.toLowerCase()).not.toContain('again');
  });
});

describe('a document the run never got to', () => {
  test('says it never left the device, and does not read as a failure', () => {
    const line = SEED_STATUS_LINES.cancelled;

    expect(line).not.toBe(SEED_STATUS_LINES.failed);
    expect(line.toLowerCase()).toContain('never sent');
    expect(ranksOrShames(line)).toBe(false);
  });
});

describe('the line shown while documents are going over', () => {
  test('says nothing when nothing is in flight', () => {
    expect(seedProgressLine(tally(0, 0, 0, 0))).toBeNull();
    expect(seedProgressLine(tally(3, 3, 0, 0))).toBeNull();
  });

  test('names the position in the run and how long the run is', () => {
    // Two settled and one in flight of twelve: the third document.
    expect(seedProgressLine(tally(12, 2, 10, 0))).toContain('3 of 12');
  });

  test('counts only what is being sent, not what was skipped (#3771)', () => {
    // 40 notes and 20 skipped files: the third note of forty, not of sixty.
    expect(seedProgressLine(tally(60, 2, 38, 0, 0, { skipped: 20 }))).toBe('Sending 3 of 40…');
  });

  test('counts the whole run rather than only the latest pick', () => {
    // A second pick appends, so the position has to include what a first pick
    // already sent -- otherwise the number restarts while the list does not.
    expect(seedProgressLine(tally(12, 5, 7, 0))).toContain('6 of 12');
  });

  test('claims no destination it was not told', () => {
    const line = String(seedProgressLine(tally(4, 1, 3, 0)));

    expect(line.toLowerCase()).not.toContain('vault');
    expect(line.toLowerCase()).not.toContain('corpus');
  });
});

describe('a queue that carries on while the person moves around the app (#3772)', () => {
  test('says plainly that leaving Seed carries on, and closing the tab stops it', () => {
    expect(SEED_BACKGROUND_NOTE.toLowerCase()).toContain('carry on');
    expect(SEED_BACKGROUND_NOTE.toLowerCase()).toContain('closing');
    expect(SEED_BACKGROUND_NOTE.toLowerCase()).toContain('stops');
  });

  test('the browser-level warning names what a tab close costs', () => {
    expect(SEED_LEAVE_BROWSER_WARNING.toLowerCase()).toContain('still going over');
    expect(SEED_LEAVE_BROWSER_WARNING.toLowerCase()).toContain('never sent');
  });

  test('the indicator counts what is left, from anywhere', () => {
    expect(uploadQueueIndicatorLine(37)).toBe('Uploading · 37 remaining');
    expect(uploadQueueIndicatorLine(1)).toBe('Uploading · 1 remaining');
  });

  test('the indicator adds what failed once anything has (#3771)', () => {
    expect(uploadQueueIndicatorLine(37, 0)).toBe('Uploading · 37 remaining');
    expect(uploadQueueIndicatorLine(37, 3)).toBe('Uploading · 37 remaining · 3 failed');
  });

  test('each batch header says where it stands, named when it is a folder', () => {
    expect(seedBatchHeaderLine({ name: null, state: 'queued', total: 120, remaining: 120 })).toBe(
      'Queued · 120 files',
    );
    expect(seedBatchHeaderLine({ name: 'Notes', state: 'queued', total: 1, remaining: 1 })).toBe(
      'Notes · Queued · 1 file',
    );
    expect(seedBatchHeaderLine({ name: 'Notes', state: 'sending', total: 40, remaining: 33 })).toBe(
      'Notes · Uploading · 33 remaining',
    );
    expect(seedBatchHeaderLine({ name: null, state: 'settled', total: 40, remaining: 0 })).toBe(
      'Done · 40 files',
    );
  });

  test('both ways to stop say what they stop', () => {
    expect(SEED_STOP_ALL_LABEL.toLowerCase()).toContain('stop');
    expect(SEED_STOP_BATCH_LABEL.toLowerCase()).toContain('stop');
    expect(SEED_STOP_ALL_LABEL).not.toBe(SEED_STOP_BATCH_LABEL);
  });

  test('nothing sold: stopping is a choice, not a lapse', () => {
    expect(ranksOrShames(SEED_BACKGROUND_NOTE)).toBe(false);
    expect(ranksOrShames(SEED_LEAVE_BROWSER_WARNING)).toBe(false);
    expect(ranksOrShames(SEED_STOP_ALL_LABEL)).toBe(false);
  });
});

describe('the way in when there is nowhere to keep a document yet (#3017)', () => {
  test('keeps the row named as it always was, with its original description', () => {
    expect(SEED_ROW_LABEL).toBe('Bring in your writing');
    expect(SEED_ROW_DESCRIPTION).toBe(
      'Add notes, exports, and documents you have already written elsewhere.',
    );
  });

  test('says, in the row itself, where the place for a corpus is set up', () => {
    expect(SEED_ROW_VAULT_FIRST_DESCRIPTION).toContain(VAULT_ROW_LABEL);
    expect(SEED_ROW_VAULT_FIRST_DESCRIPTION).not.toBe(SEED_ROW_DESCRIPTION);
  });

  test('offers the vault-first step as a place to live, not as a task', () => {
    expect(VAULT_FIRST_CTA).toBe('Give your writing a place to live');
  });

  test('pairs each corpus destination with the words that open it', () => {
    const ctas: Record<CorpusDestination, string> = CORPUS_CTA_BY_DESTINATION;

    expect(ctas).toEqual({
      CorpusConsent: 'Look at the decision',
      SeedCorpus: SEED_ROW_LABEL,
      VaultSettings: VAULT_FIRST_CTA,
    });
  });

  test('the seeding screen names the place and the way there', () => {
    expect(SEED_VAULT_INVITATION).toContain('with the rest of your writing');
    expect(SEED_VAULT_INVITATION_LINK_LABEL).toContain(VAULT_ROW_LABEL);
  });

  test('exposes every new line to the sweep', () => {
    expect(VAULT_GATE_COPY).toEqual(
      expect.arrayContaining([
        SEED_ROW_LABEL,
        SEED_ROW_DESCRIPTION,
        SEED_ROW_VAULT_FIRST_DESCRIPTION,
        VAULT_FIRST_CTA,
        SEED_VAULT_INVITATION,
        SEED_VAULT_INVITATION_LINK_LABEL,
        ...Object.values(CORPUS_CTA_BY_DESTINATION),
      ]),
    );
  });

  test.each(VAULT_GATE_COPY)('no line ranks, pressures or talks plumbing: %s', (line) => {
    expect(ranksOrShames(line)).toBe(false);
    expect(line).not.toMatch(/creek/i);
    expect(line).not.toMatch(/https?|\burl\b|endpoint|server/i);
    expect(line).not.toMatch(/\bmust\b|have to|need to|\blose\b|\blost\b|missing out/i);
  });
});

describe('a document held for a moment (#3556)', () => {
  test('the wait reads as calm and as next, never as a failure', () => {
    const line = SEED_STATUS_LINES.waiting;

    expect(line).not.toBe(SEED_STATUS_LINES.queued);
    expect(line).not.toBe(SEED_STATUS_LINES.failed);
    expect(line.toLowerCase()).not.toMatch(/fail|error|refus/);
    expect(ranksOrShames(line)).toBe(false);
  });

  test('a pause that ran out says nothing was stored and it can go again', () => {
    const line = SEED_STATUS_LINES.rate_limited;

    expect(line).not.toBe(SEED_STATUS_LINES.failed);
    expect(line).toContain('nothing was stored');
    expect(line.toLowerCase()).toContain('again');
    expect(ranksOrShames(line)).toBe(false);
  });

  test('the progress line says the run is pausing, not sending, while it waits', () => {
    expect(seedProgressLine(tally(30, 20, 10, 0), true)).toBe(SEED_PAUSED_PROGRESS_LINE);
    expect(seedProgressLine(tally(30, 20, 10, 0), false)).toContain('21 of 30');
    expect(seedProgressLine(tally(30, 30, 0, 0), true)).toBeNull();
  });

  test.each([SEED_PAUSED_PROGRESS_LINE, seedRetryLabel(1), seedRetryLabel(3)])(
    'talks about writing, not plumbing: %s',
    (line) => {
      expect(ranksOrShames(line)).toBe(false);
      expect(line).not.toMatch(/\bcorpus\b|\bbatch\b|429|rate.?limit/i);
    },
  );

  test('the retry offer counts what it will send', () => {
    expect(seedRetryLabel(1)).toBe('Try that one again');
    expect(seedRetryLabel(3)).toBe('Try those 3 again');
  });
});

describe('waiting for a busy vault (#3770)', () => {
  test('the row says it is waiting for the vault', () => {
    expect(SEED_STATUS_LINES.vault_waiting.startsWith('Waiting for your Corpus…')).toBe(true);
  });

  test('the progress line names the vault, not the pace', () => {
    const tally = {
      total: 3,
      landed: 1,
      remaining: 2,
      failed: 0,
      skipped: 0,
      stopped: 0,
      awaitingAnswer: 0,
      staged: 0,
      unconfirmed: 0,
    };

    expect(seedProgressLine(tally, false, true)).toBe(SEED_VAULT_BUSY_PROGRESS_LINE);
    expect(seedProgressLine(tally, true, false)).toBe(SEED_PAUSED_PROGRESS_LINE);
  });

  test('a document the vault stayed busy for says nothing was stored, without blame', () => {
    expect(SEED_STATUS_LINES.vault_busy).toMatch(/nothing was stored/u);
    expect(SEED_STATUS_LINES.vault_busy).not.toMatch(/fail|error/iu);
  });
});

describe('a large export opened on the device', () => {
  test('says it is being opened here, by name', () => {
    expect(seedExportOpeningNotice('chatgpt-history.zip')).toBe(
      'Opening chatgpt-history.zip on this device…',
    );
  });

  test('says how many parts it became and that the rest stays behind', () => {
    const line = seedExportPartsNotice('discord-package.zip', 12);

    expect(line).toContain('discord-package.zip is too large to send in one piece');
    expect(line).toContain('going over in 12 parts');
    expect(line).toContain('stays on this device');
    expect(ranksOrShames(line)).toBe(false);
    expect(line).not.toMatch(/vault|creek/i);
  });

  test('does not call one smaller file "parts"', () => {
    const line = seedExportPartsNotice('export.zip', 1);

    expect(line).toContain('as one smaller file');
    expect(line).not.toContain('parts');
  });
});

describe('the two size lines', () => {
  test('name different ceilings as different things, so neither contradicts the other', () => {
    const app = SEED_STATUS_LINES.too_large;
    const place = SEED_STATUS_LINES.managed_too_large;

    expect(app).toContain(
      `larger than ${MAX_SEED_DOCUMENT_LABEL}, the largest single file this app sends`,
    );
    expect(place).toContain('where your Corpus is kept');
    expect(app).not.toMatch(/as much as one document can carry/);
  });

  test('the skipped count names no single cause', () => {
    expect(
      seedSummaryLine({
        total: 1,
        landed: 0,
        failed: 0,
        remaining: 0,
        skipped: 1,
        stopped: 0,
        awaitingAnswer: 0,
        staged: 0,
        unconfirmed: 0,
      }),
    ).toBe('0 landed · 0 failed · 0 remaining · 1 skipped');
  });
});

describe('the line a batch’s skipped files fold into (#3882)', () => {
  test('counts each reason in a fixed order, and says nothing when none were skipped', () => {
    expect(seedSkippedFoldLine({ ingested: 4 })).toBeNull();
    expect(
      seedSkippedFoldLine({
        subscriber_data: 1,
        too_large: 2,
        unsafe_name: 1,
        name_collision: 1,
        ingested: 9,
      }),
    ).toBe(
      `5 skipped before sending: 2 larger than ${MAX_SEED_DOCUMENT_LABEL}, 1 with a name that ` +
        "can't be sent, 1 spelled two ways that would overwrite each other, 1 listing who " +
        'received or opened a post.',
    );
  });

  test('offers one file as itself and many by their count', () => {
    expect(seedShowSkippedLabel(1)).toBe('Show the skipped file');
    expect(seedShowSkippedLabel(12)).toBe('Show the 12 skipped files');
  });
});

describe('a phone browser, where leaving the tab pauses the queue (#3811)', () => {
  test('says plainly that the tab has to stay open and in front', () => {
    expect(SEED_KEEP_TAB_OPEN_LINE).toBe(
      'Keep this tab open until it finishes. Switching apps pauses it.',
    );
  });

  test('says on return that it paused and is carrying on', () => {
    expect(SEED_RESUMED_AFTER_AWAY_LINE).toBe('Paused while you were away. Continuing…');
  });

  test('after a discarded page: that it stopped partway, how many landed, and what to do', () => {
    expect(seedStoppedRunLine(11)).toBe(
      'Your last upload stopped partway, after 11 landed. Choose the rest again to send them.',
    );
    expect(seedStoppedRunLine(1)).toContain('after 1 landed');
  });

  test('a run that stopped before anything landed says so, without a zero', () => {
    expect(seedStoppedRunLine(0)).toBe(
      'Your last upload stopped before anything landed. Choose those documents again to send them.',
    );
  });

  test.each([
    SEED_KEEP_TAB_OPEN_LINE,
    SEED_RESUMED_AFTER_AWAY_LINE,
    seedStoppedRunLine(0),
    seedStoppedRunLine(4),
  ])('neither ranks nor shames, nor names the plumbing: %s', (line) => {
    expect(ranksOrShames(line)).toBe(false);
    expect(line).not.toMatch(/corpus|vault|wake lock|suspend/iu);
  });
});

describe('a name already taken by a different document (#3992)', () => {
  test('the two answers, keep both first because it loses nothing', () => {
    expect(SEED_KEEP_BOTH_LABEL).toBe('Keep both');
    expect(SEED_REPLACE_LABEL).toBe('Replace it');
  });

  test('each answer names the file to a screen reader', () => {
    expect(seedKeepBothAccessibilityLabel('notes.md')).toBe(
      'Keep both: add notes.md beside the document of that name already in your Corpus',
    );
    expect(seedReplaceAccessibilityLabel('notes.md')).toBe(
      'Replace it: notes.md replaces the document of that name already in your Corpus',
    );
  });

  test('says where a kept-both document landed', () => {
    expect(seedKeptAsLine('notes (2).md')).toBe('Kept as notes (2).md');
  });

  test('offers one answer for every conflict, counting them', () => {
    expect(seedConflictsLine(3)).toBe(
      '3 documents share a name with a different document already in your Corpus. ' +
        'Nothing was changed. Answer each one, or all of them at once.',
    );
    expect(seedKeepAllLabel(3)).toBe('Keep both for all 3');
    expect(seedReplaceAllLabel(3)).toBe('Replace all 3');
  });
});
