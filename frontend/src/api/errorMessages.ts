/**
 * Centralised translation of backend error codes and network failures to
 * **user-facing** messages.
 *
 * Philosophy: an error message is not a debug log. It's the last thing the
 * user reads before deciding whether to self-serve, retry, or give up. Every
 * message in this file should:
 *
 *  1. Name what happened in plain language (no snake_case, no jargon).
 *  2. Tell the user exactly what they can do next.
 *  3. Avoid shame ("oops", "sorry") — people just want to get unstuck.
 *
 * The backend returns stable snake_case ``detail`` strings (see
 * ``backend/src/errors.py``) as an API contract. This module is the single
 * place that turns those contract strings into copy that a real person can
 * act on. If you add a new backend error code, add its translation here too.
 */
import { TOTAL_PROGRAM_WEEKS } from '../constants/program';

import { isDeviceKnownOffline } from './networkSignal';

import { ApiError, ApiTimeoutError, ApiValidationError } from './index';
import type { PromotedQuoteSourceKind } from './index';

// Shared copy fragments — duplicated strings trip sonarjs/no-duplicate-string
// and, more importantly, drift when we eventually tweak the tone.
const PULL_TO_REFRESH = 'Pull down to refresh and try again.';
const CHECK_CONNECTION = 'Check your connection and try again.';
const PROVIDER_TROUBLE =
  "BotMason can't reach the AI service it runs on right now. Give it a moment and tap retry.";
const SESSION_EXPIRED =
  "You've been signed out for now. Sign back in to pick up where you left off.";
const NO_ACCESS = "You don't have access to this.";
// The backend caps at 64 characters so bcrypt's 72-byte limit can never
// silently truncate. Naming the ceiling turns "try again" into a fix. // pragma: allowlist secret
const PASSWORD_TOO_LONG =
  'That password is longer than we can store. Shorten it to 64 characters or fewer.';
// Shared by the signup form's ``license_required`` and the social exchanges'
// ``needs_license`` so the two roads to "we need your key" read identically.
const ADD_LICENSE_KEY = 'Add the license key from your Gumroad receipt to continue.';
// One wallet (#623). Since ADR 0009 phase (a) (#3067) it pays only for a
// reading or letter the writer's vault answers; page reading needs the
// writer's own key. Shared by the ``payment_required`` code and the bare 402
// fallback so a spent month reads the same whichever road reported it.
/**
 * The two payer refusals (#3096). Every AI feature -- a reading, a letter,
 * completion checks, a page read -- is refused before anything is spent unless a
 * key of the writer's own or BotMason credits can pay for it. Each line names the
 * way forward and says nothing was charged. Exported so the transcription
 * surface, which keeps its own closed taxonomy, renders the same words.
 *
 * Since ADR 0009 phase (a) (#3067) credits pay only when the writer's vault
 * answers a reading or letter; page reading goes to the app's provider and
 * needs the writer's own key. Owner-approved wording
 * (#3262); it makes no privacy promise (B24, #3076 gates those).
 */
export const INSUFFICIENT_OFFERINGS_COPY =
  "You're out of BotMason credits, so nothing was charged. Credits pay for readings and letters your Corpus writes; page reading needs your own OpenAI or Anthropic API key, which you can add in Settings.";
// Owner-approved wording (ADR 0009 phase (a), #3067; #3262): says plainly that
// credits no longer pay for cloud AI. No privacy promise; B24 (#3076) gates those.
/**
 * A vault-bound reading or letter whose vault relayed the writer's own API key
 * and whose AI provider turned that key down (Creek contract 0.28). Unlike the
 * retryable ``reflection_source_unavailable`` it never says to wait: the same
 * key fails the same way, so the copy names who refused, what was spared and
 * the one remedy. It names no status, never repeats the key or the provider's
 * words, and matches the Settings key-rejected notice's voice.
 */
export const REFLECTION_KEY_REJECTED_COPY =
  'Your AI provider turned down your own API key, so nothing was charged. Your entry is saved. Replace the key in Settings → API key, then try again.';
