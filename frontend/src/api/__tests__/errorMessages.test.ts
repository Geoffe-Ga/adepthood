/* eslint-env jest */
/* global describe, it, expect */

import { TOTAL_PROGRAM_WEEKS } from '../../constants/program';
import {
  AI_ACCESS_REVOKED_COPY,
  CREDIT_EXHAUSTED_COPY,
  DAILY_GENERATION_LIMIT_COPY,
  formatApiError,
  formatPromoteError,
  GENERATION_IN_PROGRESS_COPY,
  GENERIC_FALLBACK,
  INSUFFICIENT_OFFERINGS_COPY,
  messageForCode,
  UNREACHABLE_MESSAGE,
  USER_FACING_ERROR_MESSAGES,
} from '../errorMessages';
import { ApiError } from '../index';

describe('withdrawal errors preserve their operation context (#3275)', () => {
  it.each([
    'vault_withdrawal_pending',
    'vault_withdrawal_previous_vault',
    'vault_withdrawal_disconnected_vault',
    'vault_withdrawal_unrecorded_vault',
  ])('does not turn an Intimate withdrawal into deletion or editing lock: %s', (code) => {
    const copy = messageForCode(code);
    expect(copy).not.toMatch(/set to be deleted|can't be edited|delete the page here only/i);
    expect(copy).toMatch(/not.*confirmed|cannot.*confirm|can't.*confirm/i);
  });
});

describe('USER_FACING_ERROR_MESSAGES', () => {
  it('covers every backend error code the backend emits', () => {
    // This set is the source of truth for what backend codes ship to clients.
    // Keep it in sync with backend/src/errors.py and every router's
    // HTTPException details. If the backend adds a new code, add its
    // user-facing copy to ``errorMessages.ts`` and list it here.
    const expectedCodes = [
      // auth
      'invalid_credentials',
      'password_too_short',
      'password_too_long',
      'unauthorized',
      // gumroad license verification on signup
      'invalid_license',
      'license_required',
      'too_many_license_attempts',
      'license_verification_unavailable',
      // google oauth exchange
      'needs_license',
      'invalid_oauth_token',
      // admin gate
      'admin_required',
      // resource not found
      'user_not_found',
      'stage_not_found',
      'content_not_found',
      'practice_not_found',
      'habit_not_found',
      'journal_entry_not_found',
      'goal_not_found',
      'goal_group_not_found',
      'prompt_not_found',
      'user_practice_not_found',
      'practice_tag_not_found',
      // forbidden / ownership
      'forbidden',
      'not_owner',
      // validation / state
      'cannot_go_backwards',
      'already_responded',
      'practice_not_approved',
      'stage_locked',
      'stage_number_mismatch',
      'active_practice_exists_for_stage',
      'habits_must_not_be_empty',
      'vault_withdrawal_pending',
      'vault_withdrawal_previous_vault',
      'vault_withdrawal_disconnected_vault',
      'vault_withdrawal_unrecorded_vault',
      'journal_entry_deletion_pending',
      // promoted quotes (#3059, owner decision R5-2)
      'quote_source_restricted',
      // a letter promote or list on a note whose letter is gone (#3658)
      'letter_not_found',
      // wallet
      'payment_required',
      'insufficient_offerings',
      'essay_price_unacknowledged',
      // a revoked entitlement restricts AI features only (#1938, B21 E1)
      'ai_access_revoked',
      // generation guardrails (#623)
      'generation_in_progress',
      'daily_generation_limit_reached',
      'generation_guard_unavailable',
      'llm_key_required',
      'vault_key_required',
      'invalid_llm_api_key_format',
      // permanently exhausted provider balance on the caller's own key
      'llm_credit_exhausted',
      // streaming / rate limits / network
      'rate_limit_exceeded',
      'llm_provider_error',
      'reflection_source_unavailable',
      'malformed_stream_frame',
      'incomplete_stream',
      'network_error',
    ];
    for (const code of expectedCodes) {
      expect(USER_FACING_ERROR_MESSAGES[code]).toBeTruthy();
    }
  });

  it('never exposes raw snake_case to users', () => {
    for (const [code, message] of Object.entries(USER_FACING_ERROR_MESSAGES)) {
      // The literal snake_case code must not appear verbatim in the copy
      // (it would defeat the entire point of the mapping). The key
      // ``'Database unavailable'`` is already a human string, so skip it.
      if (code === 'Database unavailable') continue;
      expect(message).not.toMatch(new RegExp(`\\b${code}\\b`));
    }
  });

  it('gives messages that start with a capital letter', () => {
    for (const message of Object.values(USER_FACING_ERROR_MESSAGES)) {
      expect(message[0]).toMatch(/[A-Z"]/);
    }
  });

  it('gives messages that end with punctuation (not a trailing period-less phrase)', () => {
    for (const message of Object.values(USER_FACING_ERROR_MESSAGES)) {
      expect(message).toMatch(/[.!?]$/);
    }
  });
});

/**
 * A promote from a reading (#3660): the same backend codes mean something
 * narrower on these routes than they do app-wide, so the copy names the
 * chapter or the letter the reader was quoting from.
 */
describe('formatPromoteError', () => {
  it('tells a reader promoting from a chapter that is not open to them yet', () => {
    const copy = formatPromoteError(new ApiError(404, 'content_not_found'), 'course');

    expect(copy).toMatch(/^This chapter isn't open to you yet/);
    expect(copy).not.toBe(messageForCode('content_not_found'));
  });

  it('tells a reader promoting from a letter on an Intimate page why it stays put', () => {
    const copy = formatPromoteError(new ApiError(409, 'quote_source_restricted'), 'letter');

    expect(copy).toMatch(/page this letter answered is marked Intimate/);
    expect(copy).toMatch(/Nothing was changed\.$/);
  });

  it('says plainly when a letter can no longer be quoted', () => {
    expect(formatPromoteError(new ApiError(404, 'letter_not_found'), 'letter')).toBe(
      "This letter can't be quoted any more. Nothing was changed.",
    );
  });

  it('keeps the app-wide copy on an entry, where these codes mean what they always meant', () => {
    const restricted = new ApiError(409, 'quote_source_restricted');

    expect(formatPromoteError(restricted, 'entry')).toBe(formatApiError(restricted));
  });

  it.each([
    ['course', new ApiError(422, 'anchor_out_of_range')],
    ['letter', new ApiError(500, 'internal_error')],
    ['course', new TypeError('Failed to fetch')],
    ['letter', null],
  ] as const)('falls through to formatApiError for anything else (%s)', (kind, err) => {
    expect(formatPromoteError(err, kind)).toBe(formatApiError(err));
  });
});

describe('practice-selection codes (BUG-PRACTICE-012)', () => {
  it('maps stage_locked to actionable copy instead of the generic 403 wall', () => {
    const err = new ApiError(403, 'stage_locked');
    const msg = formatApiError(err);
    expect(msg).toMatch(/this stage hasn't opened yet/i);
    expect(msg).not.toMatch(/don't have access/i);
  });

  it('keeps stage_locked copy stage-generic since it now guards logging, not selection', () => {
    const msg = messageForCode('stage_locked');
    expect(msg).not.toMatch(/practice/i);
  });

  it('maps stage_number_mismatch to stage-specific guidance', () => {
    expect(messageForCode('stage_number_mismatch')).toMatch(/different stage/i);
  });

  it('maps the transient replace conflict to a retry prompt', () => {
    const err = new ApiError(409, 'active_practice_exists_for_stage');
    expect(formatApiError(err)).toMatch(/try (switching )?again/i);
  });
});

describe('practice tag codes', () => {
  // ``errors.not_found`` builds every 404 detail as ``<resource>_not_found``,
  // so the tag router's ``not_found("practice_tag")`` reaches the client as
  // ``practice_tag_not_found``. Keying the copy on the bare resource name made
  // it unreachable and dropped every missing-tag 404 into the generic
  // fallback, which says nothing about tags.
  it('names the tag on a 404 rather than falling through to the generic copy', () => {
    const message = formatApiError(new ApiError(404, 'practice_tag_not_found'));
    expect(message).toMatch(/that tag/i);
    expect(message).not.toBe(formatApiError(new ApiError(404, 'no_such_code_exists')));
  });
});

describe('gumroad license codes', () => {
  // ``invalid_license`` is deliberately indistinguishable from a duplicate
  // email and from a key another account already redeemed (anti-enumeration),
  // so the copy must not claim to know which happened.
  it('maps invalid_license to the approved ambiguous copy', () => {
    expect(messageForCode('invalid_license')).toBe(
      "We couldn't verify that key — double-check it against your Gumroad receipt.",
    );
  });

  // ADR 0008: a key may be bought for someone else, so the copy must never
  // send a gift recipient checking that the key "matches" their email.
  it('does not tell the user the key must match their email', () => {
    expect(messageForCode('invalid_license')).not.toMatch(/email/i);
  });

  it('does not tell the user their email is already registered', () => {
    expect(messageForCode('invalid_license')).not.toMatch(/already (registered|have an account)/i);
  });

  it.each([
    ['license_required'],
    ['too_many_license_attempts'],
    ['license_verification_unavailable'],
    ['password_too_long'], // pragma: allowlist secret
  ])('gives %p actionable, snake_case-free copy', (code) => {
    const message = messageForCode(code);

    expect(message).toBeTruthy();
    expect(message).not.toMatch(/[a-z]_[a-z]/);
    expect(message).toMatch(/[.!?]$/);
  });

  it('tells the user the outage is transient rather than their fault', () => {
    expect(messageForCode('license_verification_unavailable')).toMatch(/try again/i);
  });

  it('names the concrete password ceiling so the user can act', () => {
    expect(messageForCode('password_too_long')).toMatch(/64/); // pragma: allowlist secret
  });
});

describe('google oauth codes', () => {
  // The backend collapses every non-cryptographic refusal (no license, bad
  // license, unverified email, no email claim, disabled account) into one
  // byte-identical 409. The copy must not reconstruct the distinction the
  // wire format deliberately destroyed.
  it.each([['email'], ['account'], ['verified'], ['disabled'], ['deleted']])(
    'never names %p as the cause of a needs_license refusal',
    (word) => {
      expect(messageForCode('needs_license')).not.toMatch(new RegExp(word, 'i'));
    },
  );

  it('points the user at their license key as the next action', () => {
    expect(messageForCode('needs_license')).toMatch(/license key/i);
  });

  it('gives invalid_oauth_token retry-shaped copy rather than a license prompt', () => {
    const message = messageForCode('invalid_oauth_token');

    expect(message).toBeTruthy();
    expect(message).not.toMatch(/license/i);
    expect(message).toMatch(/try again/i);
  });

  it.each([['needs_license'], ['invalid_oauth_token']])(
    'gives %p snake_case-free copy that ends in punctuation',
    (code) => {
      const message = messageForCode(code);

      expect(message).not.toMatch(/[a-z]_[a-z]/);
      expect(message).toMatch(/[.!?]$/);
    },
  );

  it('routes the 409 through formatApiError rather than the generic conflict copy', () => {
    const message = formatApiError(new ApiError(409, 'needs_license'));

    expect(message).toBe(messageForCode('needs_license'));
    expect(message).not.toMatch(/refresh and try again/i);
  });
});

// ``invalid_oauth_token`` is the single 401 detail behind BOTH oauth routes
// (Google and Apple), so copy that names one provider misattributes half the
// failures — a user who tapped Apple must not be told Google failed.
describe('oauth credential copy is provider-neutral', () => {
  it.each([[/google/i], [/apple/i]])('never names %p as the provider', (provider) => {
    expect(USER_FACING_ERROR_MESSAGES.invalid_oauth_token).not.toMatch(provider);
  });

  it('still says a sign-in failed verification and invites a retry', () => {
    const copy = USER_FACING_ERROR_MESSAGES.invalid_oauth_token;

    expect(copy).toMatch(/sign-in/i);
    expect(copy).toMatch(/try again/i);
  });
});

describe('messageForCode', () => {
  it('returns the mapped copy for a known code', () => {
    expect(messageForCode('invalid_credentials')).toContain('email and password');
  });

  it('returns undefined for an unknown code', () => {
    expect(messageForCode('totally_made_up')).toBeUndefined();
  });

  it('returns undefined for empty / null inputs', () => {
    expect(messageForCode('')).toBeUndefined();
    expect(messageForCode(null)).toBeUndefined();
    expect(messageForCode(undefined)).toBeUndefined();
  });
});

describe('formatApiError', () => {
  it('translates an ApiError with a known detail code', () => {
    const err = new ApiError(401, 'invalid_credentials');
    expect(formatApiError(err)).toContain('email and password');
  });

  it('uses caller-supplied fallback over status default when the code is unknown', () => {
    const err = new ApiError(400, 'some_new_unmapped_code');
    expect(formatApiError(err, { fallback: 'Could not save practice.' })).toBe(
      'Could not save practice.',
    );
  });

  // Deliberately beside the 400 case above rather than replacing it: the auth
  // screens narrow 422 for themselves with a ``statusOverrides`` entry, and this
  // is the pin that the narrowing lives in that hook and never leaked into the
  // shared chain, where twenty other consumers still rely on their own fallback.
  it('still prefers the caller fallback over the 422 status default', () => {
    const err = new ApiError(422, 'some_new_unmapped_code');
    expect(formatApiError(err, { fallback: 'Could not save practice.' })).toBe(
      'Could not save practice.',
    );
  });

  it('uses status override when provided', () => {
    const err = new ApiError(404, 'some_unmapped_code');
    expect(
      formatApiError(err, { statusOverrides: { 404: 'Nothing here, pull to refresh.' } }),
    ).toBe('Nothing here, pull to refresh.');
  });

  it('falls back to status-code copy when detail is unknown and no fallback set', () => {
    const err = new ApiError(503, 'some_unmapped_code');
    expect(formatApiError(err)).toMatch(/down for a moment/i);
  });

  it('prefers a known code over a status override', () => {
    // The contract: known codes are never overridden by status — users
    // should see consistent copy regardless of which screen raised them.
    const err = new ApiError(402, 'insufficient_offerings');
    const result = formatApiError(err, {
      statusOverrides: { 402: 'This should not be used.' },
    });
    expect(result).toBe(INSUFFICIENT_OFFERINGS_COPY);
  });

  it('returns GENERIC_FALLBACK for null/undefined inputs with no fallback', () => {
    expect(formatApiError(null)).toBe(GENERIC_FALLBACK);
    expect(formatApiError(undefined)).toBe(GENERIC_FALLBACK);
  });

  it('returns caller fallback when input is null/undefined', () => {
    expect(formatApiError(null, { fallback: 'Sign in failed.' })).toBe('Sign in failed.');
  });

  it('ignores the generic ApiError synthetic message and uses the fallback instead', () => {
    // ApiError.message is ``Request failed with status N: detail`` — that's
    // debug text, never copy we want to show users.
    const err = new ApiError(500, 'some_unmapped_code');
    expect(formatApiError(err, { fallback: 'Could not save.' })).toBe('Could not save.');
  });

  it('accepts plain ``{ detail }`` objects (e.g. AuthContext rejections)', () => {
    const plain = { detail: 'password_too_short' };
    expect(formatApiError(plain)).toContain('at least 8 characters');
  });

  it('uses a readable ``.message`` when no detail, status, or fallback is given', () => {
    const err = new Error('SecureStore is not available on this device.');
    expect(formatApiError(err)).toBe('SecureStore is not available on this device.');
  });

  // A failed ``fetch`` rejects with a TypeError whose message differs by engine:
  // "Load failed" (iOS Safari/WebKit), "Failed to fetch" (Chrome/Blink),
  // "NetworkError when attempting to fetch resource." (Firefox), "Network
  // request failed" (React Native). These are cryptic — surface friendly copy
  // instead of leaking the raw engine string to users.
  //
  // The copy says the server was not reached and stops there (#2661). The same
  // rejection is what a browser produces for a request it blocked on CORS, so
  // diagnosing it as the device being offline is a guess, and it was wrong for
  // the developer whose local build was served from an origin the allow-list
  // did not name. The offline claim now belongs to the ``network_error`` code,
  // which the client raises only behind its own connectivity signal — see
  // corsRejectionIsNotOffline.test.ts for both arms.
  it.each([
    ['Load failed'],
    ['Failed to fetch'],
    ['NetworkError when attempting to fetch resource.'],
    ['Network request failed'],
    ['The network connection was lost.'],
    ['The Internet connection appears to be offline.'],
  ])('maps the fetch network TypeError %p to friendly unreachable copy', (message) => {
    const result = formatApiError(new TypeError(message));
    expect(result).not.toBe(message); // never leak the raw engine string
    expect(result).toBe(UNREACHABLE_MESSAGE);
    expect(result).not.toMatch(/offline/i); // never diagnose what we cannot see
  });
});

describe('rate_limit_exceeded copy is surface-neutral', () => {
  // The backend emits one shared `rate_limit_exceeded` for every limiter
  // (`main.py:424`, registered app-wide at `:599`), and those limiters span
  // BotMason chat at 5/minute through auth routes at 1/minute and 10/hour. Copy
  // that names any one surface is wrong on all the others -- a user tripping the
  // signup limiter was told about sending chat messages to BotMason.
  const copy = USER_FACING_ERROR_MESSAGES.rate_limit_exceeded ?? '';

  it('names no product surface, since every limiter shares this code', () => {
    expect(copy).not.toMatch(/botmason/i);
    expect(copy).not.toMatch(/message/i);
    expect(copy).not.toMatch(/chat/i);
  });

  it('quotes no specific limit, since the limiters disagree', () => {
    // The old copy said "10 messages per minute" -- wrong even for BotMason,
    // whose own decorator is 5/minute.
    expect(copy).not.toMatch(/\d+\s*(per|\/)\s*(minute|hour)/i);
    expect(copy).not.toMatch(/\d+\s+messages/i);
  });

  it('stays non-coercive, per "you choose your depth"', () => {
    // No scolding and no urgency: hitting a limiter is not a transgression.
    expect(copy).not.toMatch(/too many|slow down|stop|must|immediately|warning/i);
  });

  it('still tells the user what happened and that waiting resolves it', () => {
    expect(copy).toBeTruthy();
    expect(copy).toMatch(/again|moment|minute|shortly/i);
  });
});

describe('revoked entitlement (AI features only, #1938 B21 E1)', () => {
  // What the reader sees: formatApiError, the call a screen actually makes.
  const message = formatApiError(new ApiError(403, 'ai_access_revoked'));

  it('gets its own copy, not the generic 403 wall or a wallet refill', () => {
    expect(message).toBe(AI_ACCESS_REVOKED_COPY);
    expect(message).not.toBe(formatApiError(new ApiError(403, 'forbidden')));
    expect(message).not.toBe(INSUFFICIENT_OFFERINGS_COPY);
  });

  it('says plainly that the journal, export and deletion are unaffected', () => {
    expect(message).toMatch(/journal/i);
    expect(message).toMatch(/export/i);
    expect(message).toMatch(/delete/i);
    expect(message).toMatch(/nothing was charged/i);
  });

  it('carries no price, purchase prompt or pressure', () => {
    expect(message).not.toMatch(
      /\$|price|buy|purchase|upgrade|renew|subscribe|credits|don't miss|now\b/i,
    );
  });
});

describe('exhausted provider balance (permanent, not transient)', () => {
  // The copy that must NOT be reused: a permanent billing refusal presented as
  // a connectivity blip sends the reader back to a retry button forever.
  const PROVIDER_TROUBLE_COPY =
    "BotMason can't reach the AI service it runs on right now. Give it a moment and tap retry.";
  const TRANSIENT_503_COPY = "We're down for a moment. Give it a minute, then try again.";
  const MONTHLY_ALLOTMENT_COPY =
    "You've used up this month's free BotMason messages. Add your own API key in Settings, or wait for next month's fresh batch.";

  // Anything a provider said, or anything that identifies the account or the
  // key, is for the operator's log and never for the reader.
  const PROVIDER_INTERNALS =
    /insufficient_quota|credit balance is too low|Plans & Billing|exceeded your current quota|sk-|req_[0-9a-zA-Z]|\b(?:400|402|429|502|503)\b|api\.openai\.com|api\.anthropic\.com/i;

  // "Try again", "retry", "give it a moment" are all promises this condition
  // cannot keep. Waiting never refills an account.
  const RETRY_AFFORDANCE = /try again|tap retry|give it a moment|in a moment|temporarily/i;

  it("gives the caller's own spent key its own copy, not the connectivity blip", () => {
    const message = formatApiError(new ApiError(402, 'llm_credit_exhausted'));
    expect(message).not.toBe(PROVIDER_TROUBLE_COPY);
    expect(message).not.toBe(MONTHLY_ALLOTMENT_COPY);
    expect(message.length).toBeGreaterThan(0);
  });

  it('has no copy for the retired server-key balance: the server key never pays (#3067)', () => {
    expect(USER_FACING_ERROR_MESSAGES).not.toHaveProperty('llm_service_credit_exhausted');
    // Were it ever emitted again, it would read as any other brief outage.
    expect(formatApiError(new ApiError(503, 'llm_service_credit_exhausted'))).toBe(
      TRANSIENT_503_COPY,
    );
  });

  // The three assertions below all read the RENDERED string, not the raw map.
  // ``formatApiError`` is what a screen actually calls, and it has six fallback
  // rungs beneath the map -- so a lookup that silently misses still returns
  // plausible copy from one of them. Asserting on ``messageForCode`` would step
  // over exactly the rungs that made the original bug invisible.
  const rendered = {
    caller: () => formatApiError(new ApiError(402, 'llm_credit_exhausted')),
  };

  it('renders the intended copy rather than falling through to a status default', () => {
    expect(rendered.caller()).toBe(CREDIT_EXHAUSTED_COPY);
  });

  it('offers no retry affordance, since retrying can never work', () => {
    expect(rendered.caller()).not.toMatch(RETRY_AFFORDANCE);
  });

  it('leaks no provider internals, account reference, or key material', () => {
    expect(rendered.caller()).not.toMatch(PROVIDER_INTERNALS);
  });
});

describe('generation guardrail refusals (#623)', () => {
  // Decision record §1 ratifies "maximum 2 concurrent generations/user" and a
  // "configurable launch ceiling of 100 charged generations/day/user". The copy
  // tells the writer why and when, promises nothing beyond that, and quotes no
  // number (the ceiling is operator-configurable).
  const guardrailCopies = [GENERATION_IN_PROGRESS_COPY, DAILY_GENERATION_LIMIT_COPY];

  it('maps each refusal detail to its own copy', () => {
    expect(messageForCode('generation_in_progress')).toBe(GENERATION_IN_PROGRESS_COPY);
    expect(messageForCode('daily_generation_limit_reached')).toBe(DAILY_GENERATION_LIMIT_COPY);
    expect(GENERATION_IN_PROGRESS_COPY).not.toBe(DAILY_GENERATION_LIMIT_COPY);
  });

  it('formats a 429 by its detail, not the generic per-minute copy', () => {
    const busy = new ApiError(429, 'generation_in_progress');
    const daily = new ApiError(429, 'daily_generation_limit_reached');
    expect(formatApiError(busy)).toBe(GENERATION_IN_PROGRESS_COPY);
    expect(formatApiError(daily)).toBe(DAILY_GENERATION_LIMIT_COPY);
  });

  it('says the daily limit resets at midnight UTC, and puts that in evening terms', () => {
    expect(DAILY_GENERATION_LIMIT_COPY).toMatch(/midnight UTC/);
    expect(DAILY_GENERATION_LIMIT_COPY).toMatch(/evening/i);
    expect(DAILY_GENERATION_LIMIT_COPY).toMatch(/today/i);
    // A tap is not a "request": the reader never issued one.
    expect(DAILY_GENERATION_LIMIT_COPY).not.toMatch(/request/i);
  });

  it('tells the in-progress writer to ask again once the current one finishes', () => {
    expect(GENERATION_IN_PROGRESS_COPY).toMatch(/already/i);
    expect(GENERATION_IN_PROGRESS_COPY).toMatch(/ask again/i);
    expect(GENERATION_IN_PROGRESS_COPY).toMatch(/finish/i);
  });

  it('says nothing was charged, quotes no number, and promises nothing unlimited', () => {
    for (const copy of guardrailCopies) {
      expect(copy).toMatch(/nothing was charged/i);
      expect(copy).not.toMatch(/\d/);
      expect(copy).not.toMatch(/unlimited|free|\$|price|offering/i);
    }
  });

  it('leaves the generic per-minute copy unchanged', () => {
    expect(USER_FACING_ERROR_MESSAGES.rate_limit_exceeded).toBe(
      "That's a lot all at once. Give it a moment and try again.",
    );
    expect(formatApiError(new ApiError(429, 'rate_limit_exceeded'))).toBe(
      USER_FACING_ERROR_MESSAGES.rate_limit_exceeded,
    );
  });
});

describe('vault-bound reflection refusal (#3061)', () => {
  const copy = formatApiError(new ApiError(503, 'reflection_source_unavailable'));

  it('maps the refusal to its own copy rather than the generic server error', () => {
    expect(copy).toBe(USER_FACING_ERROR_MESSAGES.reflection_source_unavailable);
    expect(copy).not.toBe(USER_FACING_ERROR_MESSAGES.llm_provider_error);
  });

  it('says the pass was not charged and the entry is intact', () => {
    expect(copy).toMatch(/nothing was charged/);
    expect(copy).toMatch(/entry is saved/);
  });

  it('makes no claim about where writing is or is not processed', () => {
    expect(copy).not.toMatch(/vault|local|device|cloud|never leaves|boundary|private/i);
  });
});

describe('payer refusals say how to proceed (#3096)', () => {
  // With no personal key and nothing to pay with, every AI feature is refused
  // before anything is spent. A refusal that names no way forward is a dead end,
  // so each one says what to do and that nothing was charged.
  it('an empty wallet names both remedies: credits, or a key of your own', () => {
    const copy = messageForCode('insufficient_offerings');

    expect(copy).toMatch(/credits/iu);
    expect(copy).toMatch(/API key/u);
    expect(copy).toMatch(/Settings/u);
    expect(copy).toMatch(/nothing was charged/iu);
  });

  it('a server with nothing credits could buy asks for a key, and charges nothing', () => {
    const copy = messageForCode('llm_key_required');

    expect(copy).toMatch(/API key/u);
    expect(copy).toMatch(/Settings/u);
    expect(copy).toMatch(/nothing was charged/iu);
  });
});

describe('program start refusals say what to do instead (#3097)', () => {
  it.each([
    ['program_start_in_future', 422, /further ahead than a start date can be set/i],
    ['program_start_too_early', 422, /earliest/i],
    ['program_start_fixed_after_first_cycle', 409, /begin again/i],
    ['pass_start_before_current_pass', 422, /before the pass you.re in/i],
  ])('maps %s to plain copy', (code, status, pattern) => {
    const message = formatApiError(new ApiError(status, code));
    expect(message).toMatch(pattern);
    expect(message).not.toMatch(/_/);
  });

  it('says a future start may now be set, up to one program ahead (#3728)', () => {
    const message = formatApiError(new ApiError(422, 'program_start_in_future'));
    // The old copy said "today or earlier", which a future pick now contradicts.
    expect(message).not.toMatch(/today or earlier/i);
    expect(message).toMatch(new RegExp(`${TOTAL_PROGRAM_WEEKS} weeks`));
  });

  it('says a begin-again with no finished cycle changed nothing (#3728)', () => {
    const message = formatApiError(new ApiError(409, 'cycle_not_complete'));
    expect(message).toMatch(/still under way/i);
    expect(message).toMatch(/nothing (has )?changed/i);
  });
});
