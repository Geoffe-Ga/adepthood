/**
 * Runtime validation schemas for API responses (BUG-FRONTEND-INFRA-024).
 *
 * The TypeScript types in ``index.ts`` are a *compile-time* contract; they
 * have no bearing at runtime. Before these schemas, a backend that shipped a
 * mis-shaped response (missing field, unexpected ``null``, renamed key)
 * surfaced as a ``TypeError`` deep inside the UI, usually with no stack frame
 * in the API layer.
 *
 * With Zod, we validate at the HTTP-client edge so the only error surface the
 * UI ever sees is ``ApiValidationError`` — typed, logged with full detail, and
 * safe to reason about at each call site.
 *
 * Coverage priority (audit BUG-024): auth (every caller has a JWT at stake),
 * habits (highest blast radius if a field is wrong), and the new
 * ``Page<T>`` envelope from BUG-INFRA-012-018 so paginated list endpoints
 * share a single validator.
 */
import { z } from 'zod';

import { STAGE_DURATIONS_DAYS } from '../constants/program';

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

/** ISO-8601 datetime with a Z or ±HH:MM offset; rejects free-form strings. */
const isoDateTime = z.string().datetime({ offset: true });

/** ``YYYY-MM-DD`` shape-only; backend's ``datetime.date`` enforces semantics. */
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, {
  message: 'expected ISO-8601 calendar date (YYYY-MM-DD)',
});

// ---------------------------------------------------------------------------
// Pagination envelope (BUG-INFRA-012-018)
// ---------------------------------------------------------------------------

/** Factory that wraps any item schema in the Page envelope. */
export function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    total: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    has_more: z.boolean(),
  });
}

export type Page<T> = {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
};

// ---------------------------------------------------------------------------
// Auth schemas
// ---------------------------------------------------------------------------

/**
 * JWT structural shape: three URL-safe-base64 segments joined by dots
 * (``header.payload.signature``).  Reject anything else at the client
 * boundary so a dummy token cannot pass the auth-response gate
 * (BUG-API-017).  This is a STRUCTURAL check, not a signature check --
 * cryptographic verification still belongs to the backend; the regex
 * exists so a payload like ``{"token": "x"}`` cannot persist as a
 * "valid" session and produce zombie auth state on the next request.
 */
const JWT_REGEX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export const jwtSchema = z.string().regex(JWT_REGEX, {
  message: 'token must be three base64url segments separated by dots',
});

export const authResponseSchema = z.object({
  token: jwtSchema,
  // ``user_id`` is ``0`` in the anti-enumeration signup response (BUG-AUTH-002):
  // when a caller signs up with an already-registered email the backend returns
  // a dummy token and ``user_id=0`` so the wire shape is indistinguishable from
  // a fresh signup. Real signups return a positive autoincrement id.  Login
  // and refresh paths use ``loginAuthResponseSchema`` below which rejects
  // ``user_id=0`` -- a refreshed session whose user id is zero would be a
  // zombie token, never the anti-enumeration sentinel.
  user_id: z.number().int().nonnegative(),
  // IANA timezone the server has on record so the frontend can compute
  // "today" in the user's calendar without a follow-up ``GET /users/me``.
  // Optional for back-compat with older API builds that still omit the
  // field; consumers default to ``"UTC"``.
  timezone: z.string().optional(),
});

/**
 * Strict variant for ``/auth/login`` and ``/auth/refresh`` (BUG-API-017):
 * ``user_id`` MUST be positive.  The signup endpoint deliberately echoes
 * ``user_id=0`` for already-registered emails so the wire shape stays
 * indistinguishable; no other auth path has that affordance, so a
 * zero-id login or refresh is by definition a server bug or a forged
 * payload and we reject it at the boundary instead of letting it
 * persist as a zombie session.
 */
export const loginAuthResponseSchema = authResponseSchema.extend({
  user_id: z.number().int().positive(),
});

/**
 * Response for ``PUT /users/me/timezone`` (issue #261): the IANA zone the
 * server now has on record for the caller.  Validated at the boundary so a
 * malformed body can never corrupt ``userTimezone`` in the AuthContext.
 */
export const timezoneReadSchema = z.object({
  timezone: z.string(),
});

export type TimezoneReadT = z.infer<typeof timezoneReadSchema>;

/**
 * Response for ``DELETE /users/me``: the receipt the server issues once an
 * account and its data are gone. ``erased`` / ``anonymised`` / ``retained``
 * are table names from the server's own deletion policy, so the confirmation
 * screen can report what actually happened rather than prose that drifts.
 */
export const accountDeletionReceiptSchema = z.object({
  recoverable: z.boolean(),
  rows_erased: z.number().int().nonnegative(),
  erased: z.array(z.string()),
  anonymised: z.array(z.string()),
  retained: z.array(z.string()),
  vault: z.object({
    configured: z.boolean(),
    purged: z.boolean(),
    guidance: z.string(),
  }),
});

export type AccountDeletionReceiptT = z.infer<typeof accountDeletionReceiptSchema>;

/**
 * Response for ``POST /journal/{id}/erase-locally`` (#3094): what deleting a
 * page "here only" did. ``remote_copy`` is ``confirmed_absent`` only when the
 * vault holding the copy confirmed it gone; otherwise it is ``unconfirmed`` and
 * ``copy_location`` says where a copy may remain, relative to the vault
 * connected now; ``unrecorded_vault`` is a copy made before Adepthood recorded
 * which vault received it, which no vault can confirm (#3095). There is no
 * "withdrawn" value on purpose.
 */
export const copyLocationSchema = z.enum([
  'connected_vault',
  'previous_vault',
  'disconnected_vault',
  'unrecorded_vault',
]);

export type CopyLocationT = z.infer<typeof copyLocationSchema>;

export const journalErasureReceiptSchema = z.object({
  entry_id: z.number().int(),
  remote_copy: z.enum(['confirmed_absent', 'unconfirmed']),
  copy_location: copyLocationSchema.nullable(),
});

export type JournalErasureReceiptT = z.infer<typeof journalErasureReceiptSchema>;

/**
 * Response for ``GET /users/me/export``: the whole archive.
 *
 * Validated at the envelope only. The collections underneath are the user's
 * own rows across two dozen tables, and a schema that pinned their shapes
 * would be a second copy of the backend's models that goes stale the first
 * time a column is added — turning an ordinary migration into a client that
 * refuses to hand somebody their journal back. What the client actually
 * depends on is the envelope: that this is an Adepthood archive, of a version
 * it understands, with named collections in it.
 */
export const dataExportArchiveSchema = z.object({
  format: z.literal('adepthood-export'),
  format_version: z.number().int().positive(),
  exported_at: z.string().min(1),
  records: z.record(z.string(), z.array(z.unknown())),
  not_included: z.record(z.string(), z.string()),
});

export type DataExportArchiveT = z.infer<typeof dataExportArchiveSchema>;

/**
 * Response for ``POST /auth/password-reset/request``.  Always 202 with
 * the same body shape regardless of whether the email is registered --
 * the message is the SPEC R4 anti-enumeration constant.
 */
export const passwordResetAcceptedSchema = z.object({
  message: z.string().min(1),
});

export type PasswordResetAcceptedT = z.infer<typeof passwordResetAcceptedSchema>;

// ---------------------------------------------------------------------------
// Goal / habit schemas (BUG-024 + BUG-010)
// ---------------------------------------------------------------------------

/**
 * Goal tier enum (BUG-010): once the backend serialises tier as a real enum,
 * the strictest form is ``z.enum([...])``. Until then, we accept any non-empty
 * string and narrow at the ``toLocalHabit`` boundary with a type guard. Every
 * new call site should use ``TIER_VALUES`` rather than re-typing the literal.
 */
export const TIER_VALUES = ['low', 'clear', 'stretch'] as const;
export type Tier = (typeof TIER_VALUES)[number];

export function isTier(value: unknown): value is Tier {
  return typeof value === 'string' && (TIER_VALUES as readonly string[]).includes(value);
}

/** One row of a goal's logged completions (BUG-FE-HABIT-301). */
export const goalCompletionSchema = z.object({
  id: z.number().int(),
  timestamp: isoDateTime,
  local_day: isoDate,
  completed_units: z.number().nonnegative(),
});

export const goalSchema = z.object({
  id: z.number().int(),
  habit_id: z.number().int(),
  title: z.string(),
  description: z.string().nullish(),
  tier: z.string(),
  target: z.number(),
  target_unit: z.string(),
  frequency: z.number(),
  frequency_unit: z.string(),
  is_additive: z.boolean(),
  goal_group_id: z.number().int().nullish(),
  // Weekly cadence (e.g. ["Mon", "Wed"]). Zod strips unknown keys, so without
  // this the backend's days_of_week was deleted on every validated response,
  // silently dropping a goal's schedule on each refetch. `.nullish()` matches
  // the backend's `list[str] | None` and tolerates older API builds.
  days_of_week: z.array(z.string()).nullish(),
  completions: z.array(goalCompletionSchema).optional(),
});

export const notificationFrequencySchema = z.enum(['daily', 'weekly', 'custom', 'off']);

/**
 * Habit response schema. ``user_id`` is intentionally absent to mirror the
 * backend ``OwnedResourcePublic`` base (BUG-T7 / PR #265): the server stripped
 * surrogate user ids from owned-resource responses to harden against
 * enumeration. The frontend Zod schema previously still required ``user_id``,
 * so every ``GET /habits`` returned by the post-#265 backend failed validation
 * with ``ApiValidationError`` — surfaced to users as the
 * "We couldn't load your habits" banner. Keep this field absent unless the
 * backend re-introduces it.
 */
export const habitSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  icon: z.string(),
  start_date: isoDate,
  energy_cost: z.number().int(),
  energy_return: z.number().int(),
  notification_times: z.array(z.string()).nullish(),
  notification_frequency: notificationFrequencySchema.nullish(),
  notification_days: z.array(z.string()).nullish(),
  milestone_notifications: z.boolean(),
  sort_order: z.number().int().nullish(),
  stage: z.string(),
  streak: z.number().int(),
  // Persisted unlock flag (revealed === unlocked), after backend calendar
  // reconciliation. Optional on the wire so payloads captured before the
  // column shipped still validate; the live backend always sends it.
  revealed: z.boolean().optional(),
  // Carryover flag (habit predates the program, shown on negative laps).
  // Optional on the wire so payloads captured before the column shipped
  // still validate.
  is_carryover: z.boolean().optional(),
});

export const habitWithGoalsSchema = habitSchema.extend({
  goals: z.array(goalSchema),
});

/** One weekly prompt + the user's response state (mirrors backend ``PromptDetail``). */
export const promptDetailSchema = z.object({
  week_number: z.number().int(),
  question: z.string(),
  has_responded: z.boolean(),
  response: z.string().nullable(),
  timestamp: z.string().nullable(),
  // The prompt's own title and its position in the week's sequence. Both are
  // ``str | None`` / ``int | None`` on the wire; without them declared here Zod
  // deleted them from every validated prompt response, so nothing downstream
  // could tell that the server had been sending them at all.
  default_title: z.string().nullish(),
  prompt_ordinal: z.number().int().nullish(),
  // Whether the reader set this prompt aside. Declared for the same reason as
  // the two above: an undeclared key is deleted from every validated response,
  // so a schema that omitted this would hide the server's answer rather than
  // merely fail to type it. Optional so an older server reads as "not set
  // aside" instead of as a broken payload.
  dismissed: z.boolean().optional(),
});

/** One of a stage's prompts (mirrors backend ``StagePromptDetail``).
 *
 * ``cadence`` is display prose the course author writes ("Daily", "At least 2x
 * per week", "Whenever they arise") and is carried verbatim — deliberately not
 * an enum or a recurrence rule, because the curriculum states it as prose and
 * varies it per prompt. ``null`` where the chapter states no cadence at all.
 */
export const stagePromptDetailSchema = z.object({
  ordinal: z.number().int(),
  title: z.string(),
  body: z.string(),
  cadence: z.string().nullish(),
  /** Whether the reader set this prompt aside -- a preference about what the
   *  band offers, never a completion. Absent from a server that predates the
   *  affordance, which reads as "not set aside" rather than as a broken
   *  payload, so the shelf keeps rendering against an older backend. */
  dismissed: z.boolean().optional(),
});

/** Every prompt of one stage, in curriculum order (mirrors ``StagePromptsResponse``). */
export const stagePromptsResponseSchema = z.object({
  stage: z.number().int(),
  stage_name: z.string(),
  prompts: z.array(stagePromptDetailSchema),
});

export type StagePromptDetailT = z.infer<typeof stagePromptDetailSchema>;
export type StagePromptsResponseT = z.infer<typeof stagePromptsResponseSchema>;

/**
 * Paginated prompt history. ``total`` is ``int | None`` on the backend — it is
 * ``null`` when the count was not requested — so the schema (and the consumer
 * type) must accept ``null`` rather than coerce it to ``NaN`` in arithmetic.
 */
export const promptListResponseSchema = z.object({
  items: z.array(promptDetailSchema),
  total: z.number().int().nullable(),
  has_more: z.boolean(),
});

export const journalTagSchema = z.enum([
  'freeform',
  'stage_reflection',
  'practice_note',
  'habit_note',
  // Responding to a weekly prompt creates a journal entry tagged
  // ``weekly_prompt`` (backend ``JournalTag.WEEKLY_PROMPT``). The shelf list
  // includes that row, so the enum must accept it — otherwise the whole page
  // fails Zod validation and the user sees "Load failed".
  'weekly_prompt',
  // A hierarchical reflection (week/stage/section/course) is a journal
  // row like any other and appears in the same shelf list, so the enum must
  // accept it for the same reason it accepts ``weekly_prompt``.
  'hierarchical_reflection',
]);

/** Lowest Aspect tag (stage 1); the curriculum's first stage. */
const MIN_ASPECT = 1;
/** Highest Aspect tag (stage 10); the curriculum has ten stages. */
const MAX_ASPECT = 10;

/**
 * The two senders the client renders differently. The backend types ``sender``
 * as a bare ``str`` (``schemas/journal.py:128``), so a third value is one server
 * change away -- and a ``z.enum`` at a *list* boundary fails the whole response
 * over a single unrecognised row. Same reasoning as ``TIER_VALUES`` above:
 * accept the string at the boundary, narrow at the point of use.
 */
