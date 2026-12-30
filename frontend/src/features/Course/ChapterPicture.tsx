/**
 * One of the course's own pictures, inside a chapter.
 *
 * The pictures are drawings with small print: at a phone's width their labels
 * are about seven pixels high. So a picture is drawn whole in the page, to read
 * its shape, and opens larger to read its words.
 */
import React, { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';

import type { ContentImage } from '../../api';

import RetryButton from './RetryButton';

import { decorativeHidden } from '@/components/a11yHidden';
import { Button } from '@/components/Button';
import { editorialType, ink, radius, SPACING, surface } from '@/design/tokens';
import { useMountedRef } from '@/hooks/useMountedRef';
import { useReducedMotion } from '@/hooks/useReducedMotion';

/** Narrowest an enlarged picture is drawn, so its small print reads at body size. */
export const ENLARGED_MIN_WIDTH = 900;

/** Tallest a picture stands in the page, so a laptop shows the whole of one at once. */
export const PAGE_HEIGHT_FRACTION = 0.8;

const FALLBACK_ALT = 'Chapter picture';
const ENLARGE_LABEL = 'Enlarge picture';
const CLOSE_LABEL = 'Close picture';
const FAILED_MESSAGE = 'This picture couldn’t load right now.';

interface ChapterPictures {
  images: readonly ContentImage[];
  /** Resolve a picture's id to an address an ``Image`` can draw. */
  load: (_imageId: string) => Promise<string>;
}

const ChapterPicturesContext = React.createContext<ChapterPictures | null>(null);

/** Gives the Markdown below it the pictures its page carries. */
export const ChapterPicturesProvider = ({
  images,
  load,
  children,
}: ChapterPictures & { children: React.ReactNode }): React.JSX.Element => {
  const value = useMemo(() => ({ images, load }), [images, load]);
  return (
    <ChapterPicturesContext.Provider value={value}>{children}</ChapterPicturesContext.Provider>
  );
};

interface LoadedPicture {
  uri: string | null;
  failed: boolean;
  retry: () => void;
}

function usePicture(load: ChapterPictures['load'], imageId: string): LoadedPicture {
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const isMountedRef = useMountedRef();

  useEffect(() => {
    setFailed(false);
    load(imageId)
      .then((address) => {
        if (isMountedRef.current) setUri(address);
      })
      .catch(() => {
        if (isMountedRef.current) setFailed(true);
      });
  }, [load, imageId, attempt, isMountedRef]);

  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return { uri, failed, retry };
}

interface EnlargedPictureProps {
  uri: string;
  alt: string;
  aspectRatio: number;
  onClose: () => void;
}

/** The picture across the whole window, scrolling both ways where it is larger. */
const EnlargedPicture = ({
  uri,
  alt,
  aspectRatio,
  onClose,
}: EnlargedPictureProps): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  return (
    <Modal visible animationType={reducedMotion ? 'none' : 'fade'} onRequestClose={onClose}>
      <View style={styles.viewer} accessibilityViewIsModal testID="chapter-picture-viewer">
        <View style={styles.viewerBar}>
          <Button
            label="Close"
            accessibilityLabel={CLOSE_LABEL}
            variant="tertiary"
            onPress={onClose}
            testID="chapter-picture-close"
          />
        </View>
        <ScrollView style={styles.viewerScroll}>
          <ScrollView horizontal>
            <Image
              source={{ uri }}
              accessibilityRole="image"
              accessibilityLabel={alt}
              style={[styles.picture, { width: Math.max(width, ENLARGED_MIN_WIDTH), aspectRatio }]}
              resizeMode="contain"
              testID="chapter-picture-enlarged"
            />
          </ScrollView>
        </ScrollView>
      </View>
    </Modal>
  );
};

/** A picture's shape in the page: as wide as the text, or less if that is too tall. */
interface PageSize {
  maxWidth: number;
  aspectRatio: number;
}

function usePageSize({ width, height }: ContentImage): PageSize {
  const window = useWindowDimensions();
  const aspectRatio = width / height;
  return {
    maxWidth: Math.min(width, window.height * PAGE_HEIGHT_FRACTION * aspectRatio),
    aspectRatio,
  };
}

