import React from 'react';
import { Image, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { resolveCardImage } from '../../data/assetResolver';
import type { DeckMeta } from '../../data/decks';
import { BUNDLED_DECKS, getDeck } from '../../data/decks';
import type { CardMeditationCard, CardMeditationConfig } from '../../engine/types';
import {
  CARD_MEDITATION_CARDS_MAX,
  CARD_MEDITATION_CUSTOM_DECK_ID,
  CARD_MEDITATION_NAME_MAX,
  CARD_MEDITATION_SYMBOLISM_MAX,
  DEFAULT_CARD_MEDITATION_MINUTES,
} from '../../engine/types';
import { pickCardPhoto } from '../../utils/pickCardPhoto';

import { BellSoundPicker } from './BellSoundPicker';
import { useStableRowKeys } from './rowKeys';
import {
  AddRowButton,
  Chip,
  CollapsibleSection,
  HideTimerToggle,
  LabeledRow,
  NumericField,
  TextField,
  ToggleRow,
} from './shared';

import { BORDER_RADIUS, SPACING, colors, editorialType, ink, surface } from '@/design/tokens';
import { reportDiagnostic } from '@/observability/diagnostics';

interface Props {
  value: CardMeditationConfig;
  onChange: (next: CardMeditationConfig) => void;
}

const PHOTO_NOTE =
  'Photos stay on this phone. If you delete one, the card just shows its name instead.';

const EMPTY_CARD: CardMeditationCard = {
  name: '',
  image_asset_key: null,
  image_uri: null,
  symbolism: null,
};

const CardMeditationForm = ({ value, onChange }: Props): React.JSX.Element => {
  const isCustom = value.deck_id === CARD_MEDITATION_CUSTOM_DECK_ID;
  return (
    <View testID="card-meditation-form">
      <DeckPicker value={value} onChange={onChange} />
      {isCustom ? (
        <CustomCardEditor value={value} onChange={onChange} />
      ) : (
        <DeckSummary deckId={value.deck_id} />
      )}
      <CollapsibleSection testIDBase="card-meditation-advanced">
        <AdvancedFields value={value} onChange={onChange} />
      </CollapsibleSection>
    </View>
  );
};

const DeckPicker = ({ value, onChange }: Props): React.JSX.Element => {
  const selectDeck = (deckId: string) => {
    if (deckId === value.deck_id) return;
    onChange(
      deckId === CARD_MEDITATION_CUSTOM_DECK_ID
        ? { ...value, deck_id: deckId, cards: value.cards ?? [] }
        : { ...value, deck_id: deckId, cards: null },
    );
  };
  return (
    <View testID="card-meditation-deck-picker">
      <Text style={styles.sectionTitle}>Deck</Text>
      <View style={styles.deckRow}>
        {BUNDLED_DECKS.map((deck) => (
          <Chip
            key={deck.id}
            label={deck.name}
            active={value.deck_id === deck.id}
            onPress={() => selectDeck(deck.id)}
            testID={`card-meditation-deck-${deck.id}`}
          />
        ))}
        <Chip
          label="Custom"
          active={value.deck_id === CARD_MEDITATION_CUSTOM_DECK_ID}
          onPress={() => selectDeck(CARD_MEDITATION_CUSTOM_DECK_ID)}
          testID={`card-meditation-deck-${CARD_MEDITATION_CUSTOM_DECK_ID}`}
        />
      </View>
    </View>
  );
};

const DeckSummary = ({ deckId }: { deckId: string }): React.JSX.Element => {
  const deck = getDeck(deckId);
  if (!deck) {
    return (
      <View testID="card-meditation-deck-summary">
        <Text style={styles.unknownDeck}>This deck is no longer available.</Text>
      </View>
    );
  }
  return <KnownDeckSummary deck={deck} />;
};

const KnownDeckSummary = ({ deck }: { deck: DeckMeta }): React.JSX.Element => {
  const cover = deck.cards.length > 0 ? resolveCardImage(deck.cards[0]?.asset_key ?? null) : null;
  return (
    <View style={styles.summary} testID="card-meditation-deck-summary">
      {cover !== null && (
        <Image
          source={cover}
          style={styles.cover}
          resizeMode="cover"
          testID="card-meditation-deck-cover"
        />
      )}
      <View style={styles.summaryText}>
        <Text style={styles.summaryName}>{deck.name}</Text>
        <Text style={styles.summaryCount} testID="card-meditation-deck-count">
          {`${deck.cards.length} cards`}
        </Text>
        <Text style={styles.summaryDescription}>{deck.description}</Text>
      </View>
    </View>
  );
};

const CustomCardEditor = ({ value, onChange }: Props): React.JSX.Element => {
  const cards = value.cards ?? [];
  // Cards have no persistable id (the backend config schema is `extra="forbid"`),
  // so row identity is tracked transiently and kept in lockstep with add/remove.
  const rows = useStableRowKeys('card', cards.length);
  const setCards = (next: readonly CardMeditationCard[]) => onChange({ ...value, cards: next });
  const updateCard = (index: number, patch: Partial<CardMeditationCard>) =>
    setCards(cards.map((card, i) => (i === index ? { ...card, ...patch } : card)));
  const removeCard = (index: number) => {
    rows.remove(index);
    setCards(cards.filter((_, i) => i !== index));
  };
  const addCard = () => {
    rows.append();
    setCards([...cards, EMPTY_CARD]);
  };
  return (
    <View testID="card-meditation-card-editor">
      <Text style={styles.sectionTitle}>Your cards</Text>
      <Text style={styles.photoNote} testID="card-meditation-photo-note">
        {PHOTO_NOTE}
      </Text>
      {cards.length === 0 && (
        <Text style={styles.emptyState} testID="card-meditation-empty">
          Add at least one card to use this deck.
        </Text>
      )}
      {cards.map((card, index) => (
        <CardRow
          key={rows.keyAt(index)}
          index={index}
          card={card}
          onUpdate={updateCard}
          onRemove={removeCard}
        />
      ))}
      {cards.length < CARD_MEDITATION_CARDS_MAX && (
        <AddRowButton
          noun="card"
          onPress={addCard}
          variant="filled"
          testID="card-meditation-add-card"
        />
      )}
    </View>
  );
};

interface CardRowProps {
  index: number;
  card: CardMeditationCard;
  onUpdate: (index: number, patch: Partial<CardMeditationCard>) => void;
  onRemove: (index: number) => void;
}

const CardRow = ({ index, card, onUpdate, onRemove }: CardRowProps): React.JSX.Element => (
  <View style={styles.cardRow} testID={`card-meditation-card-row-${index}`}>
    <View style={styles.cardRowHeader}>
      <Text style={styles.cardRowLabel}>{`Card ${index + 1}`}</Text>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`Remove card ${index + 1}`}
        onPress={() => onRemove(index)}
        testID={`card-meditation-remove-card-${index}`}
      >
        <Text style={styles.removeText}>Remove</Text>
      </TouchableOpacity>
    </View>
    <LabeledRow label="Name">
      <TextField
        value={card.name}
        onChange={(name) => onUpdate(index, { name })}
        placeholder="Card name"
        maxLength={CARD_MEDITATION_NAME_MAX}
        testID={`card-meditation-card-name-${index}`}
      />
    </LabeledRow>
    <CardPhotoField index={index} card={card} onUpdate={onUpdate} />
    <LabeledRow label="Symbolism">
      <TextField
        value={card.symbolism ?? ''}
        onChange={(text) => onUpdate(index, { symbolism: text.length > 0 ? text : null })}
        placeholder="Optional"
        maxLength={CARD_MEDITATION_SYMBOLISM_MAX}
        testID={`card-meditation-card-symbolism-${index}`}
      />
    </LabeledRow>
  </View>
);

