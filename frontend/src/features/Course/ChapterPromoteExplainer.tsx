/** The first Promote's one-time note, worded for a chapter whose passage is already chosen. */
import React from 'react';

import PromoteExplainerDialog from '../Journal/PromoteExplainerDialog';
import type { PromoteExplainerGate } from '../Journal/usePromoteExplainer';

function ChapterPromoteExplainer({
  explainer,
}: {
  explainer: PromoteExplainerGate;
}): React.JSX.Element {
  return (
    <PromoteExplainerDialog
      visible={explainer.visible}
      sourceKind="course"
      passageChosen
      dontShowAgain={explainer.dontShowAgain}
      onToggleDontShowAgain={explainer.onToggleDontShowAgain}
      onContinue={explainer.onContinue}
      onCancel={explainer.onCancel}
    />
  );
}

export default ChapterPromoteExplainer;