export const LLM_KEY_REQUIRED_COPY =
  "BotMason's cloud AI needs an API key of your own — credits don't pay for it — so nothing was charged. Add your OpenAI or Anthropic key in Settings to continue.";
// Owner-approved wording (#1938, B21 E1; #3262): a revoked entitlement -- a
// refund, a dispute, a membership that ended, or an operator's revocation -- restricts
// AI features only. Plain and non-pressuring under "you choose your depth": it
// says what stopped and what did not, and offers no price, purchase or refill,
// since credits are not what is missing.
export const AI_ACCESS_REVOKED_COPY =
  "BotMason can't do this on the app's allowance any more, because this account's APTITUDE membership is no longer active. Nothing was charged. Your journal, the course, your habits and your practice are all still here, and you can export or delete your data whenever you like.";
// Owner-approved wording (#3501, 2026-10-24; #3262): a managed vault with no
// shared pool writes only with the writer's own key. Refused before any charge
// and permanent until a key is added, so it names the remedy and never asks the
// writer to wait.
export const VAULT_KEY_REQUIRED_COPY =
  'Your Corpus writes reflections and letters only with your own API key for now, so nothing was charged. Add your OpenAI or Anthropic key in Settings to continue.';

const MONTHLY_FREE_MESSAGES_USED =
  "You've used up this month's free BotMason messages. Add your own API key in Settings, or wait for next month's fresh batch.";

/**
 * A spent provider balance on the writer's own key. It offers no retry: waiting
 * refills nothing, so "give it a moment and try again" is a promise this
 * condition cannot keep. Exported so the transcription surface, which keeps its
 * own closed error taxonomy, renders this story from the same words rather than
 * a second copy. The server's own key never pays for anyone's writing (ADR 0009
 * phase (a), #3067), so the shared-balance sibling this once had is retired.
 */
export const CREDIT_EXHAUSTED_COPY =
  "The account behind your API key has run out of credit, so BotMason can't run. Top it up with whoever issued the key (OpenAI or Anthropic), or paste a different key in Settings.";

/**
 * The generation guardrails' refusals (#623). Decision record §1 ratifies
 * "maximum 2 concurrent generations/user" and a "configurable launch ceiling of
 * 100 charged generations/day/user"; the server answers each with its own 429
 * detail, because the honest remedy differs: wait for the one already being
 * written, or come back after midnight UTC. Neither quotes a number (the
 * ceiling is operator-configurable), and both say the refusal cost nothing,
 * which the server guarantees. Exported so the essay surface can tell the
 * daily one apart and withhold a retry that cannot succeed before midnight.
 */
export const GENERATION_IN_PROGRESS_COPY =
  'BotMason is already writing for you, and nothing was charged for this request. Ask again once that finishes.';
export const DAILY_GENERATION_LIMIT_COPY =
  "You've hit today's limit for new readings and letters, and nothing was charged. A fresh day's worth opens at midnight UTC — that's evening in the Americas.";

/**
 * Map of backend ``detail`` strings (see ``backend/src/errors.py`` and each
 * router) to the copy we show the user. Keep keys in sync with the backend
 * and grouped by domain for easy scanning.
 */
