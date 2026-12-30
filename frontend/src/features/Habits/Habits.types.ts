//------------------
// Type Definitions
//------------------

export type HabitScreenMode = 'normal' | 'quickLog' | 'edit';

export interface Habit {
  // --- Fields from API (matches backend HabitWithGoals schema) ---
  id: number;
  stage: string;
  name: string;
  icon: string;
  streak: number;
  energy_cost: number;
  energy_return: number;
  start_date: Date;
  goals: Goal[];
  notificationTimes?: string[];
  notificationFrequency?: 'daily' | 'weekly' | 'custom' | 'off';
  notificationDays?: string[];
  milestoneNotifications?: boolean;
  /**
   * Persisted display order. The list endpoint sorts ascending by this
   * value, so the reorder modal needs to write it back through ``PUT
   * /habits/{id}`` for the order to survive a logout. ``null`` means
   * "unordered" — the backend buckets nulls last in ascending sort.
   */
  sort_order?: number | null;
  /** Carryover habits predate the program and render on negative laps. */
  is_carryover?: boolean;

  // --- Client-only fields (not from API) ---
  completions?: Completion[];
  /** Device-local notification IDs managed by expo-notifications. */
  notificationIds?: string[];
  last_completion_date?: Date;
  revealed?: boolean;
  /** Marks the offline/demo placeholder tiles, whose hard-coded start dates are not a real program start. */
  isDemoSeed?: boolean;
  /**
   * This row's habit and goal ids were minted on this device; no server row
   * answers to them yet. Distinct from `isDemoSeed`: a demo tile must never
   * reach the on-disk cache, while a client-minted row is the user's real
   * data and must.
   */
  hasClientMintedIds?: boolean;
}

export interface Goal {
  id?: number;
  title: string;
  tier: 'low' | 'clear' | 'stretch';
  target: number;
  target_unit: string;
  frequency: number;
  frequency_unit: string;
  days_of_week?: string[];
  is_additive: boolean;
  goal_group_id?: number | null;
}

export interface Completion {
  id?: string;
  timestamp: Date;
  /** Persisted user-calendar identity; absent only on legacy cached rows. */
  local_day?: string;
  completed_units: number;
}

export interface OnboardingHabit {
  id: string;
  name: string;
  icon: string;
  energy_cost: number;
  energy_return: number;
  stage: string;
  start_date: Date;
  goal_group_id?: number | null;
  /**
   * This pick names a habit that lives on the carryover lap, so its
   * ``start_date`` is when the user began it in their own life rather than a
   * position on the program cadence -- and nothing may derive the program's
   * anchor from it. Absent on a pick the user typed, whose date IS the day they
   * just chose, even when that pick turns out to match a carryover row.
   */
  is_carryover?: boolean;
  /**
   * This pick names a habit whose beginning the user has already lived, so the
   * merge will refuse to restamp its ``start_date`` and ``stage``. Carried so
   * the reorder step shows the date the save will actually keep instead of a
   * staggered one it is about to discard. Absent on a habit being taken on for
   * the first time, which has no beginning yet to keep.
   */
  keepsOwnBeginning?: boolean;
}

/**
 * What a re-scaffolding pass decided about one habit.
 *
 * The onboarding modal hands back a fresh list of picks, and until now that
 * list was the whole story: every row was created. It cannot be, once the user
 * already has habits -- the server rejects a second habit under a name the
 * caller already owns, so a re-entered name used to come back a swallowed 409
 * with the user's new rating discarded and the stale row untouched. A pick has
 * to say which existing row it means, and a row the picks do not name has to
 * say what becomes of it.
 *
 * The kinds are deliberately five rather than three, because "kept" hides two
 * different promises and "not picked" hides two different outcomes:
 *
 * - `new` is the only kind that mints ids on this device, and the only one that
 *   POSTs. It carries no `habitId` because there is no row to carry.
 * - `re-rated` adopts the pick's energy ratings, icon, stage and staggered
 *   start date onto the existing row, keeping its id, goals, completions and
 *   streak. One that has begun keeps its stage, start date and unlock state
 *   too; one that never began is locked again, to wait for its new day (#3768).
 * - `brought-along` is `re-rated` for a habit the user carries from before the
 *   program: it takes the new ratings and icon but keeps its own start date and
 *   stage, because that date is when the habit began in the user's life rather
 *   than a program date, and the negative lap is where it renders.
 * - `retained` is a row the picks never mentioned. Nothing it holds is
 *   overwritten; its position can still move, because the picks re-order the
 *   lap around it and an order that never reaches the server dies at the next
 *   logout. Omitting a habit is not asking to lose it: the DELETE cascades
 *   goals and completions server-side and cannot be undone, so an omission
 *   must never reach it.
 * - `released` is the explicit, confirmed choice to let a habit go, with the
 *   history that goes with it. Nothing derives this kind -- a caller has to
 *   state it.
 */
