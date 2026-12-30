/**
 * Wraps `expo-document-picker` for seeding the corpus: open the system file
 * browser for a multi-selection and hand back each chosen document's name, uri,
 * and known size — or a discriminated reason none were usable.
 *
 * The picker itself reads nothing. Bytes are loaded once, later, by the run's
 * read step, so a pick of forty files costs one dialog and no memory.
 *
 * The system dialog is deliberately opened unfiltered. A MIME filter looks
 * tidier but lies on Android, where `text/markdown` and export archives are
 * routinely unknown types and would simply be greyed out; the extension check
 * below is the honest filter, and it keeps a document the vault cannot read
 * *visible* in the run with its own explanation rather than silently absent.
 */
import * as DocumentPicker from 'expo-document-picker';

import { SEED_DOCUMENT_EXTENSIONS } from './seedDocumentTypes';
import type { SeedSkipStatus } from './seedRun';
import { isSubstackSubscriberCsv } from './substackSubscriberCsv';

import type { ImportDocumentSource, JournalClassification } from '@/api';

/**
 * The extensions the vault has an ingestor for, re-exported from the one list
 * a folder import reads too, so a type is submittable both ways or neither.
 */
export { SEED_DOCUMENT_EXTENSIONS };

/** The two characters that would turn a filename into a path; the backend refuses both. */
const PATH_SEPARATORS = ['/', '\\'];

/** A run of dots is how a name climbs out of the collection it was meant to sit in. */
const CONSECUTIVE_DOTS = '..';

/**
 * Whether the backend would accept this as one plain, inert filename. Mirrors
 * the server's own rule (no separator, no dot run, no leading dot, no
 * surrounding whitespace) so a name it would refuse is named on device instead
 * of spending a round trip to earn a 422.
 */
export function isSafeFilename(name: string): boolean {
  if (name.includes(CONSECUTIVE_DOTS) || name.startsWith('.')) {
    return false;
  }
  if (PATH_SEPARATORS.some((separator) => name.includes(separator))) {
    return false;
  }
  return name === name.trim();
}

/**
 * Whether this document is one the vault can both accept and read. A Substack
 * export's stat or subscriber CSV is neither, whatever its extension (#3798).
 */
export function isSeedableFilename(name: string): boolean {
  if (!isSafeFilename(name) || isSubstackSubscriberCsv(name)) {
    return false;
  }
  const lower = name.toLowerCase();
  return SEED_DOCUMENT_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** One document chosen from the system picker, not yet read. */
export interface PickedDocument {
  /** The document's own name; its extension selects the vault's ingestor. */
  name: string;
  /** The on-device file uri the native read step opens. */
  uri: string;
  /** The browser's readable File handle; the picker supplies this on web only. */
  browserFile?: File;
  /** Size in bytes when the picker reported one, else null. */
  size: number | null;
  /** Whether the vault can read this format under a name it accepts. */
  seedable: boolean;
  /**
   * Where the document sat in a chosen folder, for a folder import only. Sent
   * with the upload so `Work/Index.md` and `Home/Index.md` stay two documents.
   */
  source?: ImportDocumentSource;
  /**
   * The privacy level marked for this document alone. Absent when the person
   * left it at the level chosen for everything, which it then goes at.
   */
  tier?: JournalClassification;
  /**
   * Set when the document was skipped before anything was sent (#3771): a file
   * a chosen folder held that will not go, with the reason. It carries no
   * handle, so there is nothing of it that could be read or sent.
   */
  skipped?: SeedSkipStatus;
}

/**
 * The outcome of a pick, discriminated on `kind`:
 *
 *  - `cancelled` — the person backed out of the picker.
 *  - `failed`    — the pick completed but yielded no document with a file uri.
 *  - `picked`    — one or more documents, in selection order.
 */
export type SeedPickResult =
  { kind: 'cancelled' } | { kind: 'failed' } | { kind: 'picked'; documents: PickedDocument[] };

/**
 * A picked stat or subscriber CSV (#3798), kept by its name alone and already
 * skipped. The asset's uri and browser File are left behind here, so nothing
 * later in the run holds anything it could open.
 */
function toSubscriberDataDocument(name: string): PickedDocument {
  return { name, uri: '', size: null, seedable: false, skipped: 'subscriber_data' };
}

/** One picked asset as a document the run can read later. */
function toPickedDocument(asset: DocumentPicker.DocumentPickerAsset): PickedDocument {
  return {
    name: asset.name,
    uri: asset.uri,
    size: asset.size ?? null,
    seedable: isSeedableFilename(asset.name),
    ...(asset.file ? { browserFile: asset.file } : {}),
  };
}

/** Keep only assets carrying a file uri, mapping each in selection order. */
function toPickedDocuments(assets: readonly DocumentPicker.DocumentPickerAsset[]) {
  const documents: PickedDocument[] = [];
  for (const asset of assets) {
    if (asset.uri) {
      documents.push(
        isSubstackSubscriberCsv(asset.name)
          ? toSubscriberDataDocument(asset.name)
          : toPickedDocument(asset),
      );
    }
  }
  return documents;
}

/**
 * Open the system file browser for a multi-selection and return the chosen
 * documents. A dismissed dialog is `cancelled`; a selection that yields no
 * usable file uri is `failed`. Documents the vault has no ingestor for are
 * returned too, flagged `seedable: false`, so the run can say so per file
 * rather than quietly dropping them.
 */
export async function pickSeedDocuments(): Promise<SeedPickResult> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
    // Web hands the real File through `asset.file`; encoding here would load
    // every selected document before the sequential, size-bounded run begins.
    base64: false,
  });
  if (result.canceled) {
    return { kind: 'cancelled' };
  }
  const documents = toPickedDocuments(result.assets);
  if (documents.length === 0) {
    return { kind: 'failed' };
  }
  return { kind: 'picked', documents };
}