export const SENDER_VALUES = ['user', 'bot'] as const;
export type Sender = (typeof SENDER_VALUES)[number];

/**
 * Narrow a server-supplied sender, falling back to ``bot`` for anything else.
 *
 * ``bot`` rather than ``user`` on purpose: an unrecognised speaker is not the
 * person who was writing, and rendering someone else's words as theirs is the
 * worse of the two wrong answers.
 */
export function narrowSender(value: unknown): Sender {
  return typeof value === 'string' && (SENDER_VALUES as readonly string[]).includes(value)
    ? (value as Sender)
    : 'bot';
}

/** One journal message (mirrors the backend ``JournalMessage`` response). */
export const journalMessageSchema = z.object({
  id: z.number().int(),
  message: z.string(),
  sender: z.string(),
  // Same ISO-8601 contract as every other timestamp column (goal completions
  // etc.) — bare z.string() would silently accept "not-a-date".
  timestamp: isoDateTime,
  tag: journalTagSchema,
  practice_session_id: z.number().int().nullable(),
  user_practice_id: z.number().int().nullable(),
  // Editorial document fields (journal-resonance). Optional so fixtures /
  // responses predating the columns still validate.
  title: z.string().nullable().optional(),
  status: z.enum(['draft', 'finished']).optional(),
  updated_at: isoDateTime.optional(),
  // Privacy tier. Optional so responses predating the column still
  // validate; the enum rejects any value that drifts from the backend set.
  classification: z.enum(['public', 'personal', 'intimate']).optional(),
  // Chord Aspect tags (each a stage 1..MAX_ASPECT). Optional and nullable so
  // untagged / pre-column responses still validate.
  primary_aspect: z.number().int().min(MIN_ASPECT).max(MAX_ASPECT).nullable().optional(),
  secondary_aspect: z.number().int().min(MIN_ASPECT).max(MAX_ASPECT).nullable().optional(),
  // Hierarchical-journaling fields (``schemas/journal.py:137-138``). Zod strips
  // what it does not declare, so omitting these did not fail validation -- it
  // silently deleted them from every validated list response. Optional *and*
  // nullable to match the backend's ``str | None = None`` exactly.
  reflection_level: z.string().nullable().optional(),
  reflection_scope_key: z.string().nullable().optional(),
});

/** Journal list envelope: ``{ items, total, has_more }`` (bespoke, not ``Page``). */
export const journalListResponseSchema = z.object({
  items: z.array(journalMessageSchema),
  total: z.number().int(),
  has_more: z.boolean(),
});

/** Transcription result: the OCR'd text of one captured image (page or screenshot). */
export const transcribePageSchema = z.object({ text: z.string() });
export type TranscribePageT = z.infer<typeof transcribePageSchema>;

/**
 * What the vault did with one uploaded document — the wire strings of the
 * backend's ``VaultUploadStatus``. Each is a distinct outcome with a distinct
 * remedies, so the enum is pinned rather than left as a bare string: a sixth
 * value the client has no honest sentence for must surface as
 * ``ApiValidationError`` rather than render as a blank row.
 *
 * ``vault_busy`` (#3770) is a wait, not an answer: the vault was busy (a pass
 * holding its lock, or a shed), kept nothing, and named how long to wait in
 * ``retry_after_seconds``.
 *
 * ``unsupported_source`` (#3771) is the vault refusing the file's type with a
 * ``415``: nothing was stored, and the same file is refused the same way.
 *
 * ``vault_unresponsive`` (#3852) is the second wait: the vault never answered
 * (a timeout or a dropped connection), so the document may or may not have
 * arrived. Sending it again is safe because the upload is idempotent, and
 * ``retry_after_seconds`` names the first wait.
 *
 * ``name_conflict`` (#3869) answers an upload sent with ``on_conflict: "ask"``
 * whose name already holds a different document: nothing was stored, and the
 * writer chooses whether to replace it or keep both. Seed asks for every loose
 * file and offers the two answers on the row (#3992).
 *
 * ``staged`` (#4006) is pending, never success: a busy vault kept the document
 * to file once its pass lets go. Nothing is resent; the server follows the
 * vault's job and the receipt appears once the document lands.
 */
export const vaultUploadStatusSchema = z.enum([
  'accepted',
  'vault_unavailable',
  'capability_unsupported',
  'degraded',
  'vault_busy',
  'unsupported_source',
  'vault_unresponsive',
  'name_conflict',
  'staged',
]);
export type VaultUploadStatusT = z.infer<typeof vaultUploadStatusSchema>;

/**
 * Where an imported document actually went — the backend's
 * ``ImportDestination``. Resolved per account by the server: an account that
 * has connected a vault reaches it, an account that has not reaches its own
 * ontologized corpus. The client never computes this; it reads it.
 */
export const importDestinationSchema = z.enum(['vault', 'corpus']);
export type ImportDestinationT = z.infer<typeof importDestinationSchema>;

/**
 * Why no vault took one imported document — the wire strings of the backend's
 * ``CorpusImportStatus``. Since #3016 the server answers only
 * ``vault_required``: a corpus lives in a vault (#3015), so an account with none
 * has its document stored nowhere. The other eight described the retired local
 * corpus import and stay because the server keeps them on the wire. Pinned
 * rather than left as a bare string for the same reason
 * {@link vaultUploadStatusSchema} is: a value this release has no honest
 * sentence for must surface as ``ApiValidationError`` rather than render blank.
 */
export const corpusImportStatusSchema = z.enum([
  'stored',
  'consent_required',
  'tier_refused',
  'format_unreadable',
  'not_text',
  'empty_document',
  'document_too_long',
  'unclassified',
  'vault_required',
]);
export type CorpusImportStatusT = z.infer<typeof corpusImportStatusSchema>;

/**
 * One document's import outcome, in whichever destination's vocabulary applies.
 *
 * ``destination`` is the discriminator, and exactly one side of the answer is
 * populated: a ``vault`` answer carries ``vault_status`` (and possibly
 * ``vault_ref`` and ``tags``), a ``corpus`` answer carries ``corpus_status``
 * (and possibly ``fragment_id``). ``stored`` is the one boolean both share, and
 * ``message`` is the backend's own self-serve sentence.
 */
export const documentImportSchema = z.object({
  destination: importDestinationSchema,
  stored: z.boolean(),
  vault_status: vaultUploadStatusSchema.nullable().optional(),
  vault_ref: z.string().nullable().optional(),
  tags: z.array(z.string()),
  corpus_status: corpusImportStatusSchema.nullable().optional(),
  fragment_id: z.number().int().nullable().optional(),
  /** For the two waits only: whole seconds to wait before sending it again. */
  retry_after_seconds: z.number().int().positive().nullable().optional(),
  /** The sibling name a ``keep_both`` upload landed under, when it differs (#3869). */
  stored_as: z.string().nullable().optional(),
  /** Whether a pass is going over this account's vault right now (#3855). */
  vault_pass_running: z.boolean().optional(),
  message: z.string(),
});
export type DocumentImportT = z.infer<typeof documentImportSchema>;

/**
 * One bundle member's fate -- the backend's ``VaultBundleMemberStatus`` (#3884,
 * #3993): a lone upload's status, or ``deferred`` when the vault's time budget
 * for the bundle ran out before it reached the member, so nothing of it was
 * written and it goes again.
 */
export const vaultBundleMemberStatusSchema = z.enum([
  'accepted',
  'capability_unsupported',
  'degraded',
  'unsupported_source',
  'deferred',
]);
export type VaultBundleMemberStatusT = z.infer<typeof vaultBundleMemberStatusSchema>;

/** What became of one member, in the order it was declared. */
export const uploadBundleMemberSchema = z.object({
  relative_path: z.string(),
  stored: z.boolean(),
  /** Null when the bundle's own ``vault_status`` answers for every member. */
  vault_status: vaultBundleMemberStatusSchema.nullable().optional(),
  vault_ref: z.string().nullable().optional(),
});
export type UploadBundleMemberT = z.infer<typeof uploadBundleMemberSchema>;

/**
 * One bundle's answer (``POST /corpus/import/bundle``, #3884): the bundle-level
 * fields of a lone import's answer, then one row per declared member. A
 * ``vault_status`` other than ``accepted`` answers for the whole bundle --
 * ``capability_unsupported`` asks the device to send one file per request.
 */
export const uploadBundleSchema = z.object({
  destination: importDestinationSchema,
  vault_status: vaultUploadStatusSchema.nullable().optional(),
  corpus_status: corpusImportStatusSchema.nullable().optional(),
  retry_after_seconds: z.number().int().positive().nullable().optional(),
  vault_pass_running: z.boolean().optional(),
  message: z.string(),
  members: z.array(uploadBundleMemberSchema),
});
export type UploadBundleT = z.infer<typeof uploadBundleSchema>;

// ---------------------------------------------------------------------------
// Per-item schemas for paginated endpoints (replacing loosePageSchema casts).
// The deep ``mode_config`` / ``mode_metadata`` payloads are validated
// server-side as discriminated unions, so they are accepted here as opaque
// records — the goal is item-level field/type drift detection, not re-deriving
// the whole ModeConfig union on the client.
// ---------------------------------------------------------------------------

/** One integrated or shadow expression of a stage (mirrors the backend ``StageExpression``). */
const stageExpressionSchema = z.object({
  name: z.string(),
  description: z.string(),
});

/**
 * The six canonical Wavelength phases, in order. Pinned as an enum so a drifted
 * or misspelled phase raises ``ApiValidationError`` at the boundary rather than
 * rendering an unlabelled block downstream.
 */
const wavelengthPhaseSchema = z.enum([
  'Rising',
  'Peaking',
  'Withdrawal',
  'Diminishing',
  'Bottoming Out',
  'Restoration',
]);

export const stageManifestationSchema = z.object({
  phase: wavelengthPhaseSchema,
  integrated: stageExpressionSchema,
  shadow: stageExpressionSchema,
});

/** A stage's Mode statement (mirrors the backend ``StageMode``). */
const stageModeSchema = z.object({
  name: z.string(),
  description: z.string(),
  holds_all_modes: z.boolean(),
});

/** One phase of a Neither/Both stage's chord (mirrors the backend ``StagePhaseChord``). */
const stagePhaseChordSchema = z.object({
  phase: wavelengthPhaseSchema,
  notes: z.array(z.object({ stage_number: z.number().int(), name: z.string() })),
});

/** A course stage row (mirrors the backend ``Stage`` response). */
export const stageSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  subtitle: z.string(),
  stage_number: z.number().int(),
  overview_url: z.string(),
  category: z.string(),
  aspect: z.string(),
  spiral_dynamics_color: z.string(),
  growing_up_stage: z.string(),
  divine_gender_polarity: z.string(),
  relationship_to_free_will: z.string(),
  free_will_description: z.string(),
  is_unlocked: z.boolean(),
  progress: z.number(),
  // Per-phase integrated/shadow expressions. Optional so responses predating
  // the field still validate; the live backend always sends it.
  manifestations: z.array(stageManifestationSchema).optional(),
  // The Mode statement and, for Clear Light, its chord per phase. Optional for
  // the same reason as manifestations.
  mode: stageModeSchema.nullable().optional(),
  chord: z.array(stagePhaseChordSchema).optional(),
});

/** A user's stage-progress record (mirrors the backend ``StageProgressRecord``). */
export const stageProgressRecordSchema = z.object({
  id: z.number().int(),
  user_id: z.number().int(),
  current_stage: z.number().int(),
  completed_stages: z.array(z.number().int()),
  cycle_number: z.number().int(),
});

export type StageProgressRecordT = z.infer<typeof stageProgressRecordSchema>;

/**
 * The inclusive range of start dates the person may pick, as local ``YYYY-MM-DD``
 * days in their zone (mirrors ``ProgramStartWindow``; #3097). Computed server-side
 * by the same rule the PUT enforces, so a picker clamped to it never offers a date
 * the server would refuse.
 */
export const programStartWindowSchema = z.object({
  earliest: z.string(),
  latest: z.string(),
});

export type ProgramStartWindowT = z.infer<typeof programStartWindowSchema>;

/** The server's date-derived program calendar (mirrors ``ProgramCalendarResponse``). */
export const programCalendarSchema = z.object({
  program_started_at: z.string().nullable(),
  calendar_stage: z.number().int(),
  calendar_week: z.number().int(),
  current_stage: z.number().int(),
  cycle_number: z.number().int(),
  // Null once begin-again has fixed the anchor (cycle 2 and later). Optional so
  // a fixture written before the field existed still validates; the live
  // backend always sends it.
  program_start_window: programStartWindowSchema.nullable().optional(),
  // A pass a scaffolding save opens (#3725). Each is optional so a fixture
  // written before the fields existed still validates; the live backend always
  // sends all three. ``days_until_start`` counts down to an anchor still ahead
  // (a first pass placed in the future), ``pending_pass_starts_on`` is the day
  // a pass held for the future begins, and ``pass_start_window`` is the range
  // ``POST /stages/passes`` accepts, offered in every cycle.
  days_until_start: z.number().int().nonnegative().optional(),
  pending_pass_starts_on: z.string().nullable().optional(),
  pass_start_window: programStartWindowSchema.nullable().optional(),
});

export type ProgramCalendarT = z.infer<typeof programCalendarSchema>;

/**
 * Which stage-correspondence artifact a stage row was last reconciled from
 * (mirrors ``StageCorrespondenceProvenance``). Every field is null until the
 * seeder has reconciled the row. ``reconciled_at`` stays a plain string: the
 * client never reads it, and the column's offset handling is the server's.
 */
export const stageCorrespondenceProvenanceSchema = z.object({
  source_repo: z.string().nullable(),
  source_sha: z.string().nullable(),
  source_path: z.string().nullable(),
  source_sha256: z.string().nullable(),
  schema_version: z.string().nullable(),
  reconciled_at: z.string().nullable(),
});

/**
 * One stage's canonical correspondences (mirrors ``StageCorrespondenceResponse``,
 * served by ``GET /stages/correspondence``; #2665/#2666). Global reference data:
 * no title, no progress, and reading it records no visit.
 */
