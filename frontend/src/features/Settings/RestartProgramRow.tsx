/**
 * Settings › Account › Restart the program (#3954).
 *
 * Offered to everyone, at any stage (owner decision, sheet
 * 2026-12-03-return-mode). The row only asks; the confirm, built on the
 * Return's own ``ReturnChoiceDialog``, says what restarts and what is kept, and
 * ``useRestartProgram`` carries it out and hands on to Energy Scaffolding.
 */
import { Sunrise } from 'lucide-react-native';
import React from 'react';

import {
  RESTART_BODY,
  RESTART_CANCEL,
  RESTART_CANCEL_A11Y,
  RESTART_CONFIRM,
  RESTART_CONFIRM_A11Y,
  RESTART_DESCRIPTION,
  RESTART_GUARANTEE,
  RESTART_HEADING,
  RESTART_LABEL,
  RESTART_SCRIM_A11Y,
} from './restartProgramCopy';
import { SettingsRow } from './shared/SettingsRow';
import { useRestartProgram } from './useRestartProgram';

import ReturnChoiceDialog, { type ReturnChoiceCopy } from '@/features/Return/ReturnChoiceDialog';

const RESTART_COPY: ReturnChoiceCopy = {
  heading: RESTART_HEADING,
  body: RESTART_BODY,
  guarantee: RESTART_GUARANTEE,
  confirm: RESTART_CONFIRM,
  confirmA11y: RESTART_CONFIRM_A11Y,
  cancel: RESTART_CANCEL,
  cancelA11y: RESTART_CANCEL_A11Y,
  scrimA11y: RESTART_SCRIM_A11Y,
};

const RestartProgramRow = (): React.JSX.Element => {
  const restart = useRestartProgram();
  return (
    <>
      <SettingsRow
        icon={Sunrise}
        label={RESTART_LABEL}
        description={RESTART_DESCRIPTION}
        onPress={restart.ask}
        testID="settings-row-restart"
      />
      <ReturnChoiceDialog
        visible={restart.open}
        copy={RESTART_COPY}
        testID="restart-program-confirm"
        error={restart.error}
        pending={restart.pending}
        onConfirm={() => void restart.confirm()}
        onCancel={restart.cancel}
      />
    </>
  );
};

export default RestartProgramRow;
