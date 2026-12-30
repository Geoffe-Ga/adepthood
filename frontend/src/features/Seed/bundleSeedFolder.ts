/**
 * Packs a folder import's small documents into ZIP bundles on the device, so
 * many notes go over in one request (#3993) rather than one request each.
 *
 * **Why this exists.** The queue sends one request at a time, paced at the
 * upload limit (`seedUploadPacing`). At that pace ten thousand notes of a few
 * kilobytes take more than eight hours of open tab. Packed a few hundred to a
 * bundle and sent to `POST /corpus/import/bundle` (#3884), the same notes go
 * over in a few dozen requests, and the vault files every member exactly as a
 * lone upload of it would have been.
 *
 * **Which documents share a bundle.** Only what the folder's manifest already
 * marked sendable, after every skip rule ran: a document from a folder import,
 * with a browser file to read and a known size. A `.zip` or a `.json` always
 * goes alone, as does anything the export splitter would open, because the
 * vault decides those by what they hold; so does any document too large to
 * share a bundle with anything else ({@link SEED_BUNDLE_MEMBER_MAX_BYTES}).
 *
 * **How a bundle is sized.** Greedily, in manifest order, by each document's
 * size plus the room its path takes in the archive and the request, up to
 * {@link SEED_BUNDLE_MAX_BYTES} -- the ceiling one part of a large export is
 * held to, so a bundle fits a managed vault's one request -- and at most
 * {@link MAX_SEED_BUNDLE_MEMBERS} members. A group whose written ZIP still
 * comes out past the ceiling is halved and written again; what was cut goes
 * back in line for a later bundle.
 *
 * **Identity is untouched.** Each entry is named by the document's own path in
 * the folder, spelled exactly as its lone upload's `source_relative_path`, so
 * the server addresses it by the id a lone upload would carry, and a re-import
 * updates in place whichever way the note went over.
 *
 * PRIVACY: a bundle's bytes are read here, one bundle at a time, and live only
 * in the returned payload until its request is answered. Nothing is logged or
 * stored, and no skipped file is ever read.
 */
import { canWriteZip, writeZip } from './exportZipWriter';
import type { PickedDocument } from './pickSeedDocuments';
import { encodeSeedBase64, readBrowserDocumentBytes } from './readSeedDocument';
import { EXPORT_PART_MAX_BYTES, isSplitCandidate } from './splitSeedExport';

/**
 * The most members one bundle may declare: the backend's `MAX_BUNDLE_MEMBERS`
 * (`domain/vault_upload_bundle.py`), itself Creek's, kept honest by the drift
 * test beside this module rather than by a comment.
 */
export const MAX_SEED_BUNDLE_MEMBERS = 500;

/**
 * The most one bundle may weigh, its ZIP plus the room its member list takes:
 * the ceiling one part of a large export is held to, so it fits one managed
 * request once encoded.
 */
export const SEED_BUNDLE_MAX_BYTES = EXPORT_PART_MAX_BYTES;

/**
 * The largest document that shares a bundle. Past half the ceiling, two such
 * documents could not share one anyway, so it goes alone as it does today.
 */
export const SEED_BUNDLE_MEMBER_MAX_BYTES = SEED_BUNDLE_MAX_BYTES / 2;

/**
 * The most members a run's first bundle declares, before its vault has shown
 * it takes bundles at all. A vault that cannot answers `capability_unsupported`
 * and every document then goes alone, so the first bundle reads as little ahead
 * of the documents being sent as a bundle can: a vault without bundles costs
 * the run almost no read-ahead, and a document further down is never opened
 * before its turn. Once a bundle is answered member by member, later bundles
 * take up to {@link MAX_SEED_BUNDLE_MEMBERS}.
 */
export const FIRST_SEED_BUNDLE_MEMBERS = 3;

/** The fewest documents worth a bundle: a bundle of one gains nothing over a lone upload. */
export const MIN_SEED_BUNDLE_MEMBERS = 2;

/**
 * The room each member takes beyond its bytes and path: its ZIP headers, its
 * place in the JSON member list, and the id the server adds for the vault.
 */
export const SEED_BUNDLE_MEMBER_ENVELOPE_BYTES = 128;

/**
 * A member's path is written twice in the archive -- its local header and its
 * directory record -- and once more in the member list.
 */
const PATH_COPIES_PLANNED = 3;

/** The kinds the vault decides by content: always sent alone, exactly as today. */
const ALONE_EXTENSIONS: readonly string[] = ['.zip', '.json'];

/** One queued document a bundle may carry: its run id, and its picked handle. */
export interface SeedBundleItem {
  id: string;
  document: PickedDocument;
}

/** A member that was never packed, settled on the device as a lone read would be. */
export interface SettledOnDevice<T extends SeedBundleItem> {
  item: T;
  status: 'unreadable' | 'too_large';
}

/**
 * One packed bundle, and what became of the rest of its group:
 *
 *  - `members`  — the entries the ZIP holds, in order; empty means send nothing.
 *  - `contents` — each member's bytes, beside it, so a member that ends up
 *                 going alone is sent from them rather than read again.
 *  - `settled`  — documents that could not be read, settled on the device.
 *  - `later`    — documents cut when a ZIP came out too large; back in line.
 *  - `alone`    — a document that does not fit a bundle even by itself.
 */
