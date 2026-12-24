/* eslint-env jest */
/* global describe, it, expect */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { StyleSheet } from 'react-native';

import { INTERACTIVE_TEXT_MIN } from '../tokens';

import journalEntryStyles from '@/features/Journal/JournalEntry.styles';
import { journalHeroStyles } from '@/features/Journal/JournalHero.styles';
import statTileStyles from '@/features/Journal/StatTile.styles';
import { welcomeStyles } from '@/features/Welcome/Welcome.styles';

/**
 * Guard for the minimum interactive text size.
 *
 * editorialType.caption is 13px, which sits below the tappable-text floor:
 * text a reader is meant to tap or press needs to read as legible chrome, not
 * a fine-print footnote. Interactive labels (links, buttons, chips, dismiss
 * and accept affordances, and similar tappable text) must use
 * editorialType.action (16px, the same size as the ui button face) instead.
 * Genuine non-interactive captions -- timestamps, eyebrows, section labels,
 * hints, and explainer copy that is not itself tappable -- may keep the 13px
 * caption face.
 *
 * Part A walks every source file for editorialType.caption usages and diffs
 * the found set against a hardcoded, manually audited allowlist. An entry in
 * the allowlist below asserts that a human looked at that usage and confirmed
 * it is not interactive. Any new caption usage -- whether interactive or
 * not -- will change the found set and fail this test, forcing a conscious
 * re-audit rather than a silent regression.
 */

// __dirname -> frontend/src/design/__tests__; climb to frontend/src.
const SRC_ROOT = path.join(__dirname, '..', '..');

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx']);

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      files.push(...collectSourceFiles(fullPath));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      if (entry.name.includes('.test.')) continue;
      files.push(fullPath);
    }
  }
  return files;
}

const CAPTION_USAGE = /\.\.\.editorialType\.caption\b/;
const SAME_LINE_KEY = /([A-Za-z_$][\w$]*)\s*:\s*\{/;
const PRECEDING_KEY = /^\s*([A-Za-z_$][\w$]*)\s*:\s*\{/;

/** The enclosing style-object key for a caption-usage line, or null if none is found. */
function resolveKey(lines: string[], lineIndex: number): string | null {
  const sameLineMatch = SAME_LINE_KEY.exec(lines[lineIndex] ?? '');
  if (sameLineMatch) return sameLineMatch[1] ?? null;
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const precedingMatch = PRECEDING_KEY.exec(lines[i] ?? '');
    if (precedingMatch) return precedingMatch[1] ?? null;
  }
  return null;
}

function collectCaptionUsageIds(): string[] {
  const ids: string[] = [];
  for (const file of collectSourceFiles(SRC_ROOT)) {
    if (file === __filename) continue;
    const relPath = path.relative(SRC_ROOT, file).split(path.sep).join('/');
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (!CAPTION_USAGE.test(line)) return;
      const key = resolveKey(lines, index);
      ids.push(`${relPath}::${key ?? '(unknown)'}`);
    });
  }
  return ids;
}