export const USER_FACING_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  // --- Authentication --------------------------------------------------
  invalid_credentials:
    "That email and password don't match an account we have. Double-check both fields, or tap Sign Up if you're new.",
  password_too_short: 'Pick a password that is at least 8 characters long.', // pragma: allowlist secret
  password_too_long: PASSWORD_TOO_LONG, // pragma: allowlist secret
  unauthorized: SESSION_EXPIRED,
  // BUG-API-018: distinct copy when the request was anonymous in the
  // first place -- "your session expired" implies a session that was
  // never there.  Surfaced via the ``not_authenticated`` reason from
  // the API client's 401 classifier.
  not_authenticated: 'Sign in to use this part of the app.',
  // ``invalid_token`` is what the API client surfaces when the server
  // rejects a stored token outright (forged / revoked).  Treat as a
  // hard sign-back-in rather than a transient session lapse.
  invalid_token: 'You have been signed out for security. Sign in again to continue.',
  // Linking a Workshop account in Settings (#4058).
  invalid_workshop_session: 'That did not go through, so nothing was linked. Try again.',
  // Signing in with a Workshop account from the log-in screen (ADR 0016).
  workshop_sign_in_failed: 'That sign-in did not go through. Try again, or use your email instead.',
  workshop_sign_in_not_linked:
    'That Workshop account is not linked to Adepthood yet. Sign in the way you usually do, then link it in Settings.',
  workshop_account_in_use:
    'That Workshop account is linked to another Adepthood account. Unlink it there first, or sign in to the Workshop with a different one.',
  workshop_account_already_linked:
    'You are linked to a different Workshop account. Unlink that one first.',
  workshop_account_not_linked:
    'Your Workshop account is no longer linked, so Habit Goblin is off. Link it first, then turn this on.',
  only_way_to_sign_in:
    'Your Workshop account is your only way to sign in, so it stays linked. Set a password from the sign-in screen first.',
  // BUG-AUTH-002: synthesised by AuthContext when the backend returns the user_id=0 anti-enumeration sentinel.
  email_in_use:
    'That email may already be registered. Try logging in, or use a different email to sign up.',

  // --- Gumroad license verification (signup) ---------------------------
  // ``invalid_license`` is deliberately indistinguishable from "this email is
  // already registered" and from "this key is already redeemed by another
  // account" on the wire (anti-enumeration), so the copy must not claim to
  // know which happened. It must not mention the email either: a key may have
  // been bought for someone else (ADR 0008), so "matches the email" would send
  // a gift recipient looking for a mistake that is not one.
  invalid_license: "We couldn't verify that key — double-check it against your Gumroad receipt.",
  license_required: ADD_LICENSE_KEY,
  too_many_license_attempts:
    "That's several tries in a row. Give it an hour, then try again with the key from your receipt.",
  license_verification_unavailable:
    "We can't reach Gumroad to check your key right now. Nothing is lost — give it a few minutes and try again.",

  // --- Social sign-in exchange (Google, Apple) --------------------------
  // The backend collapses every non-cryptographic refusal — no license, a bad
  // license, an unverified or absent email, a disabled account — into one
  // byte-identical 409 so the endpoint cannot be used to enumerate accounts.
  // This copy must not reconstruct the distinction the wire format destroyed:
  // it names the only step the user can actually take and nothing else.
  needs_license: ADD_LICENSE_KEY,
  // 401 means the OAuth credential itself failed verification (expired,
  // replayed, wrong audience) — nothing about the user's account or purchase,
  // so the remedy is simply another sign-in attempt. Both providers' routes
  // return this one detail, so the copy must not name either of them: telling
  // an Apple user that Google failed misattributes half of these failures.
  invalid_oauth_token: 'That sign-in could not be verified. Try again in a moment.',

  // --- Admin -----------------------------------------------------------
  admin_required: 'Only admins can do this.',

  // --- Timer-fed habits (#3150, #3154) ----------------------------------
  linked_habit_unit_not_allowed:
    'A timer logs this habit, so it counts in minutes or sessions only. Choose one of those.',
  linked_habit_frequency_unit_not_allowed:
    'A timer logs this habit, so its goal counts per day or per week only. Choose one of those.',

  // --- Resource not found ----------------------------------------------
  stage_not_found: `We couldn't find that stage. ${PULL_TO_REFRESH}`,
  content_not_found: `We couldn't find that lesson. Try opening it again from the stage overview.`,
  practice_not_found: `We couldn't find that practice. ${PULL_TO_REFRESH}`,
  habit_not_found: `We couldn't find that habit — it may have been deleted. ${PULL_TO_REFRESH}`,
  journal_entry_not_found:
    "We couldn't find that journal entry. It may have been deleted from another device.",
  marginalia_not_found:
    "We couldn't find that margin note. It may have been removed when the entry changed.",
  goal_not_found: `We couldn't find that goal. ${PULL_TO_REFRESH}`,
  goal_group_not_found: `We couldn't find that goal group. ${PULL_TO_REFRESH}`,
  prompt_not_found:
    "This week's prompt isn't ready yet. Check back in a few minutes, or pull down to refresh.",
  user_practice_not_found:
    "We couldn't find your practice selection. Pick a practice again to continue.",
  practice_tag_not_found: `We couldn't find that tag — it may have been deleted. ${PULL_TO_REFRESH}`,
  user_not_found: "We couldn't find your account. Sign out and sign back in to reconnect.",

  // --- Permission / ownership ------------------------------------------
  forbidden: `${NO_ACCESS} If you think this is a mistake, sign out and back in.`,
  not_owner: "That item belongs to another account, so you can't change it from here.",
  // Renaming or deleting a shared tag from the recipe editor's tag library.
  // The picker only offers those controls on a tag you own, so this is the
  // copy for a tag that turned shared underneath you — not a routine refusal.
  cannot_modify_system_tag:
    'That tag is shared with everyone, so it cannot be renamed or deleted. Make your own tag instead.',

  // --- State / validation ----------------------------------------------
  cannot_go_backwards:
    "The course walks the stages in order, so you can't set yourself back to an earlier one here. Nothing from that stage is lost — its capacity stays yours.",
  already_responded: "You've already answered this week's prompt. A new one arrives each week.",
  practice_not_approved:
    "This practice is still pending review, so it isn't available to select yet.",
  // ``stage_locked`` (403) is raised across the app whenever a user reaches
  // for stage-gated content, history, or session logging before that stage
  // opens. The copy stays stage-generic so it reads right everywhere.
  stage_locked:
    "This stage hasn't opened yet. The course opens them one at a time, and everything here will still be here when it does.",
  stage_number_mismatch:
    'This practice belongs to a different stage. Make a copy for your stage to use it there.',
  active_practice_exists_for_stage:
    'Another change to this stage just went through. Pull down to refresh, then try switching again.',
  tag_slug_taken: 'You already have a tag by that name. Pick a different one.',
  habits_must_not_be_empty:
    'Add at least one habit before generating an energy plan. You can add habits from the Habits tab.',
  // These codes also answer Intimate PATCHes, which keep the page editable.
  // Only the deletion surface can add its recorded-delete/edit-lock context.
  // Every shared message keeps remote removal explicitly unconfirmed.
  vault_withdrawal_pending:
    'Removal of a copy from where your Corpus is kept has not been confirmed. Adepthood retries while it can reach there.',
  vault_withdrawal_previous_vault:
    'Removal has not been confirmed by the storage you were connected to before. Reconnect it in Settings to allow retry.',
  vault_withdrawal_disconnected_vault:
    'Removal has not been confirmed by the storage you disconnected. Reconnect it in Settings to allow retry.',
  // A copy made before Adepthood recorded which vault received it (#3095). No
  // vault can confirm it, so this never promises the deletion finishes on its own.
  vault_withdrawal_unrecorded_vault:
    'Adepthood cannot identify the storage that received this older copy, so removal cannot be confirmed. It may remain in storage you connected earlier.',
  journal_entry_deletion_pending:
    "This page is set to be deleted, so it can't be edited. Deletion finishes once the storage that keeps your Corpus confirms its copy is gone.",
  // A promote or fold refused because the passage is from a page marked
  // Intimate (#3059, owner decision R5-2). Describes the behaviour only; it makes
  // no privacy promise (B24, #3076 gates those).
  quote_source_restricted:
    "Passages from a page marked Intimate stay on that page, so this one can't be quoted or folded into a review. Nothing was changed.",
  // Only the letter promote and list routes emit this (#3658): the note is
  // still there but carries no letter the server will serve. Nothing is stored
  // and nothing is lost, which is the whole of what the reader needs to know.
  letter_not_found: "This letter can't be quoted any more. Nothing was changed.",

  // --- Program start date (#3097) --------------------------------------
  // The person picks the day their program began. Each refusal names the
  // range, or why there is none, and says the earlier date still stands.
  // A start may now be set ahead of today (#3728), but no further than one
  // whole program: the server's window ends there.
  program_start_in_future: `That day is further ahead than a start date can be set: it has to fall within ${TOTAL_PROGRAM_WEEKS} weeks of today. Pick an earlier day; your earlier start date still stands.`,
  program_start_too_early:
    "That's before the earliest start date we can offer. Pick a later date; your earlier start date still stands.",
  program_start_fixed_after_first_cycle:
    "Your start date is set once you begin again, because each cycle starts where the last one ended. It can't be changed now.",
  // A scaffolding save opens a new pass (#3728); it may start on the day the
  // running pass did, or later, never before it.
  pass_start_before_current_pass:
    "A new pass can't start before the pass you're in began. Pick that day or a later one; your current pass keeps running.",
  // Begin-again with no finished cycle to loop -- most often because a pass the
  // person set ahead has already begun (#3728), putting them at its start.
  cycle_not_complete:
    'There is no finished cycle to begin again yet: the pass you are in is still under way. Nothing has changed.',

  // --- Wallet / BotMason quota -----------------------------------------
  payment_required: MONTHLY_FREE_MESSAGES_USED,
  // The wallet is one pool, so the copy names what shares it rather than any
  // one of them.
  insufficient_offerings: INSUFFICIENT_OFFERINGS_COPY,
  // A revoked entitlement (403): AI features only, never the journal (#1938).
  ai_access_revoked: AI_ACCESS_REVOKED_COPY,
  // Only an older build that still asks for a letter the moment a note opens
  // can meet this: the server will not charge for a letter whose price the
  // writer was never shown. Nothing was spent.
  essay_price_unacknowledged:
    "Letters now show their price before they're written, and nothing was spent. Close this note and open it again to see the price and ask.",
  generation_in_progress: GENERATION_IN_PROGRESS_COPY,
  daily_generation_limit_reached: DAILY_GENERATION_LIMIT_COPY,
  // The concurrency guard fails closed when its lease table is unreachable.
  generation_guard_unavailable:
    "BotMason couldn't start this just now, and nothing was charged. Give it a moment and try again.",
  llm_key_required: LLM_KEY_REQUIRED_COPY,
  // A managed vault with no shared pool writes only with the writer's own key (#3501).
  vault_key_required: VAULT_KEY_REQUIRED_COPY,
  invalid_llm_api_key_format:
    "That API key doesn't look right. Copy the full key from your OpenAI or Anthropic dashboard and paste it into Settings.",
  // A permanent, billing-level refusal — deliberately NOT inheriting the bare
  // 402 fallback below, which tells the monthly free-messages story and points
  // the reader at the very key that just came back empty.
  llm_credit_exhausted: CREDIT_EXHAUSTED_COPY,

  // --- Streaming / rate limits / network -------------------------------
  // Deliberately surface-neutral and number-free. The backend emits this one
  // code from a single app-wide handler (``main.py:424``), and the limiters
  // behind it range from BotMason chat at 5/minute to auth routes at 1/minute
  // and 10/hour -- so any wording that names a surface, or quotes a rate, is
  // wrong everywhere else. The previous copy named BotMason *and* said
  // "10 messages per minute", which was wrong even for BotMason. A surface that
  // wants its own real limit can override this locally.
  rate_limit_exceeded: "That's a lot all at once. Give it a moment and try again.",
  llm_provider_error: PROVIDER_TROUBLE,
  // A vault-bound pass whose one permitted source could not answer (#3061). The
  // server refunds the pass and asks no other model, so the copy says only what
  // the client can stand behind: nothing was produced, nothing was charged, the
  // entry is intact, and waiting may help. It deliberately names no source and
  // makes no claim about where writing is or is not processed.
  reflection_source_unavailable:
    "The reflection couldn't be prepared just now, and nothing was charged. Your entry is saved, so give it a moment and try again.",
  reflection_key_rejected: REFLECTION_KEY_REJECTED_COPY,
  malformed_stream_frame: PROVIDER_TROUBLE,
  incomplete_stream:
    'The connection dropped before BotMason finished its reply. Tap retry to send the same message again.',
  network_error: `You appear to be offline. ${CHECK_CONNECTION}`,

  // --- Database / infra ------------------------------------------------
  'Database unavailable':
    "We can't reach your saved data right now. Give it a moment, then pull down to refresh.",
});