export type HabitDisposition =
  | { readonly kind: 'new'; readonly habit: OnboardingHabit }
  | { readonly kind: 're-rated'; readonly habitId: number; readonly habit: OnboardingHabit }
  | { readonly kind: 'brought-along'; readonly habitId: number; readonly habit: OnboardingHabit }
  | { readonly kind: 'retained'; readonly habitId: number }
  | { readonly kind: 'released'; readonly habitId: number };

/**
 * One decision per habit the pass touches, in the order the user revealed them.
 * Order is load-bearing: it is the order the merged program lap is stamped in.
 */
export type HabitMergePlan = readonly HabitDisposition[];

export interface GoalModalProps {
  visible: boolean;
  habit: Habit | null;
  onClose: () => void;
  onUpdateGoal: (_habitId: number, _updatedGoal: Goal) => void;
  /** Atomic all-tiers unit update — one batch PUT, one rollback (#289). */
  onUpdateGoalUnits: (
    _habitId: number,
    _changes: Partial<Pick<Goal, 'target_unit' | 'frequency' | 'frequency_unit'>>,
  ) => void;
  /** ``date`` backfills a past day; omit to log against today. */
  onLogUnit: (_habitId: number, _amount: number, _date?: Date) => void;
  onUpdateHabit: (_updatedHabit: Habit) => void;
}

export interface HabitTileProps {
  habit: Habit;
  locked?: boolean;
  // Handlers take the tile's own habit / index so the parent can pass stable
  // (useCallback) references shared across all rows; the tile binds them to its
  // habit internally. This keeps React.memo effective — a single-habit update
  // re-renders only that row (issue #468).
  onOpenGoals?: (_habit: Habit) => void;
  onLongPress?: (_habit: Habit) => void;
  onIconPress?: (_index: number) => void;
  /** Opens the habit's Story sheet from the tile's info glyph (#3526). */
  onOpenStory?: (_habit: Habit) => void;
  onUnlockHabit?: (_habitId: number) => void;
  /** Long-press-a-star fill logging; ``date`` backfills a past day (omit for today). */
  onLogUnit?: (_habitId: number, _amount: number, _date?: Date) => void;
  /**
   * IANA timezone used to bucket completions into the user's calendar day
   * for the progress bar / "Achieved Today" display. Defaults to UTC when
   * absent so legacy tests render without an auth context.
   */
  tz?: string;
  /** Border/accent color; falls back to ``STAGE_COLORS[habit.stage]`` when omitted. */
  stageColor?: string;
  /** Foreground for the achieved streak chip; positive stage chips retain white. */
  achievedTextColor?: string;
  /** Global (page-offset) index passed to ``onIconPress``; defaults to 0. */
  globalIndex?: number;
}

export interface HabitSettingsModalProps {
  visible: boolean;
  habit: Habit | null;
  onClose: () => void;
  onUpdate: (_updatedHabit: Habit) => void;
  onDelete: (_habitId: number) => void;
  onOpenReorderModal: (_habits: Habit[]) => void;
  allHabits: Habit[];
}

export interface OnboardingModalProps {
  visible: boolean;
  onClose: () => void;
  /**
   * Bare picks on a first run, a stated plan once the user has habits to
   * review. The union is the whole point: a first-run pass has no row to name,
   * while a review pass knows exactly which row each pick means and which rows
   * the user chose to let go of, and only a stated plan can carry a release.
   *
   * ``programStartDay`` is the ``YYYY-MM-DD`` the start-date picker showed --
   * the program's anchor, sent to the server exactly as picked (#3097).
   */
  onSaveHabits: (
    _habits: readonly OnboardingHabit[] | HabitMergePlan,
    _programStartDay?: string,
    _options?: ScaffoldSaveOptions,
  ) => void;
  /**
   * The habits the user already has, so the modal can ask about them instead of
   * starting from nothing. Optional and empty by default: a first run has none,
   * and the whole five-step flow below is unchanged when the list is empty.
   */
  existingHabits?: readonly Habit[];
  /** Account timezone: "today", the start-date picker's ceiling, is counted in it (#3097). */
  userTimezone?: string;
}