// Manually audited: every caption usage below was confirmed NON-interactive
// (a timestamp, eyebrow, section label, hint, or explainer -- never tappable
// text). Sorted to match the sorted found-set comparison.
const AUDITED_NON_INTERACTIVE_CAPTIONS = [
  'components/care/CareResourceCard.tsx::resourceWhat',
  'components/drawer/DrawerSearch.tsx::resultCount',
  // Audited: the headings a table's cells carry on a phone. A table is read,
  // never pressed.
  'features/Course/ChapterTable.tsx::eyebrow',
  'features/Course/ChapterTable.tsx::label',
  // Audited (#2964): a chapter card's subtitle and the intro card's label sit
  // inside a pressable card whose whole surface is the tap target (its title is
  // at INTERACTIVE_TEXT_MIN); neither is itself pressable.
  'features/Course/Course.styles.ts::contentCardSubtitle',
  'features/Course/Course.styles.ts::introCardLabel',
  // Read-only landing metadata: the stage progress count and stage detail rows.
  'features/Course/Course.styles.ts::progressBarLabel',
  'features/Course/Course.styles.ts::readerEyebrow',
  'features/Course/Course.styles.ts::sectionBandLabel',
  'features/Course/Course.styles.ts::stageCoverEyebrow',
  'features/Course/Course.styles.ts::stageCoverProgressLabel',
  'features/Course/Course.styles.ts::stageDetailLabel',
  'features/Course/Course.styles.ts::stageDetailValue',
  'features/Journal/CompletionSuggestionNote.tsx::streak',
  // Audited: the contraction reflection's notice line reports a call that did
  // not carry (a start or a decline). It is read, never pressed -- the card's
  // tap targets are the accept (editorialType.action) and the ReflectionDismiss
  // control (editorialType.note) beside it.
  'features/Journal/ContractionReflectionNote.tsx::notice',
  // Audited: the corpus invitation's eyebrow is a section label above the body;
  // its tap targets are the open CTA (editorialType.action) and two
  // ReflectionDismiss controls (editorialType.note).
  'features/Journal/CorpusInvitationNote.tsx::label',
  // Audited: the sort-the-rest offer (#3500) is the invitation's twin -- the
  // same read-only eyebrow over the same open CTA and two ReflectionDismiss
  // controls.
  'features/Journal/CorpusSweepOfferNote.tsx::label',
  // Audited: the expanded Creek panel's section eyebrow and lifecycle/count
  // captions are read-only metadata. Its only tap target is the collapsed
  // header, whose two labels both use editorialType.action.
  'features/Journal/FromYourCreekPanel.tsx::caption',
  'features/Journal/FromYourCreekPanel.tsx::sectionHeading',
  'features/Journal/JournalEntry.styles.ts::aspectChordSectionLabel',
  // Audited: the carried-words notice (#2935) is read, never tapped — its Retry
  // is the footer's own button.
  'features/Journal/JournalEntry.styles.ts::carryWaitingText',
  'features/Journal/JournalEntry.styles.ts::loadErrorText',
  'features/Journal/JournalEntry.styles.ts::marginError',
  // Audited: the no-notes explanation is read, never tapped — the retry
  // affordance is the "Get Resonance" button already on the page.
  'features/Journal/JournalEntry.styles.ts::marginNotice',
  'features/Journal/JournalEntry.styles.ts::privacyResonanceReason',
  'features/Journal/JournalEntry.styles.ts::privacyTierExplainer',
  'features/Journal/JournalEntry.styles.ts::savedHint',
  'features/Journal/JournalHero.styles.ts::eyebrow',
  'features/Journal/JournalPhotograph.styles.ts::pageBadgeText',
  'features/Journal/JournalShelf.styles.ts::cardCaption',
  'features/Journal/JournalShelf.styles.ts::cardDate',
  // Both sit inside the stage-prompt card, whose whole surface is the tap
  // target: the note says the prompt has been answered and the label names the
  // set, neither is itself pressable.
  'features/Journal/JournalShelf.styles.ts::promptAnswered',
  'features/Journal/JournalShelf.styles.ts::promptLabel',
  'features/Journal/JournalShelf.styles.ts::promptSectionLabel',
  // Audited: read, never tapped — it explains why the cards below it are not
  // pressable this week, so making it a tap target would contradict it.
  'features/Journal/JournalShelf.styles.ts::promptSectionNote',
  'features/Journal/JournalShelf.styles.ts::sectionHeading',
  'features/Journal/MarginNote.tsx::kind',
  // Audited (#3062): the note's recorded-source line is metadata inside the
  // card; the tap target is the whole card, as with the stale caption.
  'features/Journal/MarginNote.tsx::sourceCaption',
  'features/Journal/MarginNote.tsx::staleCaption',
  // Audited: where a margin note's past words are from is read, never tapped;
  // its own button's label uses editorialType.action.
  'features/Journal/PastNoteQuote.tsx::from',
  // The stale-quote row's caption is metadata beside the snapshot text; the
  // tap target is the whole row (touchTarget.minimum), as with MarginNote.
  'features/Journal/StaleQuoteNotes.tsx::staleCaption',
  'features/Journal/MorningPagesTip.tsx::label',
  // Audited (#3206): the current pass's operation headings and recorded
  // identity/payment lines are read-only metadata, with no press handlers.
  // The separate Get Resonance button retains its action-sized label.
  'features/Journal/PassReceiptNotice.tsx::caption',
  'features/Journal/PassReceiptNotice.tsx::title',
  // A promoted quote's source line (and, once used, its review), beneath the
  // quote inside the row's own tap target: metadata, as cardDate is below. The
  // row's accessible name carries the quote and its source; this is not itself
  // an affordance.
  // The composer's status line when folded quotes await their mark (#2885):
  // read-only status at the save hint's weight; its "Try again" is a separate
  // action-face control with its own touch target.
  'features/Journal/QuoteInclusionHint.tsx::text',
  'features/Journal/QuoteRow.tsx::caption',
  // The note beneath "Select all" saying it covers only the loaded quotes
  // (#2885): a disclosure tied to that control by aria-describedby, not itself
  // an affordance.
  'features/Journal/QuoteSelectionControls.tsx::note',
  'features/Journal/ReflectionInvitationBand.tsx::label',
  // The sheet's one eyebrow face: the "Quotes to fold in" group heading and a
  // reflection row's level label, both read and never tapped.
  'features/Journal/ReflectionSourcesPanel.tsx::eyebrow',
  // The review period beneath the Sources heading: a label naming the dates the
  // feed was drawn from. Nothing tappable -- the panel's own affordances are the
  // icon-only X close control (accessible name "Done"), the pending quotes, and
  // the rows.
  'features/Journal/ReflectionSourcesPanel.tsx::headingPeriod',
  'features/Journal/ReflectionSourcesPanel.tsx::promoteHint',
  // A source row's date, printed beside its title. It sits inside the row's own
  // tappable header (as rowExcerpt already does) but is not itself an
  // affordance: the whole header is the target, and its accessible name is the
  // row's attribution, not this date.
  'features/Journal/ReflectionSourcesPanel.tsx::rowDate',
  'features/Journal/ReflectionSourcesPanel.tsx::rowExcerpt',
  // The "From your reading" sub-label over the Course and letter quotes
  // (#3659): it names a group of rows and is never itself pressed.
  'features/Journal/ReflectionSourcesPanel.tsx::subgroupLabel',
  'features/Journal/ResonanceEssayModal.tsx::kind',
  // Audited (#3062): the letter's recorded-source line under the letter text.
  // Static metadata, never pressed.
  'features/Journal/ResonanceEssayModal.tsx::source',
  // Audited (#3778): the quiet "In your own voice" line under an own-voice
  // letter. An attribution, never pressed.
  'features/Journal/ResonanceEssayModal.tsx::voice',
  // Audited: the one line under "Which habit?" (#2861) saying what choosing a
  // habit does. Static text above the rows, never pressed — every row in the
  // picker is an OfferAction, which takes editorialType.action.
  'features/Journal/WritingHabitPicker.tsx::help',
  // Audited: the one line explaining what the prioritise step does. Static
  // text beside the rows, never pressed — every affordance in that step is an
  // OfferAction, which takes editorialType.action.
  'features/Journal/WritingSessionOffer.tsx::help',
  // Audited: the "min" unit said once at the end of the timer's preset row.
  // Plain Text hidden from the a11y tree, never pressed — the radios beside it
  // carry the action face and "Write for N minutes" as their names.
  'features/Journal/WritingTimer.tsx::presetUnit',
  'features/Journal/SearchBar.tsx::searchResultCount',
  'features/Journal/StatTile.styles.ts::title',
  // Metadata inside a card whose whole surface is the tap target (the anchor
  // line above them carries the interactive face), exactly as the reflection
  // sources rows above.
  'features/Journal/VoiceDraftsShelf.styles.ts::cardDate',
  'features/Journal/VoiceDraftsShelf.styles.ts::cardExcerpt',
  // A date in the letter's modal header; the close control beside it is the
  // tappable thing and carries the action face.
  'features/Journal/VoiceDraftsShelf.styles.ts::letterDate',
  // Audited (#3878): the eyebrow over the import notices, read and never
  // itself tapped. Like the voice band below, its tap targets are the CTA, at
  // editorialType.action, and the ReflectionDismiss control.
  'features/Journal/ImportNoticeStack.tsx::label',
  // Audited: the eyebrow naming what the band is about, read and never
  // itself tapped. The band's two tap targets are the CTA, which sits at
  // editorialType.action, and the ReflectionDismiss control — matching the
  // two sibling bands above.
  'features/Journal/VoiceReadinessBand.tsx::label',
  // Audited: all three are read, never tapped — the sheet's standing
  // explanation of the loggable window, the reason the current choice is
  // refused, and the line naming which practice is being logged. Its two tap
  // targets (Log this practice, Cancel) and its end-time steppers sit at
  // editorialType.action.
  'features/Practice/components/LogPracticeSessionSheet.tsx::hint',
  'features/Practice/components/LogPracticeSessionSheet.tsx::note',
  'features/Practice/components/LogPracticeSessionSheet.tsx::subtitle',
  'features/Practice/components/ModePicker.tsx::categoryBlurb',
  'features/Practice/components/ModePicker.tsx::rowDescription',
  // Audited (#3153): saved-link failure copy, invitation explanation, picker
  // help/error and linked-habit/log-result facts are plain Text under only
  // View/ScrollView containers. Their separate OfferAction controls use the
  // action face; none of these five captions has a press handler or target.
  'features/Practice/components/PracticeHabitConnection.tsx::copy',
  'features/Practice/components/PracticeHabitOffer.tsx::copy',
  'features/Practice/components/PracticeHabitPicker.tsx::error',
  'features/Practice/components/PracticeHabitPicker.tsx::help',
  'features/Practice/components/PracticeHabitSessionProvider.tsx::copy',
  // Audited: the line under the quick-launch button explaining that a page
  // written before the stage opens is not counted on the practice yet. Plain
  // Text, no press handler — the button above it is the tappable thing.
  'features/Practice/components/QuickLaunchWriting.tsx::waiting',
  'features/Practice/configurator/RitualConfiguratorSheet.tsx::aspectText',
  'features/Practice/configurator/RitualConfiguratorSheet.tsx::headerSubtitle',
  'features/Practice/configurator/forms/CardMeditationForm.tsx::photoError',
  'features/Practice/configurator/forms/CardMeditationForm.tsx::photoNote',
  'features/Practice/configurator/forms/CardMeditationForm.tsx::sectionTitle',
  'features/Practice/configurator/forms/CardMeditationForm.tsx::summaryCount',
  // Audited (#4017): the gain line under each screen toggle and the
  // last-screen explanation are plain Text, read, never tapped; the tap
  // target is the switch itself.
  'features/Depth/ScreenToggleGroups.tsx::gain',
  'features/Depth/ScreenToggleGroups.tsx::locked',
  'features/Practice/configurator/forms/CardMeditationForm.tsx::summaryDescription',
  'features/Practice/configurator/forms/IntervalBellForm.tsx::subLabel',
  'features/Practice/screens/CreatePracticeWizard.tsx::entryCardSubtitle',
  'features/Practice/screens/CreatePracticeWizard.tsx::fieldHelp',
  'features/Practice/screens/CreatePracticeWizard.tsx::indicatorStep',
  'features/Practice/screens/CreatePracticeWizard.tsx::noticeText',
  'features/Practice/screens/PracticeDetailScreen.tsx::eyebrow',
  // Audited (#3973): the captions over "Send metta to" and the phrases in the
  // Return's player are plain Text, read, never tapped; its two tap targets
  // (try noting again, Done) sit at editorialType.action.
  'features/Return/ReturnPracticePlayer.tsx::label',
  'features/Settings/SupportCareScreen.tsx::limits',
  'features/Welcome/Welcome.styles.ts::eyebrow',
  'features/Welcome/Welcome.styles.ts::note',
].sort();