interface CardPhotoFieldProps {
  index: number;
  card: CardMeditationCard;
  onUpdate: (index: number, patch: Partial<CardMeditationCard>) => void;
}

const CardPhotoField = ({ index, card, onUpdate }: CardPhotoFieldProps): React.JSX.Element => {
  const [pickError, setPickError] = React.useState<string | null>(null);
  const choosePhoto = async () => {
    setPickError(null);
    try {
      const photo = await pickCardPhoto();
      if (photo) onUpdate(index, { image_uri: photo.uri, image_asset_key: null });
    } catch {
      // Surface a recoverable notice instead of swallowing picker failures.
      if (__DEV__) reportDiagnostic('photo_picker_failed');
      setPickError('Could not open your photos. Please try again.');
    }
  };
  return (
    <View style={styles.photoRow}>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`Choose photo for card ${index + 1}`}
        onPress={() => {
          void choosePhoto();
        }}
        style={styles.photoButton}
        testID={`card-meditation-choose-photo-${index}`}
      >
        <Text style={styles.photoButtonText}>
          {card.image_uri !== null ? 'Change photo' : 'Choose photo'}
        </Text>
      </TouchableOpacity>
      {card.image_uri !== null && (
        <Image
          source={{ uri: card.image_uri }}
          style={styles.photoThumb}
          testID={`card-meditation-photo-thumb-${index}`}
        />
      )}
      {pickError !== null && (
        <Text style={styles.photoError} testID={`card-meditation-photo-error-${index}`}>
          {pickError}
        </Text>
      )}
    </View>
  );
};

