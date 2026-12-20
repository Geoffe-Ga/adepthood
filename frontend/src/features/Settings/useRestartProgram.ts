/**
 * ``useRestartProgram`` — the Settings Restart's one confirm and what follows it
 * (#3954).
 *
 * Asking opens the confirm; accepting restarts the program at Beige of this
 * cycle, today (``POST /stages/restart``), re-reads the stages in the account
 * zone, then hands straight on: to Energy Scaffolding when the habits ring is
 * kept, through the same session-bound handoff the Course uses (#3328, #3423),
 * or to the Map when it is not. A refused restart keeps the confirm open with
 * its error and moves nowhere. A ref holds the call so a second accept in the
 * same frame sends nothing.
 */
import { useNavigation, type NavigationProp } from '@react-navigation/native';
import { useCallback, useRef, useState } from 'react';

import { RESTART_ERROR } from './restartProgramCopy';

import { useAuth } from '@/context/AuthContext';
import { captureCourseSession, type CourseSession } from '@/features/Course/courseSession';
import { stageService } from '@/features/Map/services/stageService';
import { landingDestination } from '@/navigation/destinations';
import { navigateToTab } from '@/navigation/navigateToTab';
import type { RootStackParamList } from '@/navigation/RootStack';
import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';

export interface RestartProgram {
  open: boolean;
  pending: boolean;
  error: string | null;
  ask: () => void;
  cancel: () => void;
  confirm: () => Promise<void>;
}

type Navigate = NavigationProp<RootStackParamList>['navigate'];

/** Where a finished Restart goes: scaffolding for a habits keeper, else the Map. */
function handOn(navigate: Navigate, session: CourseSession): void {
  if (!session.current()) return;
  const preferences = useDepthPreferencesStore.getState();
  if (!preferences.enable_habits) {
    // The Map, unless it was turned off too (#4017): then the first screen kept.
    navigateToTab({ navigate }, preferences.enable_map ? 'Map' : landingDestination(preferences));
    return;
  }
  navigate('Tabs', {
    screen: 'Habits',
    params: {
      onboardingIntent: 'energy-scaffolding',
      onboardingOwner: session.owner,
      onboardingGeneration: session.generation,
      onboardingSession: session.session,
    },
  });
}

export function useRestartProgram(): RestartProgram {
  const navigation = useNavigation<NavigationProp<RootStackParamList>>();
  const { userTimezone } = useAuth();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const ask = useCallback((): void => {
    setError(null);
    setOpen(true);
  }, []);
  const cancel = useCallback((): void => setOpen(false), []);
  const confirm = useCallback(async (): Promise<void> => {
    if (inFlight.current) return;
    const session = captureCourseSession();
    if (session === null) {
      setError(RESTART_ERROR);
      return;
    }
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      await stageService.restartProgram(session.token, userTimezone);
    } catch {
      setError(RESTART_ERROR);
      return;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
    setOpen(false);
    handOn(navigation.navigate, session);
  }, [navigation, userTimezone]);
  return { open, pending, error, ask, cancel, confirm };
}