/**
 * The narrower meaning a shared code takes on a promote from a reading (#3660).
 *
 * ``content_not_found`` is app-wide copy about a lesson that will not open, but
 * on a chapter's promote route it is the masked answer for a chapter that is
 * locked or not released to this reader yet. ``quote_source_restricted`` names
 * a page marked Intimate, but a letter has no tier of its own: it inherits the
 * tier of the page it answered, so that is what the copy names. An entry keeps
 * the app-wide copy for every code.
 */
const PROMOTE_ERROR_MESSAGES: Readonly<
  Record<PromotedQuoteSourceKind, Readonly<Record<string, string>>>
> = Object.freeze({
  entry: Object.freeze({}),
  course: Object.freeze({
    content_not_found: "This chapter isn't open to you yet, so nothing was promoted.",
  }),
  letter: Object.freeze({
    quote_source_restricted:
      "The page this letter answered is marked Intimate, and its letter stays with it, so this passage can't be quoted. Nothing was changed.",
  }),
});

/**
 * Describe a failed promote from ``kind`` of source: the per-source reading of
 * the backend code when it has one, otherwise exactly what ``formatApiError``
 * would say.
 */
export function formatPromoteError(err: unknown, kind: PromotedQuoteSourceKind): string {
  const detail = err == null ? undefined : extractDetail(err as ErrorLike);
  const narrowed = detail === undefined ? undefined : PROMOTE_ERROR_MESSAGES[kind][detail];
  return narrowed ?? formatApiError(err);
}

