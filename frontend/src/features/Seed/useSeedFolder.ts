/**
 * Drives a folder import up to the moment it is sent: choose a folder, sort it
 * into a manifest, and hold it for review until the person starts or drops it
 * (#3555).
 *
 * **A folder is reviewed, never sent on selection.** Choosing a folder opens a
 * review showing the import's name, the selected paths, what was left out and
 * the total size. Nothing reaches the network until "Bring these in". Dropping
 * the review forgets the folder, and nothing was sent.
 *
 * **The handles stay here.** The browser's `File` handles live in this hook's
 * component state for the length of the review, and in the upload queue's
 * runtime once started (#3772). They never enter the run reducer, app storage
 * or a log; unmounting the screen drops an unstarted review, and signing out
 * drops what the queue holds.
 *
 * Sending reuses the queue's own sequential sender, at the tier chosen on the
 * screen or the one a file was marked with here, so a folder document is read, encoded and sent exactly as a picked
 * one is, one at a time.
 */
import { useCallback, useMemo, useState } from 'react';

import {
  buildFolderManifest,
  selectFolderEntries,
  type FolderLeftOutReason,
  type FolderManifest,
  type FolderManifestEntry,
  type FolderSelection,
  type FolderSkippedFile,
} from './folderManifest';
import type { PickedDocument } from './pickSeedDocuments';
import { browserFolderPickerHost, pickSeedFolder, type FolderPickerHost } from './pickSeedFolder';
import {
  folderStartBlocker,
  SEED_FOLDER_EMPTY_NOTICE,
  SEED_FOLDER_PATHLESS_NOTICE,
  SEED_FOLDER_TOO_MANY_NOTICE,
} from './seedFolderCopy';
import type { SeedSkipStatus } from './seedRun';
import { isSafeSourceNamespace, normalizeSourceText } from './seedSourcePath';

import type { JournalClassification } from '@/api';

/** A chosen folder awaiting the person's decision. */
export interface SeedFolderReview {
  manifest: FolderManifest<File>;
  /** The import name as typed; the folder's own name until edited. */
  namespace: string;
  includeAttachments: boolean;
  /** The privacy level of each file marked on its own, by its path in the folder. */
  levels: ReadonlyMap<string, JournalClassification>;
  /** What "Bring these in" would send right now. */
  selection: FolderSelection<File>;
  /** Why the import cannot start yet, or null when it can. */
  blocker: string | null;
}

/** What the seeding screen reads and drives for a folder import. */
export interface SeedFolderController {
  /** Whether this platform can choose a folder at all. */
  supported: boolean;
  /** The folder under review, or null. */
  review: SeedFolderReview | null;
  /** A one-line word about a folder that could not be reviewed; null otherwise. */
  notice: string | null;
  chooseFolder: () => Promise<void>;
  setNamespace: (_namespace: string) => void;
  setIncludeAttachments: (_include: boolean) => void;
  /** Mark one file, by its path in the folder, with a privacy level of its own. */
  setLevel: (_relativePath: string, _level: JournalClassification) => void;
  /** Send the selection and close the review; does nothing while it is blocked. */
  start: () => Promise<void>;
  /** Close the review and forget the folder; nothing is sent. */
  dismiss: () => void;
}

/** The parts of a review the person sets; the rest is derived from them. */
interface PendingFolder {
  manifest: FolderManifest<File>;
  namespace: string;
  includeAttachments: boolean;
  levels: ReadonlyMap<string, JournalClassification>;
}

/**
 * One folder entry as a picked document. The `uri` is empty because a folder
 * exists only on the web, where the read step uses `browserFile` instead.
 */
function toPickedDocument(
  entry: FolderManifestEntry<File>,
  namespace: string,
  level: JournalClassification | undefined,
): PickedDocument {
  return {
    name: entry.name,
    uri: '',
    browserFile: entry.file,
    size: entry.size,
    seedable: true,
    source: { namespace, relativePath: entry.relativePath },
    ...(level === undefined ? {} : { tier: level }),
  };
}

/** The run status each left-out file settles on, one per reason (#3771). */
const SKIP_STATUS: Readonly<Record<FolderLeftOutReason, SeedSkipStatus>> = {
  unsupported: 'unsupported_format',
  attachments_off: 'attachments_off',
  too_large: 'too_large',
  configuration: 'app_settings',
  hidden: 'hidden_file',
  unsafe_path: 'unsafe_name',
  collision: 'name_collision',
  subscriber_data: 'subscriber_data',
};

