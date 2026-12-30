/**
 * Settings › Account › Habit Goblin (#4186): one switch, under the Workshop
 * account it depends on.
 *
 * Absent unless an account is linked and the server offers it. Off until
 * somebody turns it on here; nothing else in the app suggests it. The row stays
 * lit while a change is on its way rather than greying out, which on the web
 * would also take the keyboard's focus from the switch just pressed.
 */
import { Sprout } from 'lucide-react-native';
import React from 'react';

import { SettingsRowError } from './shared/SettingsRowError';
import { SettingsSwitchRow } from './shared/SettingsSwitchRow';
import { useHabitGoblinSwitch } from './useHabitGoblinSwitch';
import type { WorkshopLink } from './useWorkshopLink';
import {
  HABIT_GOBLIN_DESCRIPTION,
  HABIT_GOBLIN_LABEL,
  HABIT_GOBLIN_ON_STATUS,
} from './workshopLinkCopy';

const OfferedRow = ({
  link,
  allowed,
}: {
  link: WorkshopLink;
  allowed: boolean;
}): React.JSX.Element => {
  const control = useHabitGoblinSwitch(link, allowed);
  return (
    <SettingsSwitchRow
      icon={Sprout}
      label={HABIT_GOBLIN_LABEL}
      description={HABIT_GOBLIN_DESCRIPTION}
      status={allowed ? HABIT_GOBLIN_ON_STATUS : undefined}
      value={allowed}
      onValueChange={control.set}
      testID="settings-row-habit-goblin"
    >
      <SettingsRowError error={control.error} testID="habit-goblin-error" />
    </SettingsSwitchRow>
  );
};

const HabitGoblinRow = ({ link }: { link: WorkshopLink }): React.JSX.Element | null => {
  const habits = link.status?.linked === true ? link.status.habits : undefined;
  if (habits?.available !== true) return null;
  return <OfferedRow link={link} allowed={habits.allowed} />;
};

export default HabitGoblinRow;