/**
 * What a 422 means to a reader: the server read the request and something in it
 * was wrong, which is never a connectivity story. Exported so a surface that
 * needs to reach this classification through an override -- the auth screens,
 * whose own fallbacks would otherwise out-rank it -- names the same copy rather
 * than re-typing it.
 */
export const FIELD_VALIDATION_MESSAGE =
  "Some of what you entered doesn't look right. Review the highlighted fields and try again.";

/**
 * Fallback copy when the server returns an unrecognised ``detail`` string.
 * Keyed by HTTP status so a generic 404 still feels different from a
 * generic 500 — each code leads the user to a different remedy.
 */
const STATUS_FALLBACKS: Readonly<Record<number, string>> = Object.freeze({
  400: "That didn't go through. Double-check what you entered and try again.",
  401: SESSION_EXPIRED,
  402: MONTHLY_FREE_MESSAGES_USED,
  403: NO_ACCESS,
  404: `We couldn't find what you were looking for. ${PULL_TO_REFRESH}`,
  409: 'That conflicts with something we already have. Refresh and try again.',
  422: FIELD_VALIDATION_MESSAGE,
  429: "You're going a bit fast for us. Slow down and try again in a moment.",
  500: 'Something went wrong on our end. Give it a moment and try again — if it keeps happening, let us know.',
  502: PROVIDER_TROUBLE,
  503: "We're down for a moment. Give it a minute, then try again.",
  504: 'The server took too long to respond. Check your connection, then try again.',
});