export const stageCorrespondenceSchema = z.object({
  stage_key: z.string(),
  stage_number: z.number().int(),
  start_week: z.number().int(),
  category: z.string(),
  aspect: z.string(),
  spiral_dynamics_color: z.string(),
  growing_up_stage: z.string(),
  divine_gender_polarity: z.string(),
  relationship_to_free_will: z.string(),
  free_will_description: z.string(),
  provenance: stageCorrespondenceProvenanceSchema,
});

export type StageCorrespondenceT = z.infer<typeof stageCorrespondenceSchema>;

/** A catalog practice (mirrors ``PracticeItem``); exported for reuse (issue 06). */
export const practiceItemSchema = z.object({
  id: z.number().int(),
  stage_number: z.number().int(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  default_duration_minutes: z.number(),
  // No ``submitted_by_user_id``: ``PracticeResponse`` omits it so a catalog
  // GET can't become a user-id enumeration oracle (BUG-PRACTICE-001 /
  // BUG-SCHEMA-010).
  approved: z.boolean(),
  mode: z.string().optional(),
  mode_config: z.record(z.string(), z.unknown()).optional(),
});

/** One step of a practice recipe (mirrors ``PracticeRecipeStep``). */
export const practiceRecipeStepSchema = z.object({
  position: z.number().int(),
  tag_slug: z.string(),
  tag_label: z.string(),
  prompt_label: z.string(),
  target_count: z.number().int(),
});

/** A practice recipe (mirrors ``PracticeRecipe``). */
export const practiceRecipeSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  owner_user_id: z.number().int().nullable(),
  mode: z.enum(['sense_grounding', 'tallied_grounding']),
  rounds: z.number().int(),
  created_at: z.string(),
  steps: z.array(practiceRecipeStepSchema),
});

/** A user's selected practice (mirrors ``UserPractice``). */
export const userPracticeSchema = z.object({
  id: z.number().int(),
  // No ``user_id``: user-scoped responses omit it (OwnedResourcePublic / BUG-T7).
  practice_id: z.number().int(),
  stage_number: z.number().int(),
  start_date: isoDate,
  end_date: isoDate.nullable(),
  custom_name: z.string().nullish(),
  mode_config_override: z.record(z.string(), z.unknown()).nullish(),
  // The habit this practice's sessions count toward, or null when unlinked
  // (#3151). Set via ``PATCH /user-practices/{id}/habit``.
  habit_id: z.number().int().nullish(),
  effective_name: z.string().nullish(),
  effective_config: z.record(z.string(), z.unknown()).nullish(),
});

/** A logged practice session (mirrors ``PracticeSessionResponse``). */
export const practiceSessionResponseSchema = z.object({
  id: z.number().int(),
  // No ``user_id``: user-scoped responses omit it (OwnedResourcePublic / BUG-T7).
  user_practice_id: z.number().int(),
  duration_minutes: z.number(),
  timestamp: isoDateTime,
  reflection: z.string().nullable(),
  mode: z.string().optional(),
  mode_metadata: z.record(z.string(), z.unknown()).nullish(),
  completed: z.boolean().optional(),
  insight: z.string().nullish(),
});

/** A practice tag (mirrors ``PracticeTag``; audit-contracts-09). */
export const practiceTagSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  label: z.string(),
  owner_user_id: z.number().int().nullable(),
  created_at: z.string(),
});

/** A goal group with its embedded goals (mirrors ``ApiGoalGroup``; audit-contracts-08). */
export const apiGoalGroupSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  icon: z.string().nullish(),
  description: z.string().nullish(),
  // No ``user_id``: ``GoalGroupResponse`` omits it (OwnedResourcePublic / BUG-T7).
  shared_template: z.boolean(),
  source: z.string().nullish(),
  goals: z.array(goalSchema),
});

/** A course-content item (mirrors ``ContentItem``; audit-contracts-08). */
export const contentItemSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  content_type: z.string(),
  release_day: z.number().int(),
  url: z.string().nullable(),
  is_locked: z.boolean(),
  is_read: z.boolean(),
});

/**
 * Stage-introduction metadata from ``GET /course/stages/{n}/intro``. Validated
 * at the boundary so a backend field rename/retype raises ``ApiValidationError``.
 */
export const stageIntroSchema = z.object({
  stage: z.number().int(),
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  summary: z.string().nullable(),
});

/**
 * The "Read next" target from ``GET /course/next-unread`` (#3147, #3234): the
 * lowest-``order`` Start Here resource the reader has not read while one
 * remains (``kind: 'resource'``, keyed by ``slug``), then the earliest unlocked
 * chapter they have not marked read across every open stage
 * (``kind: 'chapter'``). The endpoint answers ``null`` when the reader is caught
 * up, which is why the response schema is this object made nullable rather than
 * the object alone.
 *
 * The wire shape is one flat object with nullable keys, so it stays comparable
 * field-for-field with the OpenAPI component; the refinement is what holds each
 * ``kind`` to the keys it needs, so a chapter without a ``content_id`` or a
 * resource without a ``slug`` fails at the boundary instead of in the reader.
 */
