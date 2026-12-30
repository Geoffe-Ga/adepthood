/**
 * ``CreatePracticeWizard`` — guided author flow for a new custom practice.
 *
 * Funnels the user through four lightweight steps so the 11-mode catalog
 * never collapses into a single mega-form (custom-practices-07 UX
 * guard-rail #4):
 *
 *   0. Entry — start from a preset (recommended) or from scratch.
 *   1. Mode picker — categorized cards.
 *   2. Configurator — renders the existing per-mode form.
 *   3. Metadata + assignment — name, description, instructions,
 *      default_duration_minutes, optional stage_number.
 *
 * A copy flow (opened with ``route.params.prefill``) instead leads with a
 * dedicated name step so the user renames the copy first, then flows straight
 * into the configurator and save — the ordered steps are flow-dependent and
 * fixed once at init.
 *
 * On submit the wizard POSTs ``/practices/`` and, when the user pinned a
 * stage, follows with ``POST /user-practices/`` so the new draft is
 * already active for that stage. Submissions navigate to ``PracticeDetail``
 * for the brand-new row; if the stage-assign step fails the failure message
 * is carried along in the ``assignError`` route param so the detail screen
 * can surface it (the draft still exists, so the user retries there rather
 * than staying stuck in the wizard).
 */

import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { ChevronLeft } from 'lucide-react-native';
import React, { useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { defaultConfigFor, isDurationDriven, suggestedDurationFor } from '../configurator/defaults';
import { ErrorList } from '../configurator/forms/shared';
import type { ModeConfig } from '../engine/types';
import { validateModeConfig } from '../engine/validation';

import { practices, userPractices } from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { IconLabel } from '@/components/IconLabel';
import {
  contentColumn,
  BORDER_RADIUS,
  SPACING,
  accent,
  colors,
  editorialType,
  ink,
  surface,
  surfaceShadow,
} from '@/design/tokens';
import ConfiguratorBody from '@/features/Practice/components/ConfiguratorBody';
import ModePicker, { type PickableMode } from '@/features/Practice/components/ModePicker';
import StageSelector from '@/features/Practice/components/StageSelector';
import { FALLBACK_STAGE } from '@/features/Practice/constants';
import { formatDuration } from '@/features/Practice/utils/formatDuration';
import { parsePositiveInt } from '@/features/Practice/utils/parsePositiveInt';
import type { RootStackParamList } from '@/navigation/RootStack';

export type CreatePracticeWizardProps = NativeStackScreenProps<
  RootStackParamList,
  'CreatePractice'
>;

export const PRACTICE_NAME_MAX = 120;
export const PRACTICE_DESCRIPTION_MAX = 1_000;
export const PRACTICE_INSTRUCTIONS_MAX = 2_000;
const PRACTICE_NAME_MIN = 1;
const DEFAULT_SUGGESTED_MINUTES = 10;

type WizardStep = 'name' | 'entry' | 'mode' | 'configure' | 'metadata';

interface WizardState {
  step: WizardStep;
  // The ordered steps for this run. A copy (route prefill) starts by naming the
  // copy; a from-scratch author starts at the entry choice. Set once at init.
  steps: readonly WizardStep[];
  mode: PickableMode | null;
  config: ModeConfig | null;
  name: string;
  description: string;
  instructions: string;
  duration: number;
  stageNumber: number | null;
}

// From-scratch flow: choose an entry, pick a mode, configure it, then name+save.
const STEP_ORDER: readonly WizardStep[] = ['entry', 'mode', 'configure', 'metadata'];
// Copy flow: name the copy first (prefilled verbatim), then configure and save.
const COPY_STEP_ORDER: readonly WizardStep[] = ['name', 'configure', 'metadata'];

const EMPTY_STATE: WizardState = {
  step: 'entry',
  steps: STEP_ORDER,
  mode: null,
  config: null,
  name: '',
  description: '',
  instructions: '',
  duration: 0,
  stageNumber: null,
};

function initialState(initial: InitialPrefill | undefined): WizardState {
  if (initial === undefined) return EMPTY_STATE;
  return {
    ...EMPTY_STATE,
    step: 'name',
    steps: COPY_STEP_ORDER,
    mode: initial.config.mode,
    config: initial.config,
    name: initial.name ?? '',
    description: initial.description ?? '',
    instructions: initial.instructions ?? '',
    duration: initial.duration ?? 0,
    stageNumber: initial.stageNumber ?? null,
  };
}

/** The step before ``current`` in ``steps``; falls back to ``current`` at the head. */
function prevStep(steps: readonly WizardStep[], current: WizardStep): WizardStep {
  const previous = steps[steps.indexOf(current) - 1];
  return previous ?? current;
}

interface InitialPrefill {
  config: ModeConfig;
  name?: string;
  description?: string;
  instructions?: string;
  duration?: number;
  stageNumber?: number | null;
}

const STEP_TITLES: Record<WizardStep, string> = {
  name: 'Name your practice',
  entry: 'How would you like to start?',
  mode: 'Pick a mode',
  configure: 'Configure',
  metadata: 'Name and save',
};

/**
 * Top-level screen — owns wizard state and renders the active step.
 *
 * Routes that opened the wizard from a preset row pass
 * ``route.params.prefill``; the wizard then jumps past the entry step
 * with the chosen mode and config pre-populated.
 */
export function CreatePracticeWizard(props: CreatePracticeWizardProps): React.JSX.Element {
  const [state, setState] = useState<WizardState>(() => initialState(props.route.params?.prefill));
  const submit = useSubmitController(props, state);
  const goTo = (next: WizardStep) => setState((prev) => ({ ...prev, step: next }));
  const setMode = (mode: PickableMode) => setState((prev) => transitionMode(prev, mode));
  const insets = useSafeAreaInsets();
  // Insets live on an outer View (not the KeyboardAvoidingView, which owns its
  // own bottom padding from the keyboard height); the KAV composes inside it.
  return (
    <View
      style={[styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
      testID="create-practice-wizard"
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.screen}
        testID="create-practice-keyboard-avoider"
      >
        <StepIndicator step={state.step} steps={state.steps} />
        <ScrollView
          contentContainerStyle={styles.body}
          keyboardShouldPersistTaps="handled"
          testID="create-practice-form"
        >
          <StepView
            state={state}
            setState={setState}
            goTo={goTo}
            setMode={setMode}
            submit={submit}
            onPickPreset={() => props.navigation.navigate('Catalog')}
          />
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

function transitionMode(prev: WizardState, mode: PickableMode): WizardState {
  // Every pickable mode has a default config + form, so there is no
  // "unsupported" branch — build the config and advance.
  const config = defaultConfigFor(mode);
  return {
    ...prev,
    mode,
    config,
    duration: prev.duration === 0 ? suggestedDurationFor(config) : prev.duration,
    step: 'configure',
  };
}

interface StepViewProps {
  state: WizardState;
  setState: React.Dispatch<React.SetStateAction<WizardState>>;
  goTo: (step: WizardStep) => void;
  setMode: (mode: PickableMode) => void;
  submit: SubmitController;
  /** Opens the Practice catalog (preset picker); a chosen preset copies into a fresh wizard via route prefill (issue #472). */
  onPickPreset: () => void;
}

const StepView = (props: StepViewProps): React.JSX.Element => {
  switch (props.state.step) {
    case 'name':
      return (
        <NameStep
          state={props.state}
          setState={props.setState}
          onNext={() => props.goTo('configure')}
        />
      );
    case 'entry':
      return (
        <EntryStep onPickPreset={props.onPickPreset} onStartScratch={() => props.goTo('mode')} />
      );
    case 'mode':
      return (
        <ModeStep
          mode={props.state.mode}
          onSelect={props.setMode}
          onBack={() => props.goTo('entry')}
        />
      );
    case 'configure':
      return (
        <ConfigureStep
          mode={props.state.mode}
          config={props.state.config}
          onChange={(config) =>
            props.setState((prev) => ({
              ...prev,
              config,
              duration: prev.duration === 0 ? suggestedDurationFor(config) : prev.duration,
            }))
          }
          onBack={() => props.goTo(prevStep(props.state.steps, 'configure'))}
          onNext={() => props.goTo('metadata')}
        />
      );
    case 'metadata':
      return (
        <MetadataStep
          state={props.state}
          setState={props.setState}
          submit={props.submit}
          onBack={() => props.goTo('configure')}
        />
      );
  }
};

interface StepIndicatorProps {
  step: WizardStep;
  steps: readonly WizardStep[];
}

const StepIndicator = ({ step, steps }: StepIndicatorProps): React.JSX.Element => {
  const index = steps.indexOf(step);
  const label = `Step ${index + 1} of ${steps.length}: ${STEP_TITLES[step]}`;
  return (
    <View
      accessibilityRole="header"
      accessibilityLiveRegion="polite"
      accessibilityLabel={label}
      style={styles.indicator}
      testID="create-practice-step-indicator"
    >
      <View style={styles.indicatorContent}>
        <View style={styles.progressTrack}>
          {steps.map((s, i) => (
            <View
              key={s}
              style={[styles.progressSegment, i <= index && styles.progressSegmentFilled]}
            />
          ))}
        </View>
        <Text style={styles.indicatorStep}>
          Step {index + 1} of {steps.length}
        </Text>
        <Text style={styles.indicatorTitle}>{STEP_TITLES[step]}</Text>
      </View>
    </View>
  );
};

interface NameStepProps {
  state: WizardState;
  setState: React.Dispatch<React.SetStateAction<WizardState>>;
  onNext: () => void;
}

/**
 * First step of a copy flow: name the copy before touching the config.
 *
 * The field is prefilled verbatim with the original name (no automatic
 * suffix or prefix) and editable; duplicate names are allowed. Continue is
 * disabled with an inline required message while the trimmed name is empty.
 */
const NameStep = ({ state, setState, onNext }: NameStepProps): React.JSX.Element => {
  const nameEmpty = state.name.trim().length === 0;
  return (
    <View testID="create-practice-step-name">
      <Text style={styles.bodyLead}>Give your copy a name — edit it or keep the original.</Text>
      <NameField state={state} setState={setState} autoFocus />
      {nameEmpty && <ErrorList errors={['Name is required.']} />}
      <NavRow
        onNext={onNext}
        nextLabel="Continue"
        nextDisabled={nameEmpty}
        nextTestID="create-practice-name-next"
      />
    </View>
  );
};

interface EntryStepProps {
  onPickPreset: () => void;
  onStartScratch: () => void;
}

const EntryStep = ({ onPickPreset, onStartScratch }: EntryStepProps): React.JSX.Element => (
  <View testID="create-practice-step-entry">
    <EntryCard
      title="Start from a preset"
      subtitle="Customize a copy from the catalog."
      testID="create-practice-from-preset"
      onPress={onPickPreset}
    />
    <EntryCard
      title="Start from scratch"
      subtitle="Pick a mode and configure it."
      testID="create-practice-from-scratch"
      onPress={onStartScratch}
    />
  </View>
);

interface ModeStepProps {
  mode: PickableMode | null;
  onSelect: (mode: PickableMode) => void;
  onBack: () => void;
}

const ModeStep = ({ mode, onSelect, onBack }: ModeStepProps): React.JSX.Element => (
  <View testID="create-practice-step-mode">
    <Text style={styles.bodyLead}>Grouped by intent — tap one to configure.</Text>
    <ModePicker selectedMode={mode} onSelect={onSelect} />
    <BackButton onPress={onBack} />
  </View>
);

interface ConfigureStepProps {
  mode: PickableMode | null;
  config: ModeConfig | null;
  onChange: (config: ModeConfig) => void;
  onBack: () => void;
  onNext: () => void;
}

const ConfigureStep = (props: ConfigureStepProps): React.JSX.Element => {
  const { mode, config } = props;
  if (mode === null) {
    return <NoticeView testID="create-practice-configure-empty" message="Pick a mode first." />;
  }
  if (config === null) {
    // Defensive: defaultConfigFor covers every mode, so this is unreachable in
    // practice — it guards against a future mode added without a default.
    return (
      <View testID="create-practice-step-configure">
        <NoticeView
          testID="create-practice-configure-unsupported"
          message="This mode isn't configurable in the wizard yet. Pick a different mode or wait for the next app update."
        />
        <BackButton onPress={props.onBack} />
      </View>
    );
  }
  const errors = validateModeConfig(config);
  const canProceed = errors.length === 0;
  return (
    <View testID="create-practice-step-configure">
      <Text style={styles.bodyLead}>Defaults are filled in — tweak or continue.</Text>
      <ConfiguratorBody
        config={config}
        onChange={props.onChange}
        renderFallback={renderWizardFallback}
      />
      <ErrorList errors={errors} />
      <NavRow
        onBack={props.onBack}
        onNext={props.onNext}
        nextLabel="Next"
        nextDisabled={!canProceed}
        nextTestID="create-practice-configure-next"
      />
    </View>
  );
};

/** Title-case a mode key for user-facing copy (e.g. ``mindful_anchor`` → "Mindful anchor"). */
const humanizeMode = (mode: string): string => {
  const spaced = mode.replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

// Defensive: every current mode has a form, but if a future mode maps to null
// the notice must name *that* mode, not a hardcoded one.
const renderWizardFallback = (mode: string): React.JSX.Element => (
  <NoticeView
    testID="create-practice-configure-fallback"
    message={`You'll be able to adjust ${humanizeMode(mode)} soon. For now it saves with the settings shown below.`}
  />
);

interface MetadataStepProps {
  state: WizardState;
  setState: React.Dispatch<React.SetStateAction<WizardState>>;
  submit: SubmitController;
  onBack: () => void;
}

const MetadataStep = (props: MetadataStepProps): React.JSX.Element => {
  const errors = metadataErrors(props.state);
  const canSubmit = errors.length === 0 && !props.submit.busy;
  return (
    <View testID="create-practice-step-metadata">
      <NameField state={props.state} setState={props.setState} />
      <DescriptionField state={props.state} setState={props.setState} />
      <InstructionsField state={props.state} setState={props.setState} />
      {showsDurationField(props.state) && (
        <DurationField state={props.state} setState={props.setState} />
      )}
      <StageField state={props.state} setState={props.setState} />
      <ErrorList errors={errors} />
      {props.submit.apiError !== null && (
        <Text style={styles.apiError} testID="create-practice-api-error">
          {props.submit.apiError}
        </Text>
      )}
      <NavRow
        onBack={props.onBack}
        onNext={() => props.submit.run()}
        nextLabel={props.submit.busy ? 'Saving…' : 'Save practice'}
        nextDisabled={!canSubmit}
        nextTestID="create-practice-submit"
      />
    </View>
  );
};

interface MetadataFieldProps {
  state: WizardState;
  setState: React.Dispatch<React.SetStateAction<WizardState>>;
}

interface NameFieldProps extends MetadataFieldProps {
  /** Autofocus the input when the name step opens as step 1 of a copy flow. */
  autoFocus?: boolean;
}

const NameField = ({ state, setState, autoFocus = false }: NameFieldProps): React.JSX.Element => (
  <FieldLabel label="Name">
    <TextInput
      accessibilityLabel="Practice name"
      value={state.name}
      onChangeText={(name) => setState((prev) => ({ ...prev, name }))}
      placeholder="e.g. Awareness bells"
      maxLength={PRACTICE_NAME_MAX}
      autoFocus={autoFocus}
      style={styles.input}
      testID="create-practice-name"
    />
  </FieldLabel>
);

const DescriptionField = ({ state, setState }: MetadataFieldProps): React.JSX.Element => (
  <FieldLabel label="Description (optional)">
    <TextInput
      accessibilityLabel="Practice description"
      value={state.description}
      onChangeText={(description) => setState((prev) => ({ ...prev, description }))}
      placeholder="One-liner you'll see in the catalog."
      maxLength={PRACTICE_DESCRIPTION_MAX}
      multiline
      style={[styles.input, styles.inputMultiline]}
      testID="create-practice-description"
    />
  </FieldLabel>
);

const InstructionsField = ({ state, setState }: MetadataFieldProps): React.JSX.Element => (
  <FieldLabel label="Instructions (optional)">
    <TextInput
      accessibilityLabel="Practice instructions"
      value={state.instructions}
      onChangeText={(instructions) => setState((prev) => ({ ...prev, instructions }))}
      placeholder="How to do this practice."
      maxLength={PRACTICE_INSTRUCTIONS_MAX}
      multiline
      style={[styles.input, styles.inputMultiline]}
      testID="create-practice-instructions"
    />
  </FieldLabel>
);

const DurationField = ({ state, setState }: MetadataFieldProps): React.JSX.Element => {
  const suggested = state.config ? suggestedDurationFor(state.config) : DEFAULT_SUGGESTED_MINUTES;
  return (
    <FieldLabel label="Default duration (minutes)">
      <TextInput
        accessibilityLabel="Default duration in minutes"
        value={state.duration === 0 ? '' : String(state.duration)}
        onChangeText={(raw) =>
          setState((prev) => ({ ...prev, duration: parsePositiveInt(raw) ?? 0 }))
        }
        keyboardType="number-pad"
        placeholder={String(suggested)}
        style={styles.input}
        testID="create-practice-duration"
      />
      <Text style={styles.fieldHelp} testID="create-practice-duration-suggested">
        Suggested: {formatDuration(suggested)}
      </Text>
    </FieldLabel>
  );
};

const StageField = ({ state, setState }: MetadataFieldProps): React.JSX.Element => (
  <View style={styles.field} testID="create-practice-stage-field">
    <Text style={styles.fieldLabel}>Assign to a stage (optional)</Text>
    <Text style={styles.fieldHelp}>Makes this your active practice for that stage.</Text>
    <StageSelector
      variant="radio"
      selectedStage={state.stageNumber}
      onSelect={(n) => setState((prev) => ({ ...prev, stageNumber: n }))}
      onSkip={() => setState((prev) => ({ ...prev, stageNumber: null }))}
      testIDPrefix="create-practice-stage"
    />
  </View>
);

interface FieldLabelProps {
  label: string;
  children: React.ReactNode;
}

const FieldLabel = ({ label, children }: FieldLabelProps): React.JSX.Element => (
  <View style={styles.field}>
    <Text style={styles.fieldLabel}>{label}</Text>
    {children}
  </View>
);

interface EntryCardProps {
  title: string;
  subtitle: string;
  testID: string;
  onPress: () => void;
}

const EntryCard = ({ title, subtitle, testID, onPress }: EntryCardProps): React.JSX.Element => (
  <TouchableOpacity
    accessibilityRole="button"
    accessibilityLabel={title}
    onPress={onPress}
    style={styles.entryCard}
    testID={testID}
  >
    <Text style={styles.entryCardTitle}>{title}</Text>
    <Text style={styles.entryCardSubtitle}>{subtitle}</Text>
  </TouchableOpacity>
);

interface BackButtonProps {
  onPress: () => void;
}

const BackButton = ({ onPress }: BackButtonProps): React.JSX.Element => (
  <TouchableOpacity
    accessibilityRole="button"
    accessibilityLabel="Back"
    onPress={onPress}
    style={styles.backButton}
    testID="create-practice-back"
  >
    <IconLabel icon={ChevronLeft} textStyle={styles.backButtonText}>
      Back
    </IconLabel>
  </TouchableOpacity>
);

interface NavRowProps {
  // Omitted on step 1 (the name step of a copy flow), which has nothing to go back to.
  onBack?: () => void;
  onNext: () => void;
  nextLabel: string;
  nextDisabled?: boolean;
  nextTestID: string;
}

const NavRow = ({
  onBack,
  onNext,
  nextLabel,
  nextDisabled = false,
  nextTestID,
}: NavRowProps): React.JSX.Element => (
  <View style={styles.navRow}>
    {onBack ? <BackButton onPress={onBack} /> : <View />}
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={nextLabel}
      accessibilityState={{ disabled: nextDisabled }}
      onPress={nextDisabled ? undefined : onNext}
      style={[styles.primaryButton, nextDisabled && styles.disabledButton]}
      testID={nextTestID}
    >
      <Text style={styles.primaryButtonText}>{nextLabel}</Text>
    </TouchableOpacity>
  </View>
);

interface NoticeProps {
  message: string;
  testID: string;
}

const NoticeView = ({ message, testID }: NoticeProps): React.JSX.Element => (
  <View style={styles.notice} testID={testID}>
    <Text style={styles.noticeText}>{message}</Text>
  </View>
);

interface SubmitController {
  busy: boolean;
  apiError: string | null;
  run: () => Promise<void>;
}

/**
 * Create the catalog draft, or reuse the one minted on an earlier tap.
 *
 * ``stage_number`` is required on ``POST /practices/`` (catalog rows are
 * stage-scoped), so a "Skip stage" choice mints the draft under
 * FALLBACK_STAGE. The id is cached in ``draftIdRef`` so a retry after a
 * failed stage-assign only re-tries the assign step instead of minting a
 * second draft. See ``features/Practice/constants.ts`` for the rationale.
 * Note: edits made after the draft is minted are not re-sent on retry — the
 * cached row is reused as-is.
 */
async function createOrReuseDraft(
  state: WizardState,
  config: ModeConfig,
  draftIdRef: React.MutableRefObject<number | null>,
): Promise<number> {
  if (draftIdRef.current !== null) return draftIdRef.current;
  const created = await practices.create({
    stage_number: state.stageNumber ?? FALLBACK_STAGE,
    name: state.name.trim(),
    description: state.description.trim(),
    instructions: state.instructions.trim(),
    default_duration_minutes: deriveDefaultDuration(config, state.duration),
    mode: config.mode,
    mode_config: config,
  });
  draftIdRef.current = created.id;
  return created.id;
}

/**
 * Reconcile ``default_duration_minutes`` with the timer's own duration.
 *
 * For a duration-driven mode the countdown lives in ``mode_config`` (e.g.
 * ``metronome.timer.duration_minutes``), so the saved default is derived
 * from it — the standalone field is hidden and the two numbers agree. Every
 * other mode threads the user-typed field value through unchanged.
 */
function deriveDefaultDuration(config: ModeConfig, typedDuration: number): number {
  return isDurationDriven(config.mode) ? suggestedDurationFor(config) : typedDuration;
}

/** The standalone duration field shows only for modes without an inherent duration. */
function showsDurationField(state: WizardState): boolean {
  return state.config === null || !isDurationDriven(state.config.mode);
}

/**
 * Assign the draft as the active practice for the pinned stage.
 *
 * A stage-assign failure is recoverable — the draft already exists — so the
 * error message is returned (not thrown) and carried to ``PracticeDetail``
 * via the ``assignError`` route param, where the user retries rather than
 * staying trapped in the wizard. Returns ``null`` on success (or when no
 * stage was pinned); the caught message otherwise.
 */
async function tryAssign(
  practiceId: number,
  stageNumber: number | null,
  draftIdRef: React.MutableRefObject<number | null>,
): Promise<string | null> {
  if (stageNumber === null) {
    draftIdRef.current = null;
    return null;
  }
  try {
    await userPractices.create({ practice_id: practiceId, stage_number: stageNumber });
    draftIdRef.current = null;
    return null;
  } catch (err) {
    return formatApiError(err, { fallback: 'Could not assign practice to the stage.' });
  }
}

function navigateToDetail(
  props: CreatePracticeWizardProps,
  practiceId: number,
  assignError: string | null,
): void {
  if (assignError === null) {
    props.navigation.replace('PracticeDetail', { practiceId });
    return;
  }
  props.navigation.replace('PracticeDetail', { practiceId, assignError });
}

function useSubmitController(
  props: CreatePracticeWizardProps,
  state: WizardState,
): SubmitController {
  const [busy, setBusy] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  // Remembers the draft minted this wizard session so a retry after a failed
  // stage-assign reuses it instead of creating a duplicate catalog row.
  const draftIdRef = useRef<number | null>(null);

  const run = async () => {
    if (state.config === null) return;
    setBusy(true);
    setApiError(null);
    let practiceId: number | null = null;
    let assignError: string | null = null;
    try {
      practiceId = await createOrReuseDraft(state, state.config, draftIdRef);
    } catch (err) {
      setApiError(formatApiError(err, { fallback: 'Could not save practice.' }));
    }
    if (practiceId !== null) {
      assignError = await tryAssign(practiceId, state.stageNumber, draftIdRef);
    }
    setBusy(false);
    // The draft exists once ``createOrReuseDraft`` returns, so navigate even
    // when the stage-assign failed. On failure the user lands on the detail
    // screen with the message shown via the ``assignError`` route param, where
    // they retry via "Use for stage" rather than staying stuck in the wizard.
    // ``draftIdRef`` is only cleared on a successful assign (in ``tryAssign``),
    // so a retry reuses the same draft instead of minting a duplicate.
    if (practiceId !== null) {
      navigateToDetail(props, practiceId, assignError);
    }
  };

  return { busy, apiError, run };
}

function metadataErrors(state: WizardState): string[] {
  const errors: string[] = [];
  if (state.name.trim().length < PRACTICE_NAME_MIN) {
    errors.push('Name is required.');
  }
  if (state.name.length > PRACTICE_NAME_MAX) {
    errors.push(`Keep the name to ${PRACTICE_NAME_MAX} characters or fewer.`);
  }
  if (state.description.length > PRACTICE_DESCRIPTION_MAX) {
    errors.push(`Keep the description to ${PRACTICE_DESCRIPTION_MAX} characters or fewer.`);
  }
  if (state.instructions.length > PRACTICE_INSTRUCTIONS_MAX) {
    errors.push(`Keep the instructions to ${PRACTICE_INSTRUCTIONS_MAX} characters or fewer.`);
  }
  if (!Number.isFinite(state.duration) || state.duration <= 0) {
    errors.push('Duration must be greater than 0.');
  }
  return errors;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: surface.canvas },
  body: { ...contentColumn, padding: SPACING.md, paddingBottom: SPACING.xl },
  indicator: {
    borderBottomWidth: 1,
    borderBottomColor: surface.hairline,
    backgroundColor: surface.raised,
  },
  indicatorContent: {
    ...contentColumn,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
  },
  progressTrack: { flexDirection: 'row', gap: SPACING.xs, marginBottom: SPACING.sm },
  progressSegment: {
    flex: 1,
    height: 3,
    borderRadius: BORDER_RADIUS.sm,
    backgroundColor: surface.hairline,
  },
  progressSegmentFilled: { backgroundColor: accent.primary },
  indicatorStep: {
    ...editorialType.caption,
    color: ink.soft,
    fontWeight: '600',
  },
  indicatorTitle: { ...editorialType.title, color: ink.primary, marginTop: 2 },
  bodyLead: {
    ...editorialType.body,
    color: ink.soft,
    marginBottom: SPACING.md,
  },
  entryCard: {
    backgroundColor: surface.raised,
    borderRadius: BORDER_RADIUS.lg,
    padding: SPACING.lg,
    marginBottom: SPACING.md,
    ...surfaceShadow.card,
  },
  entryCardTitle: { ...editorialType.title, color: ink.primary },
  entryCardSubtitle: {
    ...editorialType.caption,
    color: ink.soft,
    marginTop: SPACING.xs,
  },
  field: { marginBottom: SPACING.md },
  fieldLabel: {
    ...editorialType.note,
    color: ink.primary,
    marginBottom: SPACING.xs,
  },
  fieldHelp: {
    ...editorialType.caption,
    color: ink.soft,
    marginBottom: SPACING.xs,
  },
  input: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    paddingHorizontal: SPACING.sm,
    paddingVertical: SPACING.sm,
    fontSize: 14,
    color: ink.primary,
    backgroundColor: surface.raised,
  },
  inputMultiline: { minHeight: 64, textAlignVertical: 'top' },
  notice: {
    backgroundColor: surface.sunken,
    padding: SPACING.md,
    borderRadius: BORDER_RADIUS.md,
    marginBottom: SPACING.md,
  },
  noticeText: { ...editorialType.caption, color: ink.primary },
  navRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: SPACING.md,
  },
  backButton: { paddingVertical: SPACING.sm, paddingHorizontal: SPACING.md },
  backButtonText: { ...editorialType.note, color: accent.primary },
  primaryButton: {
    backgroundColor: accent.primary,
    paddingVertical: SPACING.sm,
    paddingHorizontal: SPACING.lg,
    borderRadius: BORDER_RADIUS.md,
  },
  primaryButtonText: { color: accent.onPrimary, fontWeight: '700', fontSize: 14 },
  disabledButton: { opacity: 0.5 },
  apiError: {
    color: colors.destructive.text,
    marginTop: SPACING.sm,
    fontSize: 13,
  },
});

export default CreatePracticeWizard;