/** Last-resort copy when we have nothing else to go on (e.g. no status). */
export const GENERIC_FALLBACK =
  "Something didn't work as expected. Give it a moment and try again.";

/**
 * Translate a known backend error code, or return ``undefined`` if we don't
 * recognise it. Lets callers fall back to their own context-aware copy
 * ("Failed to save session") instead of the generic status-code fallback.
 */
export function messageForCode(code: string | null | undefined): string | undefined {
  if (!code) return undefined;
  return USER_FACING_ERROR_MESSAGES[code];
}

/**
 * Options for ``formatApiError``. ``fallback`` is preferred over the
 * status-code map when supplied — screens often know what the user was
 * trying to do and can phrase the failure more concretely than a generic
 * 500 message.
 */
export interface FormatErrorOptions {
  /** Copy shown when the error code is unknown AND no status fallback fits. */
  fallback?: string;
  /**
   * Per-status override. Useful when, e.g., a 404 on the practice screen
   * should read "We couldn't find that practice — pull to refresh" rather
   * than the default 404 copy.
   */
  statusOverrides?: Partial<Record<number, string>>;
}

type ErrorLike = {
  detail?: unknown;
  status?: unknown;
  message?: unknown;
  requestId?: unknown;
};

/** Status at or above which the fault is ours to explain, and to correlate. */
const SERVER_ERROR_STATUS = 500;