describe('interactive text floor', () => {
  describe('caption usage allowlist', () => {
    it('matches the audited non-interactive set exactly (a superset means an unaudited or unmigrated interactive usage)', () => {
      const found = collectCaptionUsageIds().sort();
      expect(found).toEqual(AUDITED_NON_INTERACTIVE_CAPTIONS);
    });
  });

  describe('migrated interactive style pins', () => {
    it('sizes the JournalEntry interactive labels to the floor', () => {
      const controlLink = StyleSheet.flatten(journalEntryStyles.controlLink);
      const privacyTierLabel = StyleSheet.flatten(journalEntryStyles.privacyTierLabel);
      const aspectChordTriggerLabel = StyleSheet.flatten(
        journalEntryStyles.aspectChordTriggerLabel,
      );
      const aspectChordChipLabel = StyleSheet.flatten(journalEntryStyles.aspectChordChipLabel);
      const aspectChordActionLabel = StyleSheet.flatten(journalEntryStyles.aspectChordActionLabel);
      expect(controlLink.fontSize).toBe(INTERACTIVE_TEXT_MIN);
      expect(privacyTierLabel.fontSize).toBe(INTERACTIVE_TEXT_MIN);
      expect(aspectChordTriggerLabel.fontSize).toBe(INTERACTIVE_TEXT_MIN);
      expect(aspectChordChipLabel.fontSize).toBe(INTERACTIVE_TEXT_MIN);
      expect(aspectChordActionLabel.fontSize).toBe(INTERACTIVE_TEXT_MIN);
    });

    it('sizes the StatTile cue to the floor', () => {
      const cue = StyleSheet.flatten(statTileStyles.cue);
      expect(cue.fontSize).toBe(INTERACTIVE_TEXT_MIN);
    });

    it('sizes the JournalHero positionCue to the floor', () => {
      const positionCue = StyleSheet.flatten(journalHeroStyles.positionCue);
      expect(positionCue.fontSize).toBe(INTERACTIVE_TEXT_MIN);
    });

    it('sizes the Welcome skipLabel to the floor', () => {
      const skipLabel = StyleSheet.flatten(welcomeStyles.skipLabel);
      expect(skipLabel.fontSize).toBe(INTERACTIVE_TEXT_MIN);
    });
  });
});