/** How a reorder commit should report a refusal. */
export interface SaveOrderOptions {
  /**
   * The start date was saved in this sitting, so the rows being committed are
   * owed to it. A refused re-lay then restores the rows silently and leaves the
   * caller to say the date saved but the habits did not move (#3707) -- the
   * stock "your previous order was restored" alert would hide that the anchor
   * already moved.
   */
  anchorSaved?: boolean;
}

/**
 * Commit a reorder. Resolves whether the rows LANDED: ``true`` once every PUT
 * did, ``false`` once a refusal has been rolled back. It resolves only when the
 * act has settled and never rejects (#2755), so a caller can wait on it to
 * close, and branch on it to stay open (#3707).
 */
export type SaveHabitOrder = (_habits: Habit[], _options?: SaveOrderOptions) => Promise<boolean>;

export interface ReorderHabitsModalProps {
  visible: boolean;
  habits: Habit[];
  /** Account timezone used to keep the selected calendar day stable on the wire. */
  userTimezone?: string;
  onClose: () => void;
  /**
   * Commits the order. Resolves when the reorder has SETTLED -- persisted, or
   * refused and rolled back by the caller, which surfaces its own refusal --
   * so the modal has something truthful to close on (#2755), and says whether
   * the rows landed, so the modal can stay open on a start date that saved
   * when its rows did not (#3707).
   */
  onSaveOrder: SaveHabitOrder;
}

/** Atomic goal ladder supplied when a timer link creates a habit. */
export interface HabitGoalSetup {
  target_unit: string;
  frequency: number;
  frequency_unit: string;
  low: number;
  clear: number;
  stretch: number;
}

export interface AddHabitInput {
  goals?: HabitGoalSetup;
  revealed?: boolean;
  name: string;
  icon: string;
  energy_cost?: number;
  energy_return?: number;
}

export interface HabitsActions {
  loadHabits: () => Promise<void>;
  updateGoal: (_habitId: number, _updatedGoal: Goal) => void;
  updateGoalUnits: (
    _habitId: number,
    _changes: Partial<Pick<Goal, 'target_unit' | 'frequency' | 'frequency_unit'>>,
  ) => void;
  /** ``date`` backfills a past day; omit to log against today. */
  logUnit: (_habitId: number, _amount: number, _date?: Date) => void;
  updateHabit: (_updatedHabit: Habit) => void;
  deleteHabit: (_habitId: number) => void;
  /** ``isCarryover`` slots the new habit onto the negative laps; defaults to a program add. */
  addHabit: (_input: AddHabitInput, _isCarryover?: boolean) => Promise<void>;
  /** Resolves whether the reorder landed, once persisted or rolled back (#2755, #3707). */
  saveHabitOrder: SaveHabitOrder;
  /** Mirrors ``OnboardingModalProps.onSaveHabits``: the screen passes this straight through. */
  onboardingSave: (
    _input: readonly OnboardingHabit[] | HabitMergePlan,
    _programStartDay?: string,
    _options?: ScaffoldSaveOptions,
  ) => Promise<void>;
  iconPress: (_index: number) => void;
  emojiSelect: (_emoji: string) => void;
  revealAllHabits: () => void;
  lockUntouchedHabits: () => void;
  unlockHabit: (_habitId: number) => void;
}

export interface HabitsUIFlags {
  showEnergyCTA: boolean;
  showArchiveMessage: boolean;
  archiveEnergyCTA: () => void;
}

export interface UseHabitsReturn {
  habits: Habit[];
  loading: boolean;
  error: string | null;
  selectedHabit: Habit | null;
  setSelectedHabit: (_habit: Habit | null) => void;
  mode: HabitScreenMode;
  setMode: (_mode: HabitScreenMode) => void;
  actions: HabitsActions;
  ui: HabitsUIFlags;
  /** Exposed only for testing — do not use in production code. */
  setHabitsForTesting: (_habits: Habit[]) => void;
}

/**
 * Where a scaffolding save says its start day did not take -- a refusal, or a
 * pick that never reached the server (#3728). The modal renders it in a dialog:
 * ``Alert.alert`` shows nothing on react-native-web.
 */
export type ScaffoldSaveNotify = (_message: string) => void;

/** What the modal tells a scaffolding save beyond the picks and the day (#3728). */
export interface ScaffoldSaveOptions {
  /** Where to say the start day did not take; a native alert when absent. */
  notify?: ScaffoldSaveNotify;
  /**
   * Whether the save opens a new pass -- the decision the modal showed the
   * person, window and all. Read from the store at save time when absent.
   */
  opensPass?: boolean;
}