/**
 * The reference a user can quote back to us, when there is one.
 *
 * A sanitised 500 says nothing about what broke — that detail lives in the
 * server log, keyed by this id and nothing else. Offering it turns "it keeps
 * happening, let us know" from an invitation into something we can act on.
 * Deliberately confined to 5xx: a 404 or a 422 is a conversation the UI already
 * finishes, and a stray hex string in that copy is noise the user cannot use.
 */
function referenceSuffix(errish: ErrorLike): string {
  const status = extractStatus(errish);
  if (status === undefined || status < SERVER_ERROR_STATUS) return '';
  const { requestId } = errish;
  if (typeof requestId !== 'string' || requestId.length === 0) return '';
  return ` (Reference: ${requestId})`;
}

function extractDetail(err: ErrorLike): string | undefined {
  return typeof err.detail === 'string' && err.detail.length > 0 ? err.detail : undefined;
}

function extractStatus(err: ErrorLike): number | undefined {
  return typeof err.status === 'number' ? err.status : undefined;
}

function pickByStatus(status: number | undefined, options: FormatErrorOptions): string | undefined {
  if (status === undefined) return undefined;
  return options.statusOverrides?.[status];
}

function statusFallback(status: number | undefined): string | undefined {
  if (status === undefined) return undefined;
  return STATUS_FALLBACKS[status];
}

function readableMessage(errish: ErrorLike): string | undefined {
  const message = typeof errish.message === 'string' ? errish.message : '';
  if (!message) return undefined;
  // The synthetic ``ApiError`` message ``Request failed with status N: detail``
  // is debug text — never surface it to users.
  if (message.startsWith('Request failed with status')) return undefined;
  return message;
}

/**
 * BUG-FRONTEND-INFRA-016 — timeouts deserve their own, more actionable copy
 * than the generic ``fallback``. These are used both by
 * ``formatApiError`` and by screens that want to branch on the distinction.
 */
export const TIMEOUT_MESSAGE =
  'The request took too long. Check your connection and try again in a moment.';
/**
 * #2661 — copy for a request that never produced a response.
 *
 * A browser refuses a cross-origin response and a browser that cannot reach the
 * host both reject ``fetch`` with the same bare ``TypeError``: same message,
 * same (absent) properties, no status. Measured in Chromium against a live
 * server sending no ``Access-Control-Allow-Origin``, a refused connection and
 * an unroutable host — all three identical. Hiding that difference is the
 * same-origin policy working as designed, so the client cannot name the cause
 * and must not invent one. This says only what is known, and stays true whether
 * the wifi is off, the API is down, or its allow-list is missing the origin.
 */
export const UNREACHABLE_MESSAGE = `We couldn't reach the server. ${CHECK_CONNECTION}`;
export const VALIDATION_MESSAGE =
  "The app and our side aren't speaking the same language right now. Update the app if there's an update waiting, or try again shortly.";