export interface PackedSeedBundle<T extends SeedBundleItem> {
  contentBase64: string;
  members: T[];
  contents: Uint8Array[];
  settled: SettledOnDevice<T>[];
  later: T[];
  alone: T[];
}

/** Whether this device can pack bundles at all: it needs `CompressionStream`. */
export function canBundleSeedDocuments(): boolean {
  return canWriteZip();
}

/** Whether a name is one of the kinds the vault decides by what the file holds. */
function goesAlone(name: string): boolean {
  const lower = name.toLowerCase();
  return ALONE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/**
 * Whether a document may share a bundle: an ordinary single document of a
 * folder import, sendable, readable here, and small enough to share.
 */
export function isSeedBundleCandidate(document: PickedDocument): boolean {
  if (document.source === undefined || document.browserFile === undefined) return false;
  if (document.skipped !== undefined || !document.seedable || document.size === null) return false;
  if (document.size > SEED_BUNDLE_MEMBER_MAX_BYTES || goesAlone(document.name)) return false;
  return !isSplitCandidate(document);
}

const encoder = new TextEncoder();

/** The UTF-8 length of a member's path, as the archive and the request spell it. */
function pathBytes(item: SeedBundleItem): number {
  return encoder.encode(item.document.source?.relativePath ?? item.document.name).length;
}

/** What one candidate is expected to add to a bundle, before anything is read. */
function plannedWeight(item: SeedBundleItem): number {
  const size = item.document.size ?? SEED_BUNDLE_MAX_BYTES;
  return size + PATH_COPIES_PLANNED * pathBytes(item) + SEED_BUNDLE_MEMBER_ENVELOPE_BYTES;
}

/**
 * The next bundle's documents: taken greedily, in the order given, until the
 * next would push the bundle past {@link SEED_BUNDLE_MAX_BYTES} or past
 * `maxMembers` ({@link MAX_SEED_BUNDLE_MEMBERS} unless fewer are asked for).
 * The first is always taken, so a plan is never empty while a document waits.
 * Reads `items` only as far as it takes.
 */
export function planSeedBundle<T extends SeedBundleItem>(
  items: Iterable<T>,
  maxMembers = MAX_SEED_BUNDLE_MEMBERS,
): T[] {
  const bound = Math.min(maxMembers, MAX_SEED_BUNDLE_MEMBERS);
  const taken: T[] = [];
  let weight = 0;
  for (const item of items) {
    const next = weight + plannedWeight(item);
    if (taken.length > 0 && next > SEED_BUNDLE_MAX_BYTES) break;
    taken.push(item);
    weight = next;
    if (taken.length >= bound) break;
  }
  return taken;
}

/** One member read into memory, ready to be written. */
interface ReadMember<T extends SeedBundleItem> {
  item: T;
  bytes: Uint8Array;
}

/** Read each of `items`, keeping what opened and settling what did not. */
async function readMembers<T extends SeedBundleItem>(
  items: readonly T[],
  settled: SettledOnDevice<T>[],
): Promise<ReadMember<T>[]> {
  const read: ReadMember<T>[] = [];
  for (const item of items) {
    const file = item.document.browserFile;
    const result =
      file === undefined
        ? ({ kind: 'unreadable' } as const)
        : await readBrowserDocumentBytes(item.document, file);
    if (result.kind === 'read') read.push({ item, bytes: result.bytes });
    else settled.push({ item, status: result.kind });
  }
  return read;
}

/** The ZIP of `members`, and what it weighs with the member list beside it. */
async function written<T extends SeedBundleItem>(
  members: readonly ReadMember<T>[],
): Promise<{ zip: Uint8Array; weight: number }> {
  const zip = await writeZip(
    members.map(({ item, bytes }) => ({
      path: item.document.source?.relativePath ?? item.document.name,
      bytes,
    })),
  );
  const listed = members.reduce(
    (total, { item }) => total + pathBytes(item) + SEED_BUNDLE_MEMBER_ENVELOPE_BYTES,
    0,
  );
  return { zip, weight: zip.length + listed };
}

/**
 * Read and pack one planned group. Files are read for this group only, never
 * the whole folder. A group whose ZIP comes out past the ceiling is halved and
 * written again, the cut half going back in line; a single document that still
 * does not fit is sent alone. Never throws for a file that will not open: that
 * document settles on the device, as its lone read would have.
 */
export async function packSeedBundle<T extends SeedBundleItem>(
  items: readonly T[],
): Promise<PackedSeedBundle<T>> {
  const settled: SettledOnDevice<T>[] = [];
  let members = await readMembers(items, settled);
  const later: T[] = [];
  while (members.length > 0) {
    const { zip, weight } = await written(members);
    if (weight <= SEED_BUNDLE_MAX_BYTES) {
      return {
        contentBase64: encodeSeedBase64(zip),
        members: members.map((member) => member.item),
        contents: members.map((member) => member.bytes),
        settled,
        later,
        alone: [],
      };
    }
    if (members.length === 1) {
      const only = members[0]?.item as T;
      return { contentBase64: '', members: [], contents: [], settled, later, alone: [only] };
    }
    const half = Math.ceil(members.length / 2);
    later.unshift(...members.slice(half).map((member) => member.item));
    members = members.slice(0, half);
  }
  return { contentBase64: '', members: [], contents: [], settled, later, alone: [] };
}