export const nextUnreadSchema = z
  .object({
    kind: z.enum(['resource', 'chapter']),
    slug: z.string().min(1).nullable(),
    content_id: z.number().int().positive().nullable(),
    stage_number: z.number().int().min(1).max(STAGE_DURATIONS_DAYS.length).nullable(),
    title: z.string(),
  })
  .superRefine((target, ctx) => {
    const required =
      target.kind === 'resource' ? (['slug'] as const) : (['content_id', 'stage_number'] as const);
    for (const key of required) {
      if (target[key] === null) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${target.kind} needs ${key}` });
      }
    }
  });

/** A "Read next" target, narrowed by ``kind`` to the keys that kind carries. */
export type NextUnreadT =
  | { kind: 'resource'; slug: string; content_id: null; stage_number: null; title: string }
  | { kind: 'chapter'; slug: null; content_id: number; stage_number: number; title: string };

/**
 * Frequency-banner payload from ``GET /user-practices/current/frequency``.
 * Validated at the boundary so a backend field rename/retype raises
 * ``ApiValidationError`` (the "Something changed on the server" path) instead of
 * the previous hand-rolled ``typeof`` check that threw a context-free error.
 */
export const frequencyResponseSchema = z.object({
  stage_number: z.number().int(),
  color: z.string(),
  aspect: z.string(),
  practice_name: z.string(),
  practice_id: z.number().int(),
  user_practice_id: z.number().int().nullable(),
  banner_text: z.string(),
});

// ---------------------------------------------------------------------------
// Completion suggestions (habit-resonance #819) — mirror the backend
// CompletionSuggestionResponse (no user_id) + the accept result.
// ---------------------------------------------------------------------------

export const completionTargetTypeSchema = z.enum(['habit', 'practice']);
export const suggestionStatusSchema = z.enum(['pending', 'accepted', 'dismissed']);

/** Matches the backend's CheckInResult, including the authoritative habit/day total. */
export const checkInResultSchema = z.object({
  streak: z.number().int(),
  milestones: z.array(z.object({ threshold: z.number().int() })),
  reason_code: z.string(),
  day_units: z.number().nonnegative(),
});

export const completionSuggestionSchema = z.object({
  id: z.number().int(),
  journal_entry_id: z.number().int(),
  target_type: completionTargetTypeSchema,
  goal_id: z.number().int().nullable(),
  user_practice_id: z.number().int().nullable(),
  label: z.string(),
  anchor_start: z.number().int(),
  anchor_end: z.number().int(),
  anchor_text: z.string(),
  // Facts detection extracted from the attesting span: how much, and the
  // user-local day (ISO `YYYY-MM-DD`). Both null when the writer stated
  // neither, and always null for a practice target.
  //
  // Tightened to exactly what the database already guarantees, so a row shape
  // the server cannot produce is caught here rather than rendered: the amount
  // is strictly positive under CHECK
  // `ck_completion_suggestion_completed_units_positive`
  // (`backend/src/models/completion_suggestion.py:94-97`), and the day is a
  // `date` column, so it serialises as `YYYY-MM-DD` with no time part. Keep
  // both no narrower than that: `request()` turns a parse failure into an
  // `ApiValidationError` (`api/index.ts`), which blanks the WHOLE suggestion
  // list rather than the one offending row.
  completed_units: z.number().positive().nullable(),
  completed_on: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  // The day a habit accept actually LOGGED against (#2905) -- distinct from
  // `completed_on`, the day detection read: an accept whose detected day had
  // left the backfill window logs today instead. Recorded once, server-side,
  // so a settled card names it rather than re-deriving it from the live
  // clock. Null while pending, for a practice target, and for a habit row
  // accepted before the day was recorded. A `date` column, like `completed_on`.
  logged_on: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  status: suggestionStatusSchema,
  accepted_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const completionSuggestionListResponseSchema = z.object({
  items: z.array(completionSuggestionSchema),
});

export const completionDetectionResponseSchema = completionSuggestionListResponseSchema.extend({
  checked: z.boolean(),
});

export const acceptSuggestionResultSchema = z.object({
  suggestion: completionSuggestionSchema,
  // null for practice targets — a journal-attested PracticeSession has no streak (#821).
  check_in: checkInResultSchema.nullable(),
});

export type CompletionTargetTypeT = z.infer<typeof completionTargetTypeSchema>;
export type SuggestionStatusT = z.infer<typeof suggestionStatusSchema>;
export type CompletionSuggestionT = z.infer<typeof completionSuggestionSchema>;
export type AcceptSuggestionResultT = z.infer<typeof acceptSuggestionResultSchema>;

// ---------------------------------------------------------------------------
// Invitations (subtle invitation surface, NORTH-STAR §6) — mirror the backend
// InvitationResponse (bare array, no user_id).
// ---------------------------------------------------------------------------

export const invitationTargetTypeSchema = z.enum([
  'habit',
  'practice',
  'course',
  'sangha',
  'embodied_community',
]);
export const invitationKindSchema = z.enum(['readiness', 'consistency', 'mastery']);

/** Python's wire limits count Unicode code points, including emoji as one character. */
const readingText = (limit: number) =>
  z
    .string()
    .min(1)
    .refine((value) => Array.from(value).length <= limit);

export const readingInvitationSchema = z.object({
  content_id: z.number().int().positive(),
  stage_number: z.number().int().min(1).max(10),
  title: readingText(240),
  entry_id: z.number().int().positive(),
  entry_title: z.string().nullable(),
  quote: readingText(280),
  reason: readingText(400),
  benefit: readingText(400),
});

/** One declinable invitation (mirrors the backend ``InvitationResponse``). */
export const invitationSchema = z.object({
  reading: readingInvitationSchema.nullish(),
  id: z.number().int(),
  target_type: invitationTargetTypeSchema,
  target_id: z.number().int().nullable(),
  kind: invitationKindSchema,
  created_at: z.string(),
});

export type InvitationTargetTypeT = z.infer<typeof invitationTargetTypeSchema>;
export type InvitationKindT = z.infer<typeof invitationKindSchema>;
export type InvitationT = z.infer<typeof invitationSchema>;

// ---------------------------------------------------------------------------
// Metta Return — the declinable five-week soft-landing arc. Mirrors the backend
// MettaReturnStateResponse: an eligibility flag, the full week sequence, and the
// caller's active arc (or null). No user_id is ever exposed.
// ---------------------------------------------------------------------------

/** The five classic Metta foci, one per Return week, in progression order. */
export const mettaFocusSchema = z.enum([
  'self',
  'benefactor',
  'stranger',
  'antagonist',
  'all_beings',
]);

/**
 * The Return arc runs exactly five weeks, and the backend clamps every reported
 * ordinal into ``[1, RETURN_WEEK_COUNT]`` (``domain.metta_return``). Pinning the
 * bound here means an out-of-range week (``0``, ``-1``, ``999``) raises
 * ``ApiValidationError`` at the client edge rather than rendering an undefined
 * week card downstream.
 */
const RETURN_MIN_WEEK = 1;
const RETURN_MAX_WEEK = 5;
const returnWeekNumber = z.number().int().min(RETURN_MIN_WEEK).max(RETURN_MAX_WEEK);

/** One week of the Return sequence: its ordinal, focus, and warm framing copy. */
export const returnWeekSchema = z.object({
  week_number: returnWeekNumber,
  focus: mettaFocusSchema,
  title: z.string(),
  framing: z.string(),
});

/** The caller's active arc projected to its current (possibly frozen) week. */
export const returnArcSchema = z.object({
  started_at: z.string(),
  paused: z.boolean(),
  week: returnWeekNumber,
  focus: mettaFocusSchema,
  // The backend always sends it; completion is the arc's reflective close.
  complete: z.boolean(),
  // The user-local day of the arc's most recent recorded sit (#3951), or null
  // before the first. Nullish so a server predating the sit reads as "none yet".
  last_sat_on: z.string().nullish(),
  // The habit triage asked on entering the Return (#3953). Optional so a
  // server predating it reads as nothing to ask.
  triage: z.enum(['pending', 'deferred', 'answered']).optional(),
});

/** A habit set to rest during a Return arc, with whether it has been taken up again. */
export const releasedHabitSchema = z.object({
  habit_id: z.number().int(),
  name: z.string(),
  icon: z.string(),
  recommitted: z.boolean(),
});

/** Eligibility, the week sequence, the active arc, the offer-dismissal flag, and any rested habits. */
export const mettaReturnStateSchema = z.object({
  eligible: z.boolean(),
  offer_episode: z.string().min(1).max(128).nullable(),
  weeks: z.array(returnWeekSchema),
  arc: returnArcSchema.nullable(),
  offer_dismissed: z.boolean(),
  released_habits: z.array(releasedHabitSchema),
  // Habits marked "re-weigh later" whose re-score has not run (#3953).
  rescore_habit_ids: z.array(z.number().int()).optional(),
});

export type ReturnWeekT = z.infer<typeof returnWeekSchema>;
export type ReturnArcT = z.infer<typeof returnArcSchema>;
export type ReleasedHabitT = z.infer<typeof releasedHabitSchema>;
export type MettaReturnStateT = z.infer<typeof mettaReturnStateSchema>;

// ---------------------------------------------------------------------------
// Resonance + marginalia + care (journal-resonance #891)
// ---------------------------------------------------------------------------

export const marginaliaKindSchema = z.enum(['theme', 'connection', 'symbol']);
export const marginaliaStatusSchema = z.enum(['active', 'stale']);

/**
 * Which side answered a note or its letter, as the server recorded it (#3062).
 * Mirrors the backend ``MarginaliaSource``. ``demo`` is the stub provider's
 * canned text, never a reflection.
 */
export const marginaliaSourceSchema = z.enum(['creek_vault', 'app_provider', 'demo']);
/** Who the answering side reported itself as (mirrors ``InferenceProvider``). */
export const inferenceProviderSchema = z.enum(['anthropic', 'openai', 'stub', 'creek']);
/**
 * One operation's source on a pass (mirrors ``OperationSource``): the recorded
 * sources plus ``none``, an operation that was not run.
 */
export const operationSourceSchema = z.enum(['creek_vault', 'app_provider', 'demo', 'none']);

/** Sources and providers are separate facts, but their supported v1 pairings are closed. */
const providersForSource: Record<
  z.infer<typeof operationSourceSchema>,
  readonly (z.infer<typeof inferenceProviderSchema> | null)[]
> = {
  app_provider: ['anthropic', 'openai', null],
  creek_vault: ['creek'],
  demo: ['stub'],
  none: [null],
};

interface ReceiptIdentity {
  source: z.infer<typeof operationSourceSchema>;
  provider?: z.infer<typeof inferenceProviderSchema> | null;
  model?: string | null;
}

function supportsReportedModel(receipt: ReceiptIdentity): boolean {
  return receipt.source === 'app_provider' || receipt.source === 'demo' || receipt.model == null;
}

function consistentReceipt(receipt: ReceiptIdentity): boolean {
  return (
    providersForSource[receipt.source].includes(receipt.provider ?? null) &&
    supportsReportedModel(receipt)
  );
}

const receiptVersionSchema = z
  .number()
  .int()
  .refine((version) => version === 1);

// Python's SOURCE_MODEL_MAX counts Unicode code points, not UTF-16 code units.
const receiptModelSchema = z.string().refine((value) => Array.from(value).length <= 64);

/** A persisted note's tuple. Null version permits older, coherent source-only rows. */
const noteReceiptMetadataSchema = z
  .object({
    source: marginaliaSourceSchema,
    source_provider: inferenceProviderSchema.nullish(),
    source_model: receiptModelSchema.nullish(),
    receipt_version: receiptVersionSchema.nullish(),
  })
  .refine((row) => {
    const identity = { source: row.source, provider: row.source_provider, model: row.source_model };
    if (row.receipt_version == null) return row.source_provider == null && row.source_model == null;
    return consistentReceipt(identity);
  });

/** Validate the note-only display projection, including raw legacy LIST rows. */
export function readNoteReceiptMetadata(input: unknown) {
  return noteReceiptMetadataSchema.safeParse(input);
}

/** Validate the original tuple before field-level fallback can conceal a contradiction. */
function normalizeNoteReceipt(input: unknown): unknown {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) return input;
  const row = input as Record<string, unknown>;
  const parsed = noteReceiptMetadataSchema.safeParse(row);
  if (parsed.success) return { ...row, ...parsed.data };
  return { ...row, source: null, source_provider: null, source_model: null, receipt_version: null };
}

// Provenance fields fail safe: a missing field (an older server), an unknown
// value (a newer one) or a malformed one all parse to ``null``, which every
// label reads as "Source not recorded". Never a parse failure that would cost
// the writer the note itself, and never a guess at a source.
const recordedSource = marginaliaSourceSchema.nullish().catch(null);
const recordedProvider = inferenceProviderSchema.nullish().catch(null);
// The company whose key, the writer's own, their vault wrote it with (#3437).
// Lazy: the vendor vocabulary is declared further down this module.
const recordedOwnKey = z
  .lazy(() => vaultKeyVendorSchema)
  .nullish()
  .catch(null);

/**
 * One of the writer's own past notes, as the margin note drawing on it shows it
 * (mirrors the backend ``PastNoteResponse``). ``title`` is null for a page
 * nobody named; ``written_on`` is a calendar day.
 */
const pastNoteSchema = z.object({
  title: z.string().nullable(),
  written_on: z.iso.date(),
  relation: z.enum(['same_place', 'other_dosage', 'nearest']),
  quote: z.string(),
});

export type PastNoteT = z.infer<typeof pastNoteSchema>;

/** One margin note (mirrors the backend ``MarginaliaResponse``). */
const marginaliaFieldsSchema = z.object({
  id: z.number().int(),
  journal_entry_id: z.number().int(),
  kind: marginaliaKindSchema,
  anchor_start: z.number().int(),
  anchor_end: z.number().int(),
  anchor_text: z.string(),
  note: z.string(),
  essay: z.string().nullable(),
  essay_generated_at: z.string().nullable(),
  status: marginaliaStatusSchema,
  created_at: z.string(),
  updated_at: z.string(),
  // Provenance (#3062): server-recorded, never derived from the vault
  // connection. All null on a note written before receipts existed.
  source: recordedSource,
  source_provider: recordedProvider,
  source_model: z.string().nullish().catch(null),
  essay_source: recordedSource,
  source_own_key: recordedOwnKey,
  essay_own_key: recordedOwnKey,
  receipt_version: z.number().int().nullish().catch(null),
  // Which voice a vault letter says wrote it, and the writer's own pages beside
  // it (#3778). Fail safe like provenance: missing, unknown or malformed reads
  // as null -- no voice line and no panel -- never a lost note.
  essay_voice: z.enum(['owner', 'higher_self']).nullish().catch(null),
  essay_related: z
    .lazy(() => letterRelatedSchema)
    .nullish()
    .catch(null),
  // The writer's own earlier note this one draws on, and the page of this
  // journal it is. Fail safe the same way: no quote, never a lost note.
  past_note: pastNoteSchema.nullish().catch(null),
  past_note_entry_id: z.number().int().nullish().catch(null),
});

export const marginaliaSchema = z.preprocess(normalizeNoteReceipt, marginaliaFieldsSchema);

/**
 * One expanded letter on the Voice Drafts shelf (mirrors the backend
 * ``VoiceDraftResponse``).
 *
 * ``essay`` and ``essay_generated_at`` are required and non-nullable here,
 * unlike on :const:`marginaliaSchema`, because the listing selects only rows
 * that have both and a database CHECK keeps the pair set together. Restating
 * that at the edge is the point: a null arriving on this route is contract
 * drift, and the shelf should say so loudly rather than render an empty
 * reading card. The note's own key is ``marginalia_id`` so a draft in hand can
 * address the margin note — and through it the page — it grew from.
 */
export const voiceDraftSchema = z.object({
  marginalia_id: z.number().int(),
  journal_entry_id: z.number().int(),
  kind: marginaliaKindSchema,
  anchor_text: z.string(),
  essay: z.string(),
  essay_generated_at: z.string(),
  // Which side wrote the letter (#3062); null when it was not recorded.
  essay_source: recordedSource,
  essay_own_key: recordedOwnKey,
});

/** One page of the Voice Drafts shelf: ``{ items, total, has_more }``. */
export const voiceDraftListSchema = z.object({
  items: z.array(voiceDraftSchema),
  total: z.number().int().nonnegative(),
  has_more: z.boolean(),
});

export type VoiceDraftT = z.infer<typeof voiceDraftSchema>;
export type MarginaliaSourceT = z.infer<typeof marginaliaSourceSchema>;
export type OperationSourceT = z.infer<typeof operationSourceSchema>;
export type PassProvenanceT = z.infer<typeof recordedPassProvenanceSchema>;
export type VoiceDraftListT = z.infer<typeof voiceDraftListSchema>;

/**
 * The four non-clinical care routings (mirrors ``domain.care.CareKind``):
 * crisis ``hotline`` / ``text_line``, a trusted ``human``, and clinical
 * ``professional`` support. Anything else is a contract drift and is rejected
 * at the boundary so an unknown routing can never render an unlabelled card.
 */
// ---------------------------------------------------------------------------
// Promoted quotes (select-a-span -> promote-quote)
// ---------------------------------------------------------------------------

/**
 * Where a promoted quote was lifted from (mirrors ``PromotedQuoteSourceKind``):
 * one of the writer's ``entry`` pages, a published ``course`` chapter, or the
 * Resonance ``letter`` on one of their margin notes (#3655).
 */
export const promotedQuoteSourceKindSchema = z.enum(['entry', 'course', 'letter']);

/** A promoted quote (mirrors the backend ``PromotedQuoteResponse``). */
export const promotedQuoteSchema = z.object({
  id: z.number().int(),
  source_kind: promotedQuoteSourceKindSchema,
  // Exactly the id matching ``source_kind`` is set: the entry for an entry
  // quote, the chapter for a Course quote (null again once that chapter was
  // pruned), the margin note for a letter quote.
  source_entry_id: z.number().int().nullable(),
  source_content_id: z.number().int().nullable(),
  source_marginalia_id: z.number().int().nullable(),
  anchor_start: z.number().int(),
  anchor_end: z.number().int(),
  anchor_text: z.string(),
  pending: z.boolean(),
  // Whether the anchor no longer lines up with the entry's current text. The
  // server has always sent it; Zod dropped it on the floor, so the owner view
  // had no way to know a quote had come adrift from what it quotes.
  stale: z.boolean(),
});

/**
 * A promoted quote as it appears in the cross-entry sources feed (mirrors the
 * backend ``PromotedQuoteSummary``): the same shape minus its provenance
 * (``source_kind`` and the three source ids) -- every summary rides inside the
 * entry it was lifted from, which the feed groups by rather than repeating on
 * every row -- and minus ``stale``, which the feed does not compute for quotes
 * drawn from other entries.
 */
export const promotedQuoteSummarySchema = promotedQuoteSchema.omit({
  source_kind: true,
  source_entry_id: true,
  source_content_id: true,
  source_marginalia_id: true,
  stale: true,
});

export type PromotedQuoteSourceKindT = z.infer<typeof promotedQuoteSourceKindSchema>;
export type PromotedQuoteT = z.infer<typeof promotedQuoteSchema>;
export type PromotedQuoteSummaryT = z.infer<typeof promotedQuoteSummarySchema>;

/** Which quotes ``GET /promotions`` returns (mirrors ``PromotionStatusFilter``). */
export const promotionStatusFilterSchema = z.enum(['pending', 'included', 'all']);

/**
 * A promoted quote as listed across every source (mirrors the backend
 * ``PromotedQuoteListItemResponse``, which extends ``PromotedQuoteResponse``, so
 * this extends ``promotedQuoteSchema`` and the two cannot drift). The server
 * nulls ``included_in_title`` when the review it was folded into was deleted,
 * while ``included_in_entry_id`` still says the quote was used.
 *
 * ``source_title`` / ``source_timestamp`` describe the source per kind: an
 * entry's own title and time; a chapter's title and when the quote was made; a
 * letter's parent-entry title and when the letter was written.
 * ``source_stage_number`` (a live chapter's stage) and ``letter_entry_id`` (the
 * entry a letter's note sits on) are what Open needs to find a Course or
 * letter quote again; both are null for every other kind.
 */
export const promotedQuoteListItemSchema = promotedQuoteSchema.extend({
  source_title: z.string().nullable(),
  source_timestamp: z.string(),
  source_stage_number: z.number().int().nullable(),
  letter_entry_id: z.number().int().nullable(),
  included_in_entry_id: z.number().int().nullable(),
  included_in_title: z.string().nullable(),
  created_at: z.string(),
});

/** One offset page of ``GET /promotions`` (mirrors ``PromotedQuoteListResponse``). */
export const promotedQuoteListResponseSchema = z.object({
  items: z.array(promotedQuoteListItemSchema),
  total: z.number().int(),
  has_more: z.boolean(),
});

export type PromotionStatusFilterT = z.infer<typeof promotionStatusFilterSchema>;
export type PromotedQuoteListItemT = z.infer<typeof promotedQuoteListItemSchema>;
export type PromotedQuoteListResponseT = z.infer<typeof promotedQuoteListResponseSchema>;

export const careKindSchema = z.enum(['hotline', 'text_line', 'human', 'professional']);

/** One support pointer (mirrors the backend ``CareResourceResponse``). */
export const careResourceSchema = z.object({
  kind: careKindSchema,
  name: z.string(),
  contact: z.string(),
  what_it_is: z.string(),
});

/**
 * The care surface returned only on an acute-distress signal (NORTH-STAR §10):
 * a short, never-blank heading, a warm, non-shaming message, and the ordered
 * human + professional resources. Mirrors the backend ``CareResponse``; ``null``
 * on every ordinary entry.
 */
export const careResponseSchema = z.object({
  title: z.string().min(1),
  message: z.string(),
  resources: z.array(careResourceSchema),
});

/**
 * A margin note after an essay request (mirrors the backend ``EssayResponse``):
 * the note plus the wallet balances it left behind, the same three fields a
 * resonance pass reports, because both spend from the same wallet (#623).
 * ``care`` is the server's reviewed care surface, present only when a vault's
 * care guard answered the letter ask instead of writing one (#3380).
 */
export const essayResponseSchema = z.preprocess(
  normalizeNoteReceipt,
  marginaliaFieldsSchema.extend({
    remaining_messages: z.number().int(),
    remaining_balance: z.number().int(),
    monthly_reset_date: z.string(),
    care: careResponseSchema.nullish(),
  }),
);

/**
 * The two contraction routings (mirrors the backend contraction variants): a
 * gentle ``simple_ease_off`` nudge to tend a slipping foundation, and a warmer
 * ``return_offer`` inviting a fresh Return. Anything else is contract drift and
 * is rejected at the boundary so an unknown variant can never render untitled.
 */
export const contractionVariantSchema = z.enum(['simple_ease_off', 'return_offer']);

/**
 * The contraction surface returned when a pass senses a foundation easing off:
 * a variant that keys warm, declinable "tend your foundation" copy plus the
 * backend's own message. Mirrors the backend contraction reflection; ``null``
 * on every healthy or new entry.
 */
export const contractionReflectionSchema = z.object({
  variant: contractionVariantSchema,
  message: z.string(),
});

/**
 * The five kinds a vault praxis page may be, and the four lifecycle statuses a
 * page may sit in. Both mirror Creek's own published vocabularies rather than
 * anything adepthood names: a praxis page is the writer's own, so its words are
 * their vault's. Narrowed to the closed sets so a drifted value fails at the
 * boundary instead of rendering an unlabelled page — and so a released practice
 * can never be shown as one the writer is still keeping.
 */
export const relatedPraxisKindSchema = z.enum([
  'commitment',
  'framework',
  'habit',
  'insight',
  'practice',
]);

export const relatedPraxisStatusSchema = z.enum(['active', 'integrated', 'proposed', 'released']);

/**
 * One praxis page from the writer's own vault that an entry contributed to:
 * the page's title, which kind it is, where it sits in its lifecycle, and its
 * own opening prose. Never a model summary — the excerpt is the page as
 * written.
 */
export const relatedPraxisSchema = z.object({
  title: z.string(),
  praxis_type: relatedPraxisKindSchema,
  status: relatedPraxisStatusSchema,
  excerpt: z.string(),
});

/**
 * One eddy — a cluster of the writer's own fragments — an entry belongs to.
 * ``description`` may legitimately be empty for a cluster that declares none,
 * and ``formed`` is the ``YYYY-MM-DD`` the vault first detected it.
 */
export const relatedEddySchema = z.object({
  title: z.string(),
  description: z.string(),
  fragment_count: z.number().int(),
  formed: z.string(),
});

/**
 * The three lifecycles a vault thread may sit in (Creek contract 0.36). Closed
 * so a drifted value fails at the boundary instead of rendering unlabelled.
 */
export const relatedThreadStatusSchema = z.enum(['active', 'dormant', 'resolved']);

/**
 * One narrative thread of the writer's own vault an entry belongs to (#3778):
 * the page's id, title and lifecycle, never its body.
 */
export const relatedThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: relatedThreadStatusSchema,
});

/**
 * The writer's own vault pages a letter's entry touched (mirrors the backend
 * ``LetterRelatedResponse``, #3778). Each list defaults to empty.
 */
export const letterRelatedSchema = z.object({
  praxis: z.array(relatedPraxisSchema).default([]),
  eddies: z.array(relatedEddySchema).default([]),
  threads: z.array(relatedThreadSchema).default([]),
});

/** Which side answered one operation of a pass (mirrors ``ProvenanceReceipt``). */
export const provenanceReceiptSchema = z
  .object({
    source: operationSourceSchema,
    provider: inferenceProviderSchema.nullish(),
    model: receiptModelSchema.nullish(),
    receipt_version: receiptVersionSchema,
  })
  .refine(consistentReceipt);

/** The server's complete wire contract; recovered display fields are a separate local type. */
/** A vendor whose writer key a managed vault writes with (#3437). */
export const vaultKeyVendorSchema = z.enum(['anthropic', 'openai']);

export const passProvenanceSchema = z.object({
  notes: provenanceReceiptSchema,
  detection: provenanceReceiptSchema,
  detection_checked: z.boolean(),
  paid_by: z.enum(['own_key', 'wallet', 'free']),
  // Set only when the writer's own key was relayed to their vault and the vault
  // wrote the notes with it (#3437); older servers omit it.
  own_key_vendor: vaultKeyVendorSchema.nullish(),
});

/** The v1 server refunds demo notes; conflicting live payer data is unrecorded. */
function normalizePassPayer(input: unknown): unknown {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) return input;
  const receipt = input as Record<string, unknown>;
  const notes = provenanceReceiptSchema.safeParse(receipt.notes);
  return notes.success && notes.data.source === 'demo' && receipt.paid_by !== 'free'
    ? { ...receipt, paid_by: null }
    : input;
}

/** A bad operation cannot erase a valid sibling or the independently reported payer. */
const recordedPassProvenanceSchema = z.preprocess(
  normalizePassPayer,
  z.object({
    notes: provenanceReceiptSchema.nullable().catch(null),
    detection: provenanceReceiptSchema.nullable().catch(null),
    detection_checked: z.boolean().nullable().catch(null),
    paid_by: z.enum(['own_key', 'wallet', 'free']).nullable().catch(null),
    own_key_vendor: vaultKeyVendorSchema.nullish().catch(null),
  }),
);

/** Recover independently reported fields when malformed/legacy metadata misses the wire contract. */
export function readPassProvenance(input: unknown) {
  return recordedPassProvenanceSchema.safeParse(input);
}

/**
 * Result of a resonance pass (mirrors the backend ``ResonanceResponse``).
 *
 * ``care`` is additive: it is ``None`` on every ordinary entry — absent on the
 * wire — so ``.nullish()`` keeps existing (no-care) responses validating and
 * behaving exactly as before. It is set only on an elevated signal.
 */
export const resonanceResponseSchema = z.object({
  marginalia: z.array(marginaliaSchema),
  suggestions: z.array(completionSuggestionSchema),
  remaining_messages: z.number().int(),
  remaining_balance: z.number().int(),
  monthly_reset_date: z.string(),
  care: careResponseSchema.nullish(),
  // Contraction reflection: a warm, declinable "tend your foundation" surface.
  // Additive/nullish so it is ``None`` (absent on the wire) on healthy or new
  // entries and older responses still validate and behave exactly as before.
  contraction: contractionReflectionSchema.nullish(),
  // Privacy gate: ``private`` is true when the pass was withheld for an
  // intimate entry, with optional reason copy. Additive/nullish so older
  // responses (which omit both) still validate and behave as before.
  private: z.boolean().optional(),
  private_message: z.string().nullish(),
  // The server's own sentence for a pass that produced no margin notes. It is
  // prose rather than a code because only the server knows which of several
  // routes to zero notes was taken; a client picking copy from a flag would be
  // guessing at a cause it cannot see. Additive/nullish: a pass that kept notes
  // omits it, and older responses still validate and behave as before.
  no_notes_message: z.string().nullish(),
  // The writer's own compiled vault pages this entry touched. The server sends
  // both on every pass — empty whenever no vault answered the reflection — so
  // these are optional only so responses predating them still validate.
  related_praxis: z.array(relatedPraxisSchema).optional(),
  related_eddies: z.array(relatedEddySchema).optional(),
  related_threads: z.array(relatedThreadSchema).optional(),
  // Which side answered each operation and who paid (#3062). A missing or
  // malformed object parses to null, read as "Source not recorded".
  provenance: recordedPassProvenanceSchema.nullish().catch(null),
});

/** Current BotMason wallet policy and balances, as served for this deployment. */
export const botmasonUsageSchema = z.object({
  // Missing or invalid routes fail validation; callers must not infer a payer from a key or balance.
  resonance_route: z.enum(['vault_bound', 'app_provider']),
  // Older servers omit this capability; only an explicit boolean true admits a demo.
  resonance_demo_available: z.boolean().optional(),
  monthly_messages_used: z.number().int().nonnegative(),
  monthly_messages_remaining: z.number().int().nonnegative(),
  monthly_cap: z.number().int().nonnegative(),
  monthly_reset_date: isoDateTime,
  offering_balance: z.number().int().nonnegative(),
});

export type BotmasonUsageT = z.infer<typeof botmasonUsageSchema>;

/**
 * ``GET /user/vault-key-vendors`` (#3437): the vendors whose writer key this
 * caller's vault would write with. Anything malformed reads as "none": a key is
 * only ever presented as paying when the server said its vault will spend it.
 */
export const vaultKeyVendorsSchema = z.object({
  vendors: z.array(vaultKeyVendorSchema).catch([]),
});

export type VaultKeyVendorsT = z.infer<typeof vaultKeyVendorsSchema>;

export type CareKindT = z.infer<typeof careKindSchema>;
export type CareResourceT = z.infer<typeof careResourceSchema>;
export type CareResponseT = z.infer<typeof careResponseSchema>;
export type ContractionVariantT = z.infer<typeof contractionVariantSchema>;
export type ContractionReflectionT = z.infer<typeof contractionReflectionSchema>;
export type RelatedPraxisKindT = z.infer<typeof relatedPraxisKindSchema>;
export type RelatedPraxisStatusT = z.infer<typeof relatedPraxisStatusSchema>;
export type RelatedPraxisT = z.infer<typeof relatedPraxisSchema>;
export type RelatedEddyT = z.infer<typeof relatedEddySchema>;
export type RelatedThreadT = z.infer<typeof relatedThreadSchema>;
export type LetterRelatedT = z.infer<typeof letterRelatedSchema>;

// ---------------------------------------------------------------------------
// Depth preferences (you-choose-your-depth ring toggles)
// ---------------------------------------------------------------------------

/**
 * The optional-depth toggles (mirrors the backend ``DepthPreferences``): the
 * four rings plus, since #4017, the Journal, Prompts and Map screen flags.
 * Each is on by default; a user opts *out* of a depth by flipping its
 * flag false. Validated at the boundary so a mis-shaped payload (e.g. a
 * stringly-typed "yes") raises ``ApiValidationError`` instead of quietly
 * corrupting a boolean toggle. Unknown keys are stripped (plain object, not
 * ``.strict()``) so an additive backend field cannot fail a client build.
 */
export const depthPreferencesSchema = z.object({
  enable_habits: z.boolean(),
  enable_practices: z.boolean(),
  enable_course: z.boolean(),
  enable_sangha: z.boolean(),
  enable_journal: z.boolean(),
  enable_prompts: z.boolean(),
  enable_map: z.boolean(),
});

export type DepthPreferencesT = z.infer<typeof depthPreferencesSchema>;

// ---------------------------------------------------------------------------
// UI flags (per-account, server-owned one-time UI state)
// ---------------------------------------------------------------------------

// Per-account UI flags (mirrors the backend ``UiFlags``). Plain object, not
// ``.strict()``, so unknown keys are stripped and an additive backend field
// cannot fail a client build; a non-boolean field raises ApiValidationError.
export const uiFlagsSchema = z.object({
  has_seen_welcome: z.boolean(),
  energy_scaffolding_archived: z.boolean(),
  /**
   * Whether this account still owes the one-time screen chooser (#4047
   * follow-up): set for accounts that saw the welcome before the chooser
   * existed, cleared once they choose or skip. Defaulted to false so a server
   * that predates the flag never offers the chooser.
   */
  screen_chooser_pending: z.boolean().default(false),
  /**
   * The habit a finished writing session checks off, or ``null`` when the
   * writer has linked none (#2861). Defaulted rather than required so a payload
   * from a server that predates the link still parses, as unlinked.
   */
  writing_session_habit_id: z.number().int().positive().nullable().default(null),
  course_last_stage: z
    .number()
    .int()
    .min(1)
    .max(STAGE_DURATIONS_DAYS.length)
    .nullable()
    .default(null),
});

export type UiFlagsT = z.infer<typeof uiFlagsSchema>;

// ---------------------------------------------------------------------------
// Corpus consent (what an account has agreed to have sorted into its corpus)
// ---------------------------------------------------------------------------

/**
 * One account's current decision about one source (mirrors the backend
 * ``CorpusConsentResponse``).
 *
 * ``source`` is a plain string rather than an enum of the three the API serves
 * today: the backend reports every source it knows, in its own order, so that a
 * kind of material added later reaches the consent surface without a client
 * release. A client that validated against a frozen list would reject the whole
 * response the day that happened — turning an added row into a broken screen.
 *
 * ``decided_at`` is nullable because "never asked" is a state, not a missing
 * field. Requiring a datetime here would make a brand-new account's honest
 * answer look like a malformed response.
 */
export const corpusConsentSchema = z.object({
  source: z.string().min(1),
  granted: z.boolean(),
  decided_at: isoDateTime.nullable(),
});

/** Every source, decided or not, in the order the backend declares them. */
export const corpusConsentListSchema = z.object({
  sources: z.array(corpusConsentSchema),
});

export type CorpusConsentT = z.infer<typeof corpusConsentSchema>;
export type CorpusConsentListT = z.infer<typeof corpusConsentListSchema>;

/**
 * Whether to offer the corpus decision at the Resonance moment, and what the
 * account last chose about being asked (mirrors the backend
 * ``CorpusInvitationResponse``, #2407).
 *
 * Three fields and deliberately no count: the server computes the cooldown
 * from how many passes the account has completed and keeps that number to
 * itself, so nothing here could be rendered as a meter. ``dismissed_at`` is
 * nullable because "never set aside" is a state, not a missing field.
 */
export const corpusInvitationSchema = z.object({
  offer: z.boolean(),
  dismissed_at: isoDateTime.nullable(),
  do_not_ask_again: z.boolean(),
});

export type CorpusInvitationT = z.infer<typeof corpusInvitationSchema>;

/**
 * Whether this account's reflections are drawn from its own sorted corpus yet.
 *
 * ``state`` is a ``z.enum`` rather than a ``z.string`` because the client
 * branches its copy and its call-to-action on it: a value outside the three
 * the backend declares is a drift the edge should raise on, not a band that
 * renders a blank destination. ``message`` is nullable because saying nothing
 * is the honest answer once an account has arrived — silence is a state here,
 * not a missing field.
 *
 * ``classified_fragment_count`` is validated and deliberately never rendered.
 * It is here so the shape stays honest about what the route returns, but a
 * count on this band would turn a declinable invitation into a progress meter,
 * which is exactly the framing NORTH-STAR §5 forbids.
 */
export const voiceReadinessSchema = z.object({
  ready: z.boolean(),
  state: z.enum(['not_consented', 'gathering', 'ready']),
  message: z.string().nullable(),
  grounding_source: z.enum(['corpus', 'recent_entries']),
  classified_fragment_count: z.number().int().nonnegative(),
});

export type VoiceReadinessT = z.infer<typeof voiceReadinessSchema>;

/** Which side sorts an account's writing (``SortLane``, ``models/corpus_sort_run.py``). */
export const SORT_RUN_LANES = ['app_provider', 'vault_bound'] as const;

/** Where a background sort is; only ``running`` changes (``SortRunState``). */
export const SORT_RUN_STATES = ['running', 'completed', 'stopped', 'failed'] as const;

/** Why a sort ended before offering everything (``SortStopReason``). */
export const SORT_STOP_REASONS = [
  'no_consent',
  'consent_withdrawn',
  'boundary_changed',
  'suspended',
  'provider_refused',
  'vault_unavailable',
] as const;

/**
 * One background sort, as the screen follows it (#3499 follow-up).
 *
 * ``entries_total`` is what was pending when it started -- what progress is
 * counted against -- and ``entries_offered`` / ``entries_sorted`` how far it
 * has got. Counts, a closed vocabulary and instants; never the writing. The
 * three vocabularies are pinned to the backend's enums by
 * ``corpusSweepCopy.test.ts``.
 */
export const corpusSortRunSchema = z.object({
  id: z.number().int().positive(),
  lane: z.enum(SORT_RUN_LANES),
  state: z.enum(SORT_RUN_STATES),
  stop_reason: z.enum(SORT_STOP_REASONS).nullable(),
  entries_total: z.number().int().nonnegative(),
  entries_offered: z.number().int().nonnegative(),
  entries_sorted: z.number().int().nonnegative(),
  started_at: isoDateTime,
  finished_at: isoDateTime.nullable(),
});

export type CorpusSortRunT = z.infer<typeof corpusSortRunSchema>;

/**
 * How much of this account's own writing is still unsorted, and its latest sort
 * (``GET /corpus/sweep``).
 *
 * A count, and the newest run or ``null`` when it never pressed Sort -- no
 * entry and no price, because sorting has none. ``run`` is also optional: a
 * server from before background sorting answers without it, and that reads as
 * no run rather than as a malformed response while a deploy rolls through.
 */
export const corpusSweepEstimateSchema = z.object({
  entries_pending: z.number().int().nonnegative(),
  run: corpusSortRunSchema.nullable().optional(),
});

export type CorpusSweepEstimateT = z.infer<typeof corpusSweepEstimateSchema>;

/**
 * What pressing Sort answered (``POST /corpus/sweep``): the run it started or
 * joined, on top of the count.
 *
 * ``entries_sorted`` and ``entries_remaining`` keep the shape the bounded pass
 * answered with: what the run has sorted so far, and what is pending now.
 */
export const corpusSweepSchema = corpusSweepEstimateSchema.extend({
  entries_sorted: z.number().int().nonnegative(),
  entries_remaining: z.number().int().nonnegative(),
});

export type CorpusSweepT = z.infer<typeof corpusSweepSchema>;

/** Where one bulk upload's vault pass is (``BulkImportRunState``, #3773). */
export const BULK_IMPORT_RUN_STATES = [
  'queued',
  'running',
  'completed',
  'stopped',
  'failed',
] as const;

/** Why a bulk upload's vault pass stopped before handing anything on (``BulkImportStopReason``). */
export const BULK_IMPORT_STOP_REASONS = ['vault_unavailable', 'pipeline_unsupported'] as const;

/**
 * One bulk upload's single vault pass (#3773), as ``/corpus/import/complete``
 * reports it. Keyed by the upload run's own id; a closed vocabulary and
 * instants, never a document.
 */
export const bulkImportRunSchema = z.object({
  batch_id: z.string(),
  state: z.enum(BULK_IMPORT_RUN_STATES),
  stop_reason: z.enum(BULK_IMPORT_STOP_REASONS).nullable(),
  landed: z.number().int().nonnegative(),
  /**
   * Whether every stage of the run's pass completed, on a ``completed`` run
   * alone (#3867): a run can complete with a stage that did not, and only
   * ``true`` is said as settled. Null on every other state, and on a run
   * completed before the server recorded it.
   */
  pass_settled: z.boolean().nullable(),
  started_at: isoDateTime,
  finished_at: isoDateTime.nullable(),
});

export type BulkImportRunT = z.infer<typeof bulkImportRunSchema>;

/** The batch's run, or ``null`` for a batch this account never pressed. */
export const bulkImportCompleteSchema = z.object({
  run: bulkImportRunSchema.nullable(),
});

export type BulkImportCompleteT = z.infer<typeof bulkImportCompleteSchema>;

/** How a finished upload run's notice reads (``BulkImportNoticeOutcome``, #3878). */
export const IMPORT_NOTICE_OUTCOMES = ['done', 'stopped'] as const;

/**
 * The notice a finished upload run left for its writer (#3878): the batch, how
 * it ended, how many documents and two instants. Never a document.
 */
export const bulkImportNoticeSchema = z.object({
  batch_id: z.string(),
  outcome: z.enum(IMPORT_NOTICE_OUTCOMES),
  landed: z.number().int().nonnegative(),
  sent_at: isoDateTime,
  finished_at: isoDateTime,
});

export type BulkImportNoticeT = z.infer<typeof bulkImportNoticeSchema>;

/** The caller's notices not yet set aside, newest first. */
export const bulkImportNoticeListSchema = z.object({
  notices: z.array(bulkImportNoticeSchema),
});

export type BulkImportNoticeListT = z.infer<typeof bulkImportNoticeListSchema>;

// ---------------------------------------------------------------------------
// Private vault (whether an account has connected a space of its own)
// ---------------------------------------------------------------------------

/**
 * One account's vault connection (mirrors the backend ``VaultConnectionResponse``).
 *
 * ``vault_url`` is nullable because an account that has connected nothing is a
 * state, not a malformed response: the route answers every account, never a
 * 404, so a schema that refused the null would turn "you have no vault yet"
 * into an error screen on a perfectly good reply.
 *
 * There is deliberately no request-side counterpart. Requests are not
 * Zod-validated in this client, and a ``*Schema`` export carrying the vault
 * credential would put that field in every table this module's schemas feed --
 * conformance reports, generated docs, error dumps. The credential travels on
 * one body and is described by an interface in ``index.ts`` instead.
 */
export const vaultConnectionResponseSchema = z.object({
  connected: z.boolean(),
  vault_url: z.string().nullable(),
  /**
   * The address a person gives an agent they run elsewhere (#3534). Null on
   * exactly the answers ``vault_url`` is null on: nothing connected, or a
   * managed vault whose address stays private.
   */
  mcp_address: z.string().nullable(),
  /**
   * The account's latest settled pass that spends the writer's key --
   * classification, or voice (#3816) -- stopped because that key was refused
   * (Creek contract 0.26, #3595). The name predates voice.
   * Optional so a server from before the field still parses; absent reads as
   * not refused. A boolean and nothing else: no key, no vendor text.
   */
  classification_key_rejected: z.boolean().optional(),
  /**
   * Whether the account's vault sorting is finished (#3577): the outcome of
   * the latest classification pass that landed labels. `incomplete` is a
   * partial sort; a newer failed pass never masks it, so
   * it can stand beside `classification_key_rejected`. Null when the account
   * has no vault. A closed vocabulary: a state this client does not know is a
   * validation error, never a blank. Optional so an older server still parses.
   */
  classification_state: z.enum(['complete', 'incomplete', 'not_run']).nullable().optional(),
  /**
   * The server's sentence for that state, rendered verbatim -- null for every
   * state but `incomplete`. Carries no count and no content.
   */
  classification_message: z.string().nullable().optional(),
  /**
   * Which kind of vault `connected` is about (#3608): one the account
   * connected itself, a managed one, or the deployment-wide vault this account
   * is the bound owner of. Null exactly when `connected` is false. The
   * deployment source carries no address of any kind -- that vault is the
   * operator's -- and has no row of the account's own to disconnect. A closed
   * vocabulary; optional so an older server still parses.
   */
  source: z.enum(['connected', 'managed', 'deployment']).nullable().optional(),
});

export type VaultConnectionT = z.infer<typeof vaultConnectionResponseSchema>;

/**
 * What one on-demand check of the account's own vault found (mirrors the
 * backend ``VaultReachabilityResponse``, #3406). Two fields and nothing else:
 * no address, no error text. A closed vocabulary, so a state this client does
 * not know is a validation error rather than a blank sentence.
 */
export const vaultReachabilityResponseSchema = z.object({
  state: z.enum(['reachable', 'unreachable', 'unknown']),
  checked_at: z.string(),
});

export type VaultReachabilityT = z.infer<typeof vaultReachabilityResponseSchema>;

/**
 * One agent this account approved for its vault and has not stopped (mirrors
 * the backend ``ConnectedAgentResponse``, #3534).
 *
 * ``grants`` are scope names, never prose: the Settings screen maps each to the
 * phrase the consent page used and renders nothing for a name it does not
 * know, so ``vault:desk`` never reaches a person. ``name`` is the agent's own
 * word for itself, null when it gave none.
 */
export const connectedAgentSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().nullable(),
  grants: z.array(z.string()),
  created_at: isoDateTime,
  last_used_at: isoDateTime.nullable(),
  redirect_host: z.string().nullable(),
});

export type ConnectedAgentT = z.infer<typeof connectedAgentSchema>;

/**
 * Whether a Workshop (Clerk) account can be linked here, whether one is, and
 * how to start (mirrors the backend ``WorkshopLinkStatus``, #4058). ``sign_in``
 * is null where the server has no way to finish a sign-in. ``habits`` is whether
 * Habit Goblin may use this account's habits (#4186); a server from before that
 * switch leaves it out.
 */
export const workshopLinkStatusSchema = z.object({
  available: z.boolean(),
  linked: z.boolean(),
  sign_in: z.object({ authorization_endpoint: z.string(), client_id: z.string() }).nullable(),
  habits: z.object({ available: z.boolean(), allowed: z.boolean() }).optional(),
});

export type WorkshopLinkStatusT = z.infer<typeof workshopLinkStatusSchema>;

/**
 * How a log-in screen starts signing in with a linked Workshop account (mirrors
 * the backend ``WorkshopSignInStatus``, ADR 0016); null where nobody can.
 */
export const workshopSignInStatusSchema = z.object({
  sign_in: z.object({ authorization_endpoint: z.string(), client_id: z.string() }).nullable(),
});

export type WorkshopSignInStatusT = z.infer<typeof workshopSignInStatusSchema>;

/**
 * One call an agent (or the app) made against this account's vault, in plain
 * words (mirrors the backend ``AgentActivityRowResponse``, #3535).
 *
 * Four fields and no more: ``agent`` and ``tool_label`` are always the
 * server's own words -- never a tool name or an audit stamp the vault chose --
 * and nothing here can carry what was asked or what came back. ``.strict()``
 * on purpose, unlike most schemas here: a fifth field on this surface is a
 * broken promise to refuse, not an addition to tolerate.
 */
export const agentActivityRowResponseSchema = z
  .object({
    agent: z.string(),
    tool_label: z.string(),
    at: isoDateTime,
    outcome: z.enum(['admitted', 'refused']),
  })
  .strict();

export type AgentActivityRowT = z.infer<typeof agentActivityRowResponseSchema>;

/**
 * What ``GET /vault/agents/activity`` answers: the most recent calls, newest
 * first, or ``unavailable`` when the vault could not be read -- which the
 * screen says, rather than claiming nothing happened.
 */
export const agentActivityResponseSchema = z
  .object({
    status: z.enum(['ok', 'unavailable']),
    rows: z.array(agentActivityRowResponseSchema),
  })
  .strict();

export type AgentActivityT = z.infer<typeof agentActivityResponseSchema>;

// ---------------------------------------------------------------------------
// "Who has read your Corpus" (``GET /vault/access-log``, #3886)
// ---------------------------------------------------------------------------

const ACCESS_OUTCOMES = ['admitted', 'refused', 'accepted', 'completed'] as const;
const OPERATOR_REASONS = [
  'owner_requested_support',
  'security_incident',
  'owner_data_recovery',
] as const;

/**
 * One read of the writer's Corpus, in the server's plain words (mirrors
 * ``AccessLogRowResponse``). ``.strict()``: the list's content-free promise is
 * that nothing beyond these fields reaches it.
 */
export const accessLogRowSchema = z
  .object({
    seq: z.number().int(),
    at: isoDateTime,
    who: z.string(),
    tool_label: z.string(),
    outcome: z.enum(ACCESS_OUTCOMES),
    operator_reason: z.enum(OPERATOR_REASONS).nullable(),
    reason_label: z.string().nullable(),
    not_started_by_you: z.boolean(),
  })
  .strict();

/** One stored row in exactly the fields Creek hashes; the device re-hashes it. */
export const accessChainRowSchema = z
  .object({
    seq: z.number().int(),
    at: z.string(),
    consumer: z.string(),
    tool: z.string(),
    outcome: z.enum(ACCESS_OUTCOMES),
    returns_content: z.boolean(),
    on_behalf_of: z.string().nullable(),
    prev: z.string(),
    operator_reason: z.enum(OPERATOR_REASONS).nullable(),
  })
  .strict();

/** The head's own row and the rows after it, for the device's check. */
export const accessChainCheckSchema = z
  .object({
    since: z.number().int(),
    link: accessChainRowSchema.nullable(),
    tail: z.array(accessChainRowSchema),
    complete: z.boolean(),
  })
  .strict();

/** What ``GET /vault/access-log`` answers. */
export const accessLogResponseSchema = z
  .object({
    status: z.enum(['ok', 'unavailable']),
    vault: z.string().nullable(),
    rows: z.array(accessLogRowSchema),
    next_before: z.number().int().nullable(),
    chain_broken_at: isoDateTime.nullable(),
    check: accessChainCheckSchema.nullable(),
  })
  .strict();

export type AccessLogT = z.infer<typeof accessLogResponseSchema>;

/**
 * One operator grant as its owner sees it (mirrors ``OperatorGrantResponse``,
 * #3887): its state, why, the operator's note verbatim, and its instants.
 */
export const operatorGrantSchema = z
  .object({
    grant_id: z.string(),
    state: z.enum(['pending', 'open', 'ended', 'declined', 'revoked']),
    reason: z.enum(OPERATOR_REASONS),
    reason_label: z.string(),
    owner_initiated: z.boolean(),
    note: z.string().nullable(),
    hours: z.number().int(),
    requested_at: isoDateTime,
    opens_at: isoDateTime.nullable(),
    opened_at: isoDateTime.nullable(),
    ends_at: isoDateTime.nullable(),
    closed_at: isoDateTime.nullable(),
  })
  .strict();

export type OperatorGrantT = z.infer<typeof operatorGrantSchema>;

// ---------------------------------------------------------------------------
// "Your vault" dashboard (``GET /vault/pipeline``, #3775 / #3776)
// ---------------------------------------------------------------------------

/** Why Creek's half of the dashboard is missing, when it is (``VaultStatusReach``). */
export const VAULT_STATUS_REACHES = [
  'ok',
  'not_connected',
  'unreachable',
  'update_needed',
] as const;

/** Why a folder has no writer of its own (``VaultFolderWriterlessReason``). */
export const VAULT_FOLDER_WRITERLESS_REASONS = [
  'container',
  'owner_curated',
  'indexed_at_parent',
  'template_example',
] as const;

/** The stages Creek stamps on one document (``VaultDocumentStage``). */
export const VAULT_DOCUMENT_STAGES = [
  'ingested',
  'classified',
  'praxis_scanned',
  'linked:embeddings',
  'linked:eddies',
  'linked:threads',
] as const;

/** How one stage went on one document (``VaultStageOutcome``). */
export const VAULT_STAGE_OUTCOMES = ['ok', 'partial', 'failed'] as const;

/** What a vault job does, and where it is (``VaultStatusJobKind`` / ``VaultStatusJobState``). */
export const VAULT_STATUS_JOB_KINDS = ['classification', 'link'] as const;
export const VAULT_STATUS_JOB_STATES = ['queued', 'running', 'succeeded', 'failed'] as const;

/**
 * One document this account sent to its vault, and where it landed (mirrors
 * the backend ``UploadReceiptResponse``). ``batch`` is an opaque value shared
 * by one folder import and never the folder's name; ``landed_in`` is the folder
 * Creek reports, or null when Creek did not say.
 */
export const uploadReceiptSchema = z.object({
  id: z.number().int().positive(),
  filename: z.string(),
  batch: z.string().nullable(),
  destination: z.string(),
  vault_status: z.string(),
  vault_ref: z.string().nullable(),
  landed_in: z.string().nullable(),
  landed_at: isoDateTime,
});

export type UploadReceiptT = z.infer<typeof uploadReceiptSchema>;

/**
 * One ontologization pass adepthood drove on this account's vault (mirrors
 * ``StageRunResponse``). ``stage``, ``outcome`` and ``trigger`` are open
 * strings on the wire; the screen words the ones it knows and says something
 * plain for any other, never the token. ``praxis_marked`` is how many fragments
 * a classification pass raised to praxis, as the model judged it (#3814):
 * ``null`` on every other run, and on a pass whose count may have come from
 * keywords, which is never shown.
 */
export const stageRunSchema = z.object({
  trigger: z.string().nullable(),
  stage: z.string(),
  outcome: z.string(),
  failure_code: z.string().nullable(),
  fragments_seen: z.number().int().nonnegative(),
  emitted: z.number().int().nonnegative(),
  fragments_lost: z.number().int().nonnegative(),
  praxis_marked: z.number().int().nonnegative().nullable(),
  ran_at: isoDateTime,
});

export type StageRunT = z.infer<typeof stageRunSchema>;

/** One ontology folder: how many notes, and who fills it (``VaultFolderResponse``). */
export const vaultFolderSchema = z.object({
  path: z.string(),
  count: z.number().int().nonnegative(),
  last_written_at: isoDateTime.nullable(),
  writer: z.string().nullable(),
  writer_reason: z.enum(VAULT_FOLDER_WRITERLESS_REASONS).nullable(),
});

export type VaultFolderT = z.infer<typeof vaultFolderSchema>;

/** One stage stamp on one document (``VaultStageResponse``). */
export const vaultStageSchema = z.object({
  stage: z.enum(VAULT_DOCUMENT_STAGES),
  at: isoDateTime,
  outcome: z.enum(VAULT_STAGE_OUTCOMES),
});

export type VaultStageT = z.infer<typeof vaultStageSchema>;

/** One of the account's recent uploads, as Creek reports it (``VaultDocumentResponse``). */
export const vaultDocumentSchema = z.object({
  filename: z.string(),
  landed_in: z.string().nullable(),
  fragment_count: z.number().int().nonnegative(),
  stages: z.array(vaultStageSchema),
});

export type VaultDocumentT = z.infer<typeof vaultDocumentSchema>;

/** One of the vault's newest durable pipeline jobs (``VaultJobResponse``). */
export const vaultJobSchema = z.object({
  kind: z.enum(VAULT_STATUS_JOB_KINDS),
  method: z.string(),
  state: z.enum(VAULT_STATUS_JOB_STATES),
  failure_code: z.string().nullable(),
  updated_at: isoDateTime,
});

export type VaultJobT = z.infer<typeof vaultJobSchema>;

/**
 * How many of the account's documents one stage has reached
 * (``VaultStageTotalResponse``). The three counts are disjoint.
 */
export const vaultStageTotalSchema = z.object({
  stage: z.enum(VAULT_DOCUMENT_STAGES),
  covered: z.number().int().nonnegative(),
  partial: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

export type VaultStageTotalT = z.infer<typeof vaultStageTotalSchema>;

/**
 * Creek's stage counts over every document the account uploaded, not one page
 * (``VaultStageTotalsResponse``): one row per stage, in pipeline order.
 */
export const vaultStageTotalsSchema = z.object({
  documents: z.number().int().nonnegative(),
  stages: z.array(vaultStageTotalSchema),
});

export type VaultStageTotalsT = z.infer<typeof vaultStageTotalsSchema>;

/**
 * Creek's half: folders, recent uploads, the withheld count and jobs.
 * ``stage_totals`` is null from a vault that predates contract 0.37.
 */
export const vaultSnapshotSchema = z.object({
  folders: z.array(vaultFolderSchema),
  documents: z.array(vaultDocumentSchema),
  documents_withheld: z.number().int().nonnegative(),
  jobs: z.array(vaultJobSchema),
  stage_totals: vaultStageTotalsSchema.nullable(),
});

export type VaultSnapshotT = z.infer<typeof vaultSnapshotSchema>;

/**
 * Whole-account counts no page of ``recent_uploads`` can give
 * (``VaultPipelineTotalsResponse``): ``sent`` maps each receipt outcome to how
 * many of the account's documents stand at it, zeros included -- a document
 * sent more than once counted once, by its newest receipt (#3883).
 */
export const vaultPipelineTotalsSchema = z.object({
  sent: z.record(z.string(), z.number().int().nonnegative()),
});

export type VaultPipelineTotalsT = z.infer<typeof vaultPipelineTotalsSchema>;

/**
 * The whole dashboard read (``VaultPipelineResponse``). Always a 200: ``vault``
 * is null exactly when ``vault_status`` is not ``ok``, and ``vault_unreachable``
 * is the outage case alone.
 */
export const vaultPipelineSchema = z.object({
  recent_uploads: z.array(uploadReceiptSchema),
  next_before: z.number().int().positive().nullable(),
  stage_runs: z.array(stageRunSchema),
  totals: vaultPipelineTotalsSchema,
  vault: vaultSnapshotSchema.nullable(),
  vault_status: z.enum(VAULT_STATUS_REACHES),
  vault_unreachable: z.boolean(),
  /** The outage case's refinement: the handshake ran out of time -- a vault still booting. */
  vault_waking: z.boolean(),
  /** Whether the vault answered this read's handshake, whatever became of the read (#4209). */
  vault_answered: z.boolean(),
  /**
   * Whether the vault, as heard on this read, offers Creek's model-judged voice
   * pass (``voice-profiles`` and contract 0.50, #3816); null when it was not heard.
   */
  voice_offered: z.boolean().nullable(),
});

export type VaultPipelineT = z.infer<typeof vaultPipelineSchema>;

/** What "Try to fix now" did with a press (``VaultPipelineRunState``): one pass was queued. */
export const VAULT_PIPELINE_RUN_STATES = ['started'] as const;

/**
 * The answer to ``POST /vault/pipeline/run`` (``VaultPipelineRunResponse``). A
 * refusal is never a 202 with another state: it is a 409 or 503 carrying one
 * closed ``detail`` token, so the only accepted answer is that a pass started.
 */
export const vaultPipelineRunResponseSchema = z.object({
  state: z.enum(VAULT_PIPELINE_RUN_STATES),
});

export type VaultPipelineRunT = z.infer<typeof vaultPipelineRunResponseSchema>;

/** The rungs of the ladder a single press may name (``VaultPipelineStage``), in pipeline order. */
export const VAULT_PIPELINE_STAGES = [
  'classify',
  'voice',
  'embeddings',
  'eddies',
  'threads',
] as const;

/**
 * What one stage row's "Retry" / "Complete" did (``VaultPipelineStageRunState``).
 * Either way the stage is going: queued by this press, or already.
 */
export const VAULT_PIPELINE_STAGE_RUN_STATES = ['started', 'already_running'] as const;

/**
 * The answer to ``POST /vault/pipeline/stages/{stage}/run``
 * (``VaultPipelineStageRunResponse``). A refusal is a 409 or 503 carrying one
 * closed ``detail`` token, never a third state.
 */
export const vaultPipelineStageRunResponseSchema = z.object({
  stage: z.enum(VAULT_PIPELINE_STAGES),
  state: z.enum(VAULT_PIPELINE_STAGE_RUN_STATES),
});

export type VaultPipelineStageRunT = z.infer<typeof vaultPipelineStageRunResponseSchema>;

/** The ``04-Praxis`` folders a page may sit in (``VaultPraxisCadence``), in Creek's order. */
export const VAULT_PRAXIS_CADENCES = ['Daily', 'Seasonal', 'Situational'] as const;

/** The vault's five praxis types (``VaultPraxisKind``). */
export const VAULT_PRAXIS_KINDS = [
  'commitment',
  'framework',
  'habit',
  'insight',
  'practice',
] as const;

/** Where a page sits in its lifecycle (``VaultPraxisLifecycle``). */
export const VAULT_PRAXIS_LIFECYCLES = ['active', 'integrated', 'proposed', 'released'] as const;

/** Who made one of a page's two judgments (``VaultPraxisDerivation``). */
export const VAULT_PRAXIS_DERIVATIONS = ['model', 'keyword'] as const;

/**
 * One writing a Praxis page was drawn from (``VaultPraxisSourceResponse``).
 * ``journal_entry_id`` is set only when the server checked it is one of the
 * reader's own live entries.
 */
export const vaultPraxisSourceSchema = z.object({
  title: z.string(),
  journal_entry_id: z.number().int().positive().nullable(),
});

/** One Praxis page's listing fields (``VaultPraxisPageResponse``). */
export const vaultPraxisPageSchema = z.object({
  praxis_id: z.string().min(1),
  cadence: z.enum(VAULT_PRAXIS_CADENCES),
  praxis_type: z.enum(VAULT_PRAXIS_KINDS),
  status: z.enum(VAULT_PRAXIS_LIFECYCLES),
  title: z.string(),
  excerpt: z.string(),
  sources: z.array(vaultPraxisSourceSchema),
  derivation: z.object({
    potential: z.enum(VAULT_PRAXIS_DERIVATIONS),
    cadence: z.enum(VAULT_PRAXIS_DERIVATIONS),
  }),
});

export type VaultPraxisPageT = z.infer<typeof vaultPraxisPageSchema>;

/**
 * ``GET /vault/praxis`` (``VaultPraxisListResponse``, #3908). Always a 200:
 * ``pages`` is empty and ``vault_status`` says why whenever the vault gave no
 * listing; ``update_needed`` means the list is absent, not empty.
 */
export const vaultPraxisListSchema = z.object({
  vault_status: z.enum(VAULT_STATUS_REACHES),
  vault_unreachable: z.boolean(),
  vault_waking: z.boolean(),
  vault_answered: z.boolean(),
  pages: z.array(vaultPraxisPageSchema),
  keyword_derived: z.number().int().nonnegative(),
});

export type VaultPraxisListT = z.infer<typeof vaultPraxisListSchema>;

/** ``GET /vault/praxis/{praxis_id}`` (``VaultPraxisDetailResponse``): one page and its body. */
export const vaultPraxisDetailSchema = z.object({
  page: vaultPraxisPageSchema,
  markdown: z.string(),
});

export type VaultPraxisDetailT = z.infer<typeof vaultPraxisDetailSchema>;

/** Durable, secret-free progress for an explicitly requested Creek allocation. */
export const vaultActivationResponseSchema = z
  .object({
    active: z.boolean(),
    state: z.enum([
      'inactive',
      'submitting',
      'pending',
      'provisioning',
      'awaiting_handoff',
      'ready',
      'failed',
      'deleting',
      'deleted',
    ]),
    new_activation_available: z.boolean(),
    recovery_available: z.boolean(),
    retryable: z.boolean(),
    failure_reason: z
      .enum([
        'provider_unavailable',
        'provider_rejected',
        'handoff_failed',
        'internal_error',
        'malformed_completion',
      ])
      .nullable(),
    credential_received: z.boolean(),
    attested_confidential: z.boolean().nullable(),
    custody_mode: z.enum(['provider_managed', 'wrapped_artifact_only']).nullable(),
  })
  .strict();

export type VaultActivationT = z.infer<typeof vaultActivationResponseSchema>;

// ---------------------------------------------------------------------------
// Wheel-of-wholeness balance (Map balance reading)
// ---------------------------------------------------------------------------

/**
 * One Aspect's fullness on the wheel-of-wholeness reading (mirrors the backend
 * ``WheelAspect``). ``fullness`` is a 0..1 fraction the Map clamps at the
 * boundary; validated at the client edge so a drifted field raises
 * ``ApiValidationError`` instead of a raw ``TypeError`` in the overlay. Unknown
 * keys are stripped (plain object, not ``.strict()``) so an additive backend
 * field cannot fail a client build.
 */
export const wheelAspectSchema = z.object({
  stage_number: z.number().int(),
  aspect: z.string(),
  fullness: z.number(),
});

/** The full wheel reading: one fullness entry per Aspect (mirrors ``WheelBalance``). */
export const wheelBalanceSchema = z.object({
  aspects: z.array(wheelAspectSchema),
});

export type WheelAspectT = z.infer<typeof wheelAspectSchema>;
export type WheelBalanceT = z.infer<typeof wheelBalanceSchema>;

// ---------------------------------------------------------------------------
// Hierarchical reflections (the 7th-day reflection invitation + sources feed)
// ---------------------------------------------------------------------------

/**
 * The review scope a due window covers, in ascending breadth: a single
 * ``week``, a Wavelength ``stage``, a ``section`` of three stages, or the whole
 * ``course``. Mirrors the backend ``ReflectionLevel``; an unknown value is
 * rejected at the boundary so it can never key untitled copy.
 *
 * RELEASE ORDER (issue #2866): a client still on the retired vocabulary throws
 * here on a ``section`` payload, and ``useDueReview`` swallows the
 * throw — so the invitation silently stops appearing rather than erroring. Ship
 * this client with or before the backend.
 */
export const reflectionLevelSchema = z.enum(['week', 'stage', 'section', 'course']);

/** Whether a source row is a plain journal entry or an earlier reflection. */
export const reflectionSourceKindSchema = z.enum(['entry', 'reflection']);

/**
 * A currently-due reflection window (mirrors the backend ``ReflectionDue``).
 * ``existing_entry_id`` is set when an in-progress reflection already exists for
 * this scope, so the invitation can resume it rather than open a fresh page.
 */
export const reflectionDueSchema = z.object({
  level: reflectionLevelSchema,
  scope_key: z.string(),
  window_start: isoDateTime,
  window_end: isoDateTime,
  existing_entry_id: z.number().int().nullable(),
});

/**
 * One rereadable source in the reflection's sources feed (mirrors the backend
 * ``ReflectionSourceItem``): an entry or an earlier reflection, with any promoted
 * quotes the reader can fold into the new reflection. ``reflection_level`` is a
 * free string label (present only on ``reflection`` rows) so a future backend
 * level cannot fail the whole feed at the client edge.
 */
export const reflectionSourceItemSchema = z.object({
  kind: reflectionSourceKindSchema,
  id: z.number().int(),
  title: z.string().nullable(),
  timestamp: isoDateTime,
  body: z.string(),
  reflection_level: z.string().nullable(),
  promoted_quotes: z.array(promotedQuoteSummarySchema),
});

/**
 * The two kinds of promoted quote that wait beside a sources feed rather than
 * inside one of its items (mirrors ``ReadingQuoteSourceKind``): an entry quote
 * rides with its own entry instead.
 */
export const readingQuoteSourceKindSchema = z.enum(['course', 'letter']);

/**
 * A quote of something the writer READ -- a Course chapter or a Resonance
 * Letter -- promoted inside a review's window (mirrors ``ReadingQuoteItem``,
 * #3657). It has no source item in the feed to nest under, so the panel lists
 * these in a group of their own. ``source_title`` is the chapter's title, or the
 * title of the entry a letter answered; ``created_at`` is when it was promoted,
 * which is what placed it in this window.
 */
export const readingQuoteItemSchema = z.object({
  id: z.number().int(),
  source_kind: readingQuoteSourceKindSchema,
  source_title: z.string().nullable(),
  anchor_start: z.number().int(),
  anchor_end: z.number().int(),
  anchor_text: z.string(),
  pending: z.boolean(),
  created_at: isoDateTime,
});

/** ``GET /reflections/due`` envelope: the due window, or ``null`` when nothing is due. */
export const reflectionDueResponseSchema = z.object({ due: reflectionDueSchema.nullable() });

/**
 * One reflection scope in progress today (mirrors the backend
 * ``ReflectionCurrentScope``, which subclasses ``ReflectionDue``): the same
 * fields as a due window, so the early-review picker and the due invitation
 * shape one scope identically. ``existing_entry_id`` is the writer's own live
 * review (draft or finished) already claiming it, offered as "continue".
 */
export const reflectionCurrentScopeSchema = reflectionDueSchema;

/**
 * ``GET /reflections/current`` envelope: every scope in progress today, ordered
 * week, stage, section, course. No section during the section-less final
 * stage, empty before the program starts, and the course alone once it ends.
 */
export const reflectionCurrentResponseSchema = z.object({
  scopes: z.array(reflectionCurrentScopeSchema),
});

/**
 * Which of four causes explains the window a sources response declares, or does
 * not. Only ``unrecorded`` is a loss: that cycle's calendar anchor was destroyed
 * by beginning again before the server retained them (#2894) and cannot be
 * reconstructed.
 */
export const anchorStatusSchema = z.enum(['recorded', 'unrecorded', 'unstarted', 'no_program']);

/**
 * ``GET /reflections/sources`` envelope: the chronological source feed, plus the
 * half-open ``[window_start, window_end)`` calendar period the server actually
 * filtered on (local midnights in the caller's own timezone, end exclusive) and
 * an echo of the scope it answered for. The period is published so the composer
 * can NAME the review period instead of re-deriving it from the scope key and
 * drifting out of step with the feed.
 *
 * ``anchor_status`` names WHY a response carries no bounds, which the composer
 * needs to tell "nothing was written in this period" apart from "this period
 * cannot be rebuilt". A past cycle whose anchor ``begin-again`` destroyed before
 * the server retained them is ``unrecorded`` and is not recoverable (#2894).
 *
 * Every one of those five is tolerated rather than required: a server that has
 * not shipped them yet, a caller with no program anchor (both bounds null), or a
 * bound that will not parse must all still yield a readable feed — the period
 * label simply does not appear, and an ``anchor_status`` of ``undefined`` (an
 * un-upgraded server, or a value outside the enum) reads as the ordinary empty
 * feed rather than claiming anything was lost. The feed is the thing the writer
 * came for.
 */
export const reflectionSourcesResponseSchema = z.object({
  level: reflectionLevelSchema.optional().catch(undefined),
  scope_key: z.string().optional().catch(undefined),
  window_start: isoDateTime.nullish().catch(null),
  window_end: isoDateTime.nullish().catch(null),
  anchor_status: anchorStatusSchema.optional().catch(undefined),
  items: z.array(reflectionSourceItemSchema),
  // Defaulted, not required: a server that predates #3657 sends none, and the
  // feed it does send is still the thing the writer came for.
  reading_quotes: z.array(readingQuoteItemSchema).default([]),
});

export type ReflectionLevelT = z.infer<typeof reflectionLevelSchema>;
export type ReflectionDueT = z.infer<typeof reflectionDueSchema>;
export type ReflectionCurrentScopeT = z.infer<typeof reflectionCurrentScopeSchema>;
export type ReflectionSourceItemT = z.infer<typeof reflectionSourceItemSchema>;
export type ReadingQuoteItemT = z.infer<typeof readingQuoteItemSchema>;
export type ReflectionAnchorStatusT = z.infer<typeof anchorStatusSchema>;

// ---------------------------------------------------------------------------
// Private beta feedback (#2897 intake contract; #2898 reporter)
// ---------------------------------------------------------------------------

/** What kind of report a tester is filing. Mirrors the ``FeedbackCategory`` component. */
export const feedbackCategorySchema = z.enum(['broken', 'confusing', 'idea', 'praise']);

/** What the reported thing cost the person reporting it. Mirrors ``FeedbackImpact``. */
export const feedbackImpactSchema = z.enum([
  'blocked',
  'can_continue',
  'cosmetic',
  'not_applicable',
]);

/**
 * The screen a report was filed from. Mirrors the closed ``FeedbackScreen``
 * component; the server refuses any other token.
 */
export const feedbackScreenSchema = z.enum([
  'app.unknown',
  'course.reader',
  'habits.grid',
  'journal.shelf',
  'map.stages',
  'practice.player',
  'settings.hub',
]);

/** The control that opened the composer. Mirrors the closed ``FeedbackControl`` component. */
export const feedbackControlSchema = z.enum([
  'settings.row.send_feedback',
  'shell.header.send_feedback',
]);

/**
 * A report's public reference: ``FB-`` plus eight characters from an alphabet
 * with the misread pairs (and ``U``) removed. Mirrors ``PUBLIC_ID_PATTERN`` in
 * ``backend/src/models/feedback.py``; ``feedbackBoundsDrift.test.ts`` composes the
 * server pattern from its parts and compares.
 */
export const FEEDBACK_PUBLIC_ID_PATTERN = /^FB-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/;

/**
 * The receipt ``POST /feedback/`` returns (and a replay under the same key
 * returns again). The reporter shows ``public_id`` as the confirmation, so a
 * reference that does not match the pattern is a validation failure rather than
 * something shown to the tester. ``created_at`` is read as a plain string, as the
 * other ``created_at`` fields here are: nothing formats it, and a storage
 * backend that drops the offset must not turn a filed report into an error.
 */
export const feedbackReceiptSchema = z.object({
  public_id: z.string().regex(FEEDBACK_PUBLIC_ID_PATTERN, {
    message: 'expected a public reference such as FB-7K3M9Q2B',
  }),
  category: feedbackCategorySchema,
  impact: feedbackImpactSchema,
  created_at: z.string(),
});

export type FeedbackReceiptT = z.infer<typeof feedbackReceiptSchema>;

// ---------------------------------------------------------------------------
// Admin beta feedback triage (#2900)
// ---------------------------------------------------------------------------
//
// Operator-only shapes. They reuse the category and impact enums above.

/** Where a report stands in the operator's triage. Mirrors ``FeedbackStatus``. */
export const feedbackStatusSchema = z.enum(['closed', 'new', 'planned', 'triaged']);

/** Every kind of audited operator change. Mirrors ``FeedbackTriageAction``. */
export const feedbackTriageActionSchema = z.enum([
  'duplicate_linked',
  'duplicate_unlinked',
  'note_added',
  'status_changed',
]);

/**
 * The server's answer to "may this account triage?". Reaching it at all means
 * yes; the client never infers the role from a token or a user object.
 */
export const adminCapabilitiesSchema = z.object({ feedback_triage: z.boolean() });

/** One inbox row: a reference and its triage envelope, never prose or identity. */
export const feedbackTriageSummarySchema = z.object({
  public_id: z.string(),
  status: feedbackStatusSchema,
  category: feedbackCategorySchema,
  impact: feedbackImpactSchema,
  screen: z.string(),
  app_build: z.string(),
  created_at: isoDateTime,
  duplicate_of: z.string().nullable(),
});

/** The tester's own words, exactly as stored. */
export const feedbackReporterSaidSchema = z.object({
  summary: z.string(),
  intent: z.string().nullable(),
  expected: z.string().nullable(),
  actual: z.string().nullable(),
});

/** The allowlisted envelope the client attached. */
export const feedbackAppAttachedSchema = z.object({
  screen: z.string(),
  control: z.string().nullable(),
  platform: z.string(),
  app_build: z.string(),
  viewport_class: z.string(),
  locale: z.string().nullable(),
  correlation_id: z.string().nullable(),
  created_at: isoDateTime,
});

/** One private operator note. */
export const feedbackOperatorNoteSchema = z.object({
  id: z.number().int(),
  body: z.string(),
  created_at: isoDateTime,
});

/** One row of the append-only triage trail. */
export const feedbackTriageEventPublicSchema = z.object({
  action: feedbackTriageActionSchema,
  old_state: z.string().nullable(),
  new_state: z.string().nullable(),
  created_at: isoDateTime,
});

/** Everything administrators have added to a report. */
export const feedbackOperatorAddedSchema = z.object({
  status: feedbackStatusSchema,
  duplicate_of: z.string().nullable(),
  duplicates: z.array(z.string()),
  notes: z.array(feedbackOperatorNoteSchema),
  events: z.array(feedbackTriageEventPublicSchema),
});

/** One report, its three sources kept apart. */
export const feedbackTriageDetailSchema = z.object({
  public_id: z.string(),
  category: feedbackCategorySchema,
  impact: feedbackImpactSchema,
  reporter_said: feedbackReporterSaidSchema,
  app_attached: feedbackAppAttachedSchema,
  operator_added: feedbackOperatorAddedSchema,
  fingerprint: z.string(),
  siblings: z.array(feedbackTriageSummarySchema),
  allowed_transitions: z.array(feedbackStatusSchema),
});

/** A GitHub issue draft, for copying or downloading. Nothing is published. */
export const feedbackIssueDraftSchema = z.object({
  title: z.string(),
  markdown: z.string(),
  source_public_ids: z.array(z.string()),
});

export type FeedbackStatusT = z.infer<typeof feedbackStatusSchema>;
export type AdminCapabilitiesT = z.infer<typeof adminCapabilitiesSchema>;
export type FeedbackTriageSummaryT = z.infer<typeof feedbackTriageSummarySchema>;
export type FeedbackTriageDetailT = z.infer<typeof feedbackTriageDetailSchema>;
export type FeedbackOperatorNoteT = z.infer<typeof feedbackOperatorNoteSchema>;
export type FeedbackIssueDraftT = z.infer<typeof feedbackIssueDraftSchema>;

// ---------------------------------------------------------------------------
// One ribbon per pass (#3726 / #3727) — nested in GET /progress/overview's arc
// ---------------------------------------------------------------------------

/** How a pass began. */
export const passOriginSchema = z.enum([
  'first_run',
  'rescaffold',
  'begin_again',
  'backfill',
  'metta_return',
  'restart',
]);

/** A habit's most recent unlock in one pass, at the program number it carried then. */
export const passMarkerSchema = z.object({
  habit_id: z.number().int(),
  name: z.string(),
  icon: z.string(),
  program_number: z.number().int(),
  /** Counted from this pass's own start, 1..36. */
  week: z.number().int(),
  unlocked_on: isoDate,
  /** Ended pass: locked at its end. Live pass: locked now. */
  currently_locked: z.boolean(),
});

/** One recorded (or held) pass through the ten stages, oldest first in the arc. */
export const arcPassSchema = z.object({
  pass_number: z.number().int(),
  started_on: isoDate,
  ended_on: isoDate.nullable(),
  origin: passOriginSchema,
  state: z.enum(['pending', 'live', 'ended']),
  days_until_start: z.number().int(),
  reached_stage: z.number().int().nullable(),
  reached_week: z.number().int().nullable(),
  completed: z.boolean(),
  markers: z.array(passMarkerSchema),
});

/**
 * One Metta Return arc drawn as its own ribbon segment (#3745, #3746), oldest
 * first in the arc. Named apart from ``returnArcSchema`` (the ``/metta-return``
 * arc) so the conformance guard matches it to ``ReturnArcSegment``.
 */
export const returnArcSegmentSchema = z.object({
  /** The day the arc's elapsed time counts from; a resume moves it forward by the pause. */
  started_on: isoDate,
  /** The day it was left; null while it has not been. */
  ended_on: isoDate.nullable(),
  state: z.enum(['active', 'paused', 'complete', 'left']),
  weeks_total: z.number().int().min(RETURN_MIN_WEEK),
  /** The current week, or the week it was paused or left in. */
  reached_week: returnWeekNumber,
  completed: z.boolean(),
  /** The recorded pass live on ``started_on``; null outside every pass. */
  pass_number: z.number().int().nullable(),
});

export type PassMarkerT = z.infer<typeof passMarkerSchema>;
export type ArcPassT = z.infer<typeof arcPassSchema>;
export type ReturnArcSegmentT = z.infer<typeof returnArcSegmentSchema>;