function isTimeout(err: unknown): boolean {
  // Guard against the class reference being undefined in test contexts that
  // mock the api module — ``instanceof undefined`` throws a TypeError.
  if (ApiTimeoutError && err instanceof ApiTimeoutError) return true;
  return err instanceof Error && err.name === 'ApiTimeoutError';
}

function isValidation(err: unknown): boolean {
  if (ApiValidationError && err instanceof ApiValidationError) return true;
  return err instanceof Error && err.name === 'ApiValidationError';
}

/**
 * A failed ``fetch`` rejects with a ``TypeError`` whose message differs by
 * engine: "Load failed" (iOS Safari/WebKit), "Failed to fetch" (Chrome/Blink),
 * "NetworkError when attempting to fetch resource." (Firefox), "Network request
 * failed" (React Native), "The network connection was lost." (iOS). These are
 * cryptic engine strings that must never reach the user verbatim — most often a
 * dropped connection mid-response (e.g. a large journal list on weak signal).
 */
const FETCH_NETWORK_MESSAGE_FRAGMENTS = [
  'load failed',
  'failed to fetch',
  'networkerror',
  'network request failed',
  'network connection was lost',
  'connection appears to be offline',
] as const;

function isFetchNetworkError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== 'TypeError') return false;
  const message = err.message.toLowerCase();
  return FETCH_NETWORK_MESSAGE_FRAGMENTS.some((fragment) => message.includes(fragment));
}

/**
 * Universal ``unknown`` → user-facing-string converter. Handles:
 *
 *  - ``ApiTimeoutError`` — timeout-specific copy before status/detail mapping
 *  - ``ApiValidationError`` — "server response didn't match expectations"
 *  - ``ApiError`` / any object with ``.detail`` and ``.status`` fields
 *  - Plain ``Error`` instances (falls back to ``options.fallback``)
 *  - Objects with only a ``.message`` property
 *  - ``null`` / ``undefined`` / anything else
 *
 * Resolution order (most specific → least specific):
 *   1. Timeout / validation branches — the user-visible messaging changes
 *      materially for these network-level classes of failure
 *   2. Known backend code       — consistent copy cross-screen
 *   3. Caller status override   — explicit per-screen override for one status
 *   4. Caller fallback          — screen-specific copy ("Couldn't save session…")
 *   5. Generic status fallback  — per-HTTP-status default
 *   6. Raw ``.message``         — if it reads like human prose
 *   7. GENERIC_FALLBACK
 *
 * A 5xx that arrived with a server request id also gains a reference suffix
 * (see {@link referenceSuffix}); nothing else does.
 */
function classifyNetworkError(err: unknown): string | undefined {
  if (isTimeout(err)) return TIMEOUT_MESSAGE;
  if (isValidation(err)) return VALIDATION_MESSAGE;
  // A raw fetch failure (TypeError) — never leak the engine's debug string, and
  // never diagnose it. Only the ``network_error`` code carries the offline
  // claim, and the client raises that solely behind its own connectivity signal
  // (``isDeviceKnownOffline``), which is the one observable that actually
  // differs between a blocked request and a dead network (#2661).
  if (isFetchNetworkError(err)) {
    return isDeviceKnownOffline() ? USER_FACING_ERROR_MESSAGES.network_error : UNREACHABLE_MESSAGE;
  }
  return undefined;
}

export function formatApiError(err: unknown, options: FormatErrorOptions = {}): string {
  if (err == null) return options.fallback ?? GENERIC_FALLBACK;

  const network = classifyNetworkError(err);
  if (network !== undefined) return network;

  const errish = err as ErrorLike;
  const status = extractStatus(errish);

  const resolved =
    messageForCode(extractDetail(errish)) ??
    pickByStatus(status, options) ??
    options.fallback ??
    statusFallback(status) ??
    readableMessage(errish);

  return `${resolved ?? GENERIC_FALLBACK}${referenceSuffix(errish)}`;
}

// Re-export for use in contexts that can't import ``ApiError`` directly
// without creating a circular import.
export { ApiError };