/**
 * One left-out file as a picked document that is already skipped: named by its
 * path, with no handle and no source, so nothing of it can be read or sent.
 */
function toSkippedDocument(file: FolderSkippedFile<FolderLeftOutReason>): PickedDocument {
  return {
    name: file.path,
    uri: '',
    size: null,
    seedable: false,
    skipped: SKIP_STATUS[file.reason],
  };
}

/** The folder with one file marked at `level`. */
function withLevel(
  pending: PendingFolder | null,
  relativePath: string,
  level: JournalClassification,
): PendingFolder | null {
  if (pending === null) return null;
  return { ...pending, levels: new Map(pending.levels).set(relativePath, level) };
}

/** What a started review sends: the selection, then what was skipped (#3771). */
function toDocuments(review: SeedFolderReview): PickedDocument[] {
  const namespace = normalizeSourceText(review.namespace);
  return [
    ...review.selection.entries.map((entry) =>
      toPickedDocument(entry, namespace, review.levels.get(entry.relativePath)),
    ),
    ...review.selection.leftOut.map(toSkippedDocument),
  ];
}

/** Derive the selection and what blocks it from the person's choices. */
function toReview(pending: PendingFolder): SeedFolderReview {
  const selection = selectFolderEntries(pending.manifest, pending.includeAttachments);
  const blocker = folderStartBlocker({
    count: selection.entries.length,
    withinBounds: selection.withinBounds,
    namespaceValid: isSafeSourceNamespace(pending.namespace),
    includeAttachments: pending.includeAttachments,
  });
  return { ...pending, selection, blocker };
}

/** What choosing a folder leaves behind: a folder to review, or a notice. */
type ChosenFolder = { pending: PendingFolder } | { notice: string | null };

/**
 * Whether the browser handed over files with no place in a folder at all: it
 * claims folder support but returns loose files, as iOS Safari does.
 */
function isPathless(files: readonly File[]): boolean {
  return files.length > 0 && files.every((picked) => picked.webkitRelativePath === '');
}

/** Open the folder dialog and sort what came back, reading no file. */
async function chooseAndSort(picker: FolderPickerHost<File> | null): Promise<ChosenFolder> {
  const picked = await pickSeedFolder(picker);
  if (picked.kind !== 'picked') return { notice: null };
  if (isPathless(picked.files)) return { notice: SEED_FOLDER_PATHLESS_NOTICE };
  const built = buildFolderManifest(picked.files);
  if (built.kind === 'empty') return { notice: SEED_FOLDER_EMPTY_NOTICE };
  if (built.kind === 'too_many') return { notice: SEED_FOLDER_TOO_MANY_NOTICE };
  const { manifest } = built;
  return {
    pending: {
      manifest,
      namespace: manifest.rootName,
      includeAttachments: false,
      levels: new Map(),
    },
  };
}

/**
 * The folder-import controller. `host` defaults to the browser's folder
 * picker; pass null for a platform with none.
 */
export function useSeedFolder(
  send: (_documents: readonly PickedDocument[]) => Promise<void>,
  host?: FolderPickerHost<File> | null,
): SeedFolderController {
  const [picker] = useState(() => (host === undefined ? browserFolderPickerHost() : host));
  const [pending, setPending] = useState<PendingFolder | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const chooseFolder = useCallback(async () => {
    const chosen = await chooseAndSort(picker);
    if ('pending' in chosen) {
      setNotice(null);
      setPending(chosen.pending);
    } else {
      setNotice(chosen.notice);
    }
  }, [picker]);

  const setNamespace = useCallback((namespace: string) => {
    setPending((current) => (current === null ? null : { ...current, namespace }));
  }, []);

  const setIncludeAttachments = useCallback((includeAttachments: boolean) => {
    setPending((current) => (current === null ? null : { ...current, includeAttachments }));
  }, []);

  const setLevel = useCallback((relativePath: string, level: JournalClassification) => {
    setPending((current) => withLevel(current, relativePath, level));
  }, []);

  const dismiss = useCallback(() => setPending(null), []);

  const review = useMemo(() => (pending === null ? null : toReview(pending)), [pending]);

  const start = useCallback(async () => {
    if (review === null || review.blocker !== null) return;
    setPending(null);
    // One batch, so its header counts both what goes and what was skipped.
    await send(toDocuments(review));
  }, [review, send]);

  return {
    supported: picker !== null,
    review,
    notice,
    chooseFolder,
    setNamespace,
    setIncludeAttachments,
    setLevel,
    start,
    dismiss,
  };
}
