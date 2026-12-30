import React from 'react';
import { ScrollView, Text, TouchableOpacity, View } from 'react-native';

import type { Stage } from '../../api';
import { decorativeHidden } from '../../components/a11yHidden';
import { readableGlyphOn } from '../../design/tokens';

import styles from './Course.styles';
import {
  getStageColor,
  isCompleted,
  isUnlocked,
  START_HERE,
  stagePillFill,
  stageStatusIcon,
  totalStageCount,
} from './stageDisplay';

/** Side of a pill's status icon (its tick or padlock), in dp: one footprint for both. */
const STAGE_PILL_ICON_SIZE = 14;
/** Stroke of a pill's status icon: firm enough to read on a coloured fill at this size. */
const STAGE_PILL_ICON_STROKE = 2.5;

interface StageSelectorProps {
  stages: Stage[];
  selectedStage: number;
  onSelectStage: (_stageNumber: number) => void;
}

interface StagePillProps {
  stageNumber: number;
  unlocked: boolean;
  completed: boolean;
  isActive: boolean;
  color: string;
  onSelectStage: (_stageNumber: number) => void;
}

/** A single stage pill — extracted so the selector's render stays shallow. */
const StagePill = ({
  stageNumber,
  unlocked,
  completed,
  isActive,
  color,
  onSelectStage,
}: StagePillProps): React.JSX.Element => {
  // Locked/completed dimming is baked into the fill, so the glyph rides on the
  // dimmed color; pick a foreground that clears WCAG AA against that effective
  // fill rather than the raw stage color or a fixed canvas tint.
  const effectiveFill = stagePillFill(color, { unlocked, completed, isActive });
  const glyphColor = readableGlyphOn(effectiveFill);
  // Precedence (completed beats locked) lives once in stageStatus; each pill
  // only maps the resolved status onto its per-state marker.
  const StatusIcon = stageStatusIcon(unlocked, completed);
  return (
    <TouchableOpacity
      testID={`stage-pill-${stageNumber}`}
      accessible
      accessibilityRole="button"
      accessibilityLabel={`Stage ${stageNumber}${!unlocked ? ', locked' : ''}${completed ? ', completed' : ''}`}
      accessibilityState={{ selected: isActive, disabled: !unlocked }}
      disabled={!unlocked}
      onPress={() => onSelectStage(stageNumber)}
      style={[
        styles.stagePill,
        { backgroundColor: effectiveFill },
        isActive && styles.stagePillActive,
      ]}
    >
      {StatusIcon === null ? (
        <Text style={[styles.stagePillText, { color: glyphColor }]}>{stageNumber}</Text>
      ) : (
        <StatusIcon
          {...decorativeHidden()}
          color={glyphColor}
          size={STAGE_PILL_ICON_SIZE}
          strokeWidth={STAGE_PILL_ICON_STROKE}
        />
      )}
    </TouchableOpacity>
  );
};

function StartHerePill({
  selectedStage,
  onSelectStage,
  color,
}: Omit<StageSelectorProps, 'stages'> & { color: string }) {
  return (
    <TouchableOpacity
      testID="start-here-pill"
      accessibilityRole="button"
      accessibilityLabel="Start Here"
      accessibilityState={{ selected: selectedStage === START_HERE, disabled: false }}
      onPress={() => onSelectStage(START_HERE)}
      style={[
        styles.stagePill,
        styles.startHerePill,
        { backgroundColor: color },
        selectedStage === START_HERE && styles.stagePillActive,
      ]}
    >
      <Text style={[styles.stagePillText, { color: readableGlyphOn(color) }]}>Start Here</Text>
    </TouchableOpacity>
  );
}

const StageSelector = ({
  stages: stagesList,
  selectedStage,
  onSelectStage,
}: StageSelectorProps): React.JSX.Element => {
  // Index the stages once so each pill's lookup is O(1); the previous
  // per-pill `stages.find()` made the render O(N²) in stage count.
  const stageById = React.useMemo(
    () => new Map(stagesList.map((s) => [s.stage_number, s])),
    [stagesList],
  );
  return (
    <View style={styles.stageSelectorContainer} testID="stage-selector">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.stageSelectorContent}
      >
        <StartHerePill
          selectedStage={selectedStage}
          onSelectStage={onSelectStage}
          color={getStageColor(START_HERE, stageById)}
        />
        {Array.from({ length: totalStageCount(stagesList) }, (_, i) => {
          const stageNumber = i + 1;
          return (
            <StagePill
              key={stageNumber}
              stageNumber={stageNumber}
              unlocked={isUnlocked(stageNumber, stageById)}
              completed={isCompleted(stageNumber, stageById)}
              isActive={stageNumber === selectedStage}
              color={getStageColor(stageNumber, stageById)}
              onSelectStage={onSelectStage}
            />
          );
        })}
      </ScrollView>
    </View>
  );
};

export default StageSelector;