interface PictureProps {
  uri: string;
  alt: string;
  size: PageSize;
}

const LoadedChapterPicture = ({ uri, alt, size }: PictureProps): React.JSX.Element => {
  const [enlarged, setEnlarged] = useState(false);
  const open = useCallback(() => setEnlarged(true), []);
  const close = useCallback(() => setEnlarged(false), []);
  return (
    <>
      {/* The button below is the control for the keyboard and a screen reader,
          so here the picture stays a picture, described by its alt text. */}
      <Pressable
        onPress={open}
        accessible={false}
        tabIndex={-1}
        style={styles.press}
        testID="chapter-picture-press"
      >
        <Image
          source={{ uri }}
          accessible
          accessibilityRole="image"
          accessibilityLabel={alt}
          style={[styles.picture, styles.inPage, size]}
          resizeMode="contain"
        />
      </Pressable>
      <Button
        label={ENLARGE_LABEL}
        variant="tertiary"
        onPress={open}
        testID="chapter-picture-enlarge"
      />
      {enlarged && (
        <EnlargedPicture uri={uri} alt={alt} aspectRatio={size.aspectRatio} onClose={close} />
      )}
    </>
  );
};

interface FrameProps {
  image: ContentImage;
  alt: string;
  load: ChapterPictures['load'];
}

const NOTHING_TO_ENLARGE = (): void => undefined;

/** The Enlarge control's own space, unseen and unreachable until there is a picture. */
const EnlargePlaceholder = (): React.JSX.Element => (
  <View {...decorativeHidden()} pointerEvents="none" style={styles.unseen}>
    <Button label={ENLARGE_LABEL} variant="tertiary" onPress={NOTHING_TO_ENLARGE} disabled />
  </View>
);

/** Holds the picture's space while it loads, so the words below stay put. */
const PictureFrame = ({ image, alt, load }: FrameProps): React.JSX.Element => {
  const { uri, failed, retry } = usePicture(load, image.id);
  const size = usePageSize(image);
  if (uri !== null) {
    return (
      <View style={styles.frame} testID="chapter-picture">
        <LoadedChapterPicture uri={uri} alt={alt} size={size} />
      </View>
    );
  }
  return (
    <View style={styles.frame} testID="chapter-picture">
      <View style={[styles.inPage, styles.waiting, size]} testID="chapter-picture-waiting">
        {failed ? (
          <>
            <Text style={styles.failedText}>{FAILED_MESSAGE}</Text>
            <RetryButton onRetry={retry} testID="chapter-picture-retry" />
          </>
        ) : (
          <ActivityIndicator accessibilityLabel={`Loading: ${alt}`} color={ink.soft} />
        )}
      </View>
      <EnlargePlaceholder />
    </View>
  );
};

/**
 * The picture a chapter's Markdown names, or nothing when the page carries no
 * such picture: a gap reads better than a broken-image mark.
 */
export const ChapterPicture = ({
  src,
  alt,
}: {
  src: string;
  alt: string;
}): React.JSX.Element | null => {
  const pictures = useContext(ChapterPicturesContext);
  const image = pictures?.images.find((candidate) => candidate.src === src);
  if (!pictures || !image) return null;
  return (
    <PictureFrame
      key={image.id}
      image={image}
      alt={alt.trim() || FALLBACK_ALT}
      load={pictures.load}
    />
  );
};

const styles = StyleSheet.create({
  frame: { width: '100%', alignItems: 'center', marginVertical: SPACING.sm },
  press: { width: '100%', alignItems: 'center' },
  inPage: { width: '100%', borderRadius: radius.md },
  // The drawings are black ink on a white or clear ground, so they always get one.
  picture: { backgroundColor: surface.raised },
  waiting: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: SPACING.md,
    backgroundColor: surface.sunken,
  },
  unseen: { opacity: 0 },
  failedText: { ...editorialType.note, color: ink.soft, textAlign: 'center' },
  viewer: { flex: 1, backgroundColor: surface.raised },
  viewerBar: { flexDirection: 'row', justifyContent: 'flex-end' },
  viewerScroll: { flex: 1 },
});