const AdvancedFields = ({ value, onChange }: Props): React.JSX.Element => (
  <View testID="card-meditation-advanced-fields">
    <LabeledRow label="Minutes with the card">
      <NumericField
        value={value.per_card_minutes ?? DEFAULT_CARD_MEDITATION_MINUTES}
        onChange={(minutes) =>
          onChange({ ...value, per_card_minutes: minutes ?? DEFAULT_CARD_MEDITATION_MINUTES })
        }
        allowNull
        testID="card-meditation-per-card"
      />
    </LabeledRow>
    <BellSoundPicker
      label="Closing bell"
      value={value.end_bell_sound}
      place="end"
      onChange={(end_bell_sound) => onChange({ ...value, end_bell_sound })}
      testID="card-meditation-end-bell-sound"
    />
    <ToggleRow
      label="Shuffle the deck"
      value={value.shuffle ?? true}
      onChange={(shuffle) => onChange({ ...value, shuffle })}
      testID="card-meditation-shuffle"
    />
    <ToggleRow
      label="Reveal card after the sit"
      value={value.reveal_after_meditation ?? false}
      onChange={(reveal_after_meditation) => onChange({ ...value, reveal_after_meditation })}
      testID="card-meditation-reveal"
    />
    <HideTimerToggle value={value} onChange={onChange} testID="card-meditation-hide-timer" />
  </View>
);

const COVER_SIZE = 64;
const THUMB_SIZE = 44;

const styles = StyleSheet.create({
  sectionTitle: {
    ...editorialType.caption,
    fontWeight: '600',
    color: ink.muted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: SPACING.md,
    marginBottom: SPACING.sm,
  },
  deckRow: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  summary: {
    flexDirection: 'row',
    gap: SPACING.md,
    padding: SPACING.md,
    backgroundColor: surface.raised,
    borderRadius: BORDER_RADIUS.md,
    marginTop: SPACING.sm,
  },
  summaryText: { flex: 1 },
  summaryName: { ...editorialType.note, color: ink.primary },
  summaryCount: { ...editorialType.caption, color: ink.soft, marginTop: 2 },
  summaryDescription: {
    ...editorialType.caption,
    color: ink.soft,
    marginTop: SPACING.xs,
    lineHeight: 18,
  },
  cover: { width: COVER_SIZE, height: COVER_SIZE, borderRadius: BORDER_RADIUS.sm },
  unknownDeck: { fontSize: 14, color: colors.danger, marginTop: SPACING.sm },
  photoNote: {
    ...editorialType.caption,
    color: ink.soft,
    fontStyle: 'italic',
    marginBottom: SPACING.sm,
  },
  emptyState: {
    ...editorialType.body,
    color: ink.soft,
    paddingVertical: SPACING.md,
  },
  cardRow: {
    padding: SPACING.md,
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    marginBottom: SPACING.sm,
  },
  cardRowHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  cardRowLabel: { ...editorialType.note, color: ink.primary },
  removeText: { fontSize: 13, color: colors.danger, fontWeight: '500' },
  photoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    paddingVertical: SPACING.sm,
  },
  photoButton: {
    paddingVertical: SPACING.xs,
    paddingHorizontal: SPACING.md,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: surface.sunken,
  },
  photoButtonText: { ...editorialType.action, color: ink.primary },
  photoError: { ...editorialType.caption, color: colors.danger },
  photoThumb: { width: THUMB_SIZE, height: THUMB_SIZE, borderRadius: BORDER_RADIUS.sm },
});

export default CardMeditationForm;
