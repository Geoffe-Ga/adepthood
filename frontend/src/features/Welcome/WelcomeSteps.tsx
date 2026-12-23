/**
 * The two steps that follow the welcome's editorial panels (#4017): the screen
 * chooser, where each feature's pitch sits above its two switches, and the
 * closing step, which names where in Settings the choice can be changed later.
 * Both are presentational; ``WelcomeScreen`` owns the draft and the dismissal.
 */
import React from 'react';
import { ScrollView, Text, View } from 'react-native';

import { welcomeStyles as s } from './Welcome.styles';
import { WELCOME_DONE_STEP, WELCOME_SCREENS_STEP, type WelcomeStep } from './welcomeContent';

import { CalloutBand } from '@/components/layout/CalloutBand';
import { ShowcaseCard } from '@/components/layout/ShowcaseCard';
import type { ScreenFlag, ScreenFlags } from '@/features/Depth/screens';
import { ScreenToggleGroups } from '@/features/Depth/ScreenToggleGroups';

/** A step's eyebrow and title, read as the step's heading. */
const StepHeading = ({ step }: { step: WelcomeStep }): React.JSX.Element => (
  <>
    <Text style={s.eyebrow}>{step.eyebrow}</Text>
    <Text style={s.title} accessibilityRole="header">
      {step.title}
    </Text>
  </>
);

export interface WelcomeScreensStepProps {
  /** The heading and intro: the first-run chooser's, or the returning account's. */
  step?: WelcomeStep;
  choices: ScreenFlags;
  onChange: (_flag: ScreenFlag, _value: boolean) => void;
  onContinue: () => void;
}

/** The chooser: a short intro, then Journaling, Praxis and APTITUDE with their switches. */
export const WelcomeScreensStep = ({
  step = WELCOME_SCREENS_STEP,
  choices,
  onChange,
  onContinue,
}: WelcomeScreensStepProps): React.JSX.Element => (
  <>
    <ScrollView
      style={s.panel}
      contentContainerStyle={s.panelContent}
      testID="welcome-screens-step"
    >
      <ShowcaseCard>
        <View style={s.hero}>
          <StepHeading step={step} />
          <Text style={s.body}>{step.body}</Text>
          <ScreenToggleGroups
            values={choices}
            onChange={onChange}
            testIDPrefix="welcome-screens"
            tone="showcase"
          />
        </View>
      </ShowcaseCard>
    </ScrollView>
    <View style={s.footer}>
      <CalloutBand
        label="Continue"
        onPress={onContinue}
        accessibilityLabel="Save my screens"
        testID="welcome-screens-continue"
      />
    </View>
  </>
);

/** The closing step: where the screens live from now on, then Begin. */
export const WelcomeDoneStep = ({ onBegin }: { onBegin: () => void }): React.JSX.Element => (
  <>
    <ScrollView style={s.panel} contentContainerStyle={s.panelContent} testID="welcome-done-step">
      <ShowcaseCard>
        <View style={s.hero}>
          <StepHeading step={WELCOME_DONE_STEP} />
          <Text style={s.body} testID="welcome-screens-settings-note">
            {WELCOME_DONE_STEP.body}
          </Text>
        </View>
      </ShowcaseCard>
    </ScrollView>
    <View style={s.footer}>
      <CalloutBand
        label="Begin"
        onPress={onBegin}
        accessibilityLabel="Begin the journey"
        testID="welcome-begin"
      />
    </View>
  </>
);
