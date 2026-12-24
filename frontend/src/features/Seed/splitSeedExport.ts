/**
 * Opens a large conversation export on the device and turns it into parts
 * small enough to go over, one request each.
 *
 * **Why this exists.** A document travels to a managed Corpus in a single
 * request bounded at about a megabyte, and the app itself sends no file past
 * 10 MB. A ChatGPT or Discord export is almost never under either: the
 * archive is tens or hundreds of megabytes, most of it pictures and activity
 * logs the vault never reads. Sent whole it could only ever be refused.
 *
 * So the export is read where it sits. Only the conversations are taken --
 * `conversations.json` from a ChatGPT or Claude export, each channel's
 * `messages.json` (and the `channel.json` naming it) from a Discord one -- and
 * regrouped into small archives, each a complete export in its own right that
 * the vault's unpacker reads exactly as it reads the original. Nothing is
 * parsed, nothing is rewritten: whole conversations and whole messages are
 * moved, byte for byte, into smaller arrays.
 *
 * **Splitting is deterministic.** The same file always yields the same parts
 * under the same names, and a part's name is its identity on the server, so
 * sending an export again updates what is there rather than copying it.
 *
 * Anything this cannot open as an export -- another kind of archive, a damaged
 * one, a device without the platform's compression streams -- is handed back
 * untouched (null), and goes on to the ordinary size rules.
 *
 * PRIVACY: the export's bytes stay in this call and in the parts it returns,
 * which are held exactly as a picked file is. Nothing is logged or stored, and
 * what is left out of the parts never leaves the device.
 */
import {
  canReadZip,
  readZipDirectory,
  readZipEntry,
  isReadableEntry,
  streamBytes,
  streamZipEntry,
  type ByteSource,
  type ChunkSink,
  type ZipEntry,
} from './exportZipReader';
import { canWriteZip, writeZip, type ZipFile } from './exportZipWriter';
import { JsonArraySplitter } from './jsonArrayElements';
import type { PickedDocument } from './pickSeedDocuments';
import { seedExportOpeningNotice, seedExportPartsNotice } from './seedCopy';

const KIB = 1024;

/**
 * The most one part may weigh. A managed Corpus bounds the whole request at
 * 1,048,576 bytes and base64 spends four characters on three bytes, so 700 KiB
 * encodes to about 934 KiB and leaves the rest for the request around it.
 */
export const EXPORT_PART_MAX_BYTES = 700 * KIB;

/**
 * How much JSON is gathered before a part is packed. Conversation text
 * deflates to a fifth of its size or less, so two mebibytes usually packs well
 * under {@link EXPORT_PART_MAX_BYTES}; a part that does not is halved until it
 * does.
 */
export const EXPORT_PART_TARGET_JSON_BYTES = 2 * KIB * KIB;

/**
 * The most parts one export may become. Each is held until it has gone over,
 * so this bounds what a single pick can ask of a phone's memory; past it the
 * export is left whole and reads as too large.
 */
export const MAX_EXPORT_PARTS = 500;

/** The largest `channel.json` carried along; a real one is a few hundred bytes. */
const MAX_SIDECAR_BYTES = 64 * KIB;

/** Where a ChatGPT or Claude export keeps its conversations, in a part. */
const CONVERSATIONS_PATH = 'conversations.json';

/**
 * The channel a loose `messages.json` is filed under: the word the vault
 * itself uses for a Discord channel it cannot name.
 */
const LOOSE_DISCORD_PATH = 'messages/unknown/messages.json';

/** The keys one Discord message carries, in each schema the vault reads. */
const DISCORD_MESSAGE_SIGNATURES: readonly (readonly string[])[] = [
  ['ID', 'Timestamp', 'Contents'],
  ['id', 'timestamp', 'content'],
];

/**
 * A channel's file in a Discord package. The package has named its top-level
 * folders `Account/`, `Activity/`, `Messages/` since 2024 and `messages/`
 * before that, so the folder matches either way; the file names inside are
 * lowercase in both. Parts are always written under lowercase `messages/`,
 * which is the layout the vault's Discord ingestor reads.
 */
const DISCORD_ENTRY = /^(.*\/)?[Mm]essages\/([^/]+)\/(messages|channel)\.json$/;
const CONVERSATIONS_ENTRY = /^(.*\/)?conversations(-\d+)?\.json$/;
const PART_NUMBER_DIGITS = 4;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COMMA = 0x2c;

/** Raised to abandon a split: the export is not one this can regroup. */
class NotSplittableError extends Error {}

interface PartRecord {
  /** The file inside the part this element belongs to. */
  path: string;
  bytes: Uint8Array;
}

/** `[a,b,c]` from the bytes of `a`, `b` and `c`. */
function joinAsArray(elements: readonly Uint8Array[]): Uint8Array {
  let total = 1 + elements.length;
  for (const element of elements) total += element.length;
  const joined = new Uint8Array(Math.max(total, 2));
  joined[0] = OPEN_BRACKET;
  let at = 1;
  for (const element of elements) {
    if (at > 1) {
      joined[at] = COMMA;
      at += 1;
    }
    joined.set(element, at);
    at += element.length;
  }
  joined[at] = CLOSE_BRACKET;
  return joined.subarray(0, at + 1);
}

/** Gathers elements and packs them into archives no larger than a part may be. */
class PartPacker {
  readonly parts: Uint8Array[] = [];
  /** Files that travel beside a given JSON file whenever it is in a part. */
  readonly sidecars = new Map<string, ZipFile>();
  private records: PartRecord[] = [];
  private gathered = 0;

  add(path: string, bytes: Uint8Array): void {
    this.records.push({ path, bytes });
    this.gathered += bytes.length;
  }

  /** Pack what has been gathered once there is a part's worth of it. */
  async packIfFull(): Promise<void> {
    if (this.gathered >= EXPORT_PART_TARGET_JSON_BYTES) await this.pack();
  }

  /** Pack whatever has been gathered, however little. */
  async pack(): Promise<void> {
    const records = this.records;
    this.records = [];
    this.gathered = 0;
    if (records.length > 0) await this.emit(records);
  }

  private files(records: readonly PartRecord[]): ZipFile[] {
    const byPath = new Map<string, Uint8Array[]>();
    for (const record of records) {
      const elements = byPath.get(record.path) ?? [];
      elements.push(record.bytes);
      byPath.set(record.path, elements);
    }
    const files: ZipFile[] = [];
    for (const [path, elements] of byPath) {
      const sidecar = this.sidecars.get(path);
      if (sidecar) files.push(sidecar);
      files.push({ path, bytes: joinAsArray(elements) });
    }
    return files;
  }

  /** One part from `records`, or two halves of them when one would be too big. */
  private async emit(records: readonly PartRecord[]): Promise<void> {
    const zip = await writeZip(this.files(records));
    if (zip.length <= EXPORT_PART_MAX_BYTES || records.length === 1) {
      if (this.parts.length >= MAX_EXPORT_PARTS) throw new NotSplittableError();
      this.parts.push(zip);
      return;
    }
    const middle = Math.ceil(records.length / 2);
    await this.emit(records.slice(0, middle));
    await this.emit(records.slice(middle));
  }
}

/** A sink that cuts a streamed JSON array into elements filed under `pathFor`. */
function arraySink(packer: PartPacker, pathFor: (_first: Uint8Array) => string): ChunkSink {
  let path: string | null = null;
  const splitter = new JsonArraySplitter((element) => {
    path ??= pathFor(element);
    packer.add(path, element);
  });
  return async (chunk) => {
    splitter.push(chunk);
    if (splitter.shape === 'not_array') throw new NotSplittableError();
    await packer.packIfFull();
  };
}

interface DiscordChannel {
  directory: string;
  messages: ZipEntry;
  channel: ZipEntry | null;
}

type ArchivePlan =
  { kind: 'discord'; channels: DiscordChannel[] } | { kind: 'conversations'; entries: ZipEntry[] };

/** How many folders deep a path's prefix is; the shallowest export root wins. */
function depthOf(prefix: string): number {
  return prefix.split('/').length;
}

/** The Discord channels under the shallowest `messages/` tree, in name order. */
function planDiscord(entries: readonly ZipEntry[]): DiscordChannel[] {
  const found = entries.flatMap((entry) => {
    const match = DISCORD_ENTRY.exec(entry.path);
    const directory = match?.[2] ?? '';
    if (match === null || directory === '.' || directory === '..') return [];
    return [{ entry, prefix: match[1] ?? '', directory, file: match[3] }];
  });
  const roots = found.filter((item) => item.file === 'messages').map((item) => item.prefix);
  if (roots.length === 0) return [];
  const root = roots.reduce((best, prefix) => (depthOf(prefix) < depthOf(best) ? prefix : best));
  const channels = new Map<string, DiscordChannel>();
  for (const item of found.filter((candidate) => candidate.prefix === root)) {
    if (item.file === 'messages') {
      channels.set(item.directory, {
        directory: item.directory,
        messages: item.entry,
        channel: null,
      });
    }
  }
  for (const item of found.filter((candidate) => candidate.prefix === root)) {
    const channel = channels.get(item.directory);
    if (channel && item.file === 'channel') channel.channel = item.entry;
  }
  return [...channels.values()].sort((a, b) => (a.directory < b.directory ? -1 : 1));
}

/** The conversation files at the shallowest level that has any, in name order. */
function planConversations(entries: readonly ZipEntry[]): ZipEntry[] {
  const found = entries.flatMap((entry) => {
    const match = CONVERSATIONS_ENTRY.exec(entry.path);
    return match === null ? [] : [{ entry, prefix: match[1] ?? '' }];
  });
  if (found.length === 0) return [];
  const root = found
    .map((item) => item.prefix)
    .reduce((best, prefix) => (depthOf(prefix) < depthOf(best) ? prefix : best));
  return found
    .filter((item) => item.prefix === root)
    .map((item) => item.entry)
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Which export an archive's directory describes, if either this regroups. */
function planArchive(entries: readonly ZipEntry[]): ArchivePlan | null {
  const channels = planDiscord(entries);
  if (channels.length > 0) return { kind: 'discord', channels };
  const conversations = planConversations(entries);
  return conversations.length > 0 ? { kind: 'conversations', entries: conversations } : null;
}

/** A channel's `channel.json`, when it has one worth carrying. */
async function channelSidecar(
  source: ByteSource,
  channel: DiscordChannel,
): Promise<ZipFile | null> {
  const entry = channel.channel;
  if (entry === null || !isReadableEntry(entry) || entry.size > MAX_SIDECAR_BYTES) return null;
  return {
    path: `messages/${channel.directory}/channel.json`,
    bytes: await readZipEntry(source, entry),
  };
}

async function gatherDiscord(
  source: ByteSource,
  channels: readonly DiscordChannel[],
  packer: PartPacker,
) {
  for (const channel of channels) {
    const path = `messages/${channel.directory}/messages.json`;
    const sidecar = await channelSidecar(source, channel);
    if (sidecar) packer.sidecars.set(path, sidecar);
    await streamZipEntry(
      source,
      channel.messages,
      arraySink(packer, () => path),
    );
  }
}

/** The parts of an export archive, or null when it is not one this regroups. */
async function splitArchive(source: ByteSource): Promise<Uint8Array[] | null> {
  const directory = await readZipDirectory(source);
  const plan = directory === null ? null : planArchive(directory);
  if (plan === null) return null;
  const packer = new PartPacker();
  if (plan.kind === 'discord') {
    await gatherDiscord(source, plan.channels, packer);
  } else {
    for (const entry of plan.entries) {
      await streamZipEntry(
        source,
        entry,
        arraySink(packer, () => CONVERSATIONS_PATH),
      );
    }
  }
  await packer.pack();
  return packer.parts;
}

/** Whether `value` is one Discord message, by the vault's own signatures. */
function isDiscordMessage(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || 'mapping' in value) return false;
  return DISCORD_MESSAGE_SIGNATURES.some((keys) => keys.every((key) => key in value));
}

/**
 * Where a loose export's elements belong in a part, read off its first one: a
 * Discord message goes where a channel's messages go, and everything else
 * where conversations do. The vault still decides what the part is.
 */
function looseLayout(first: Uint8Array): string {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(first));
    return isDiscordMessage(parsed) ? LOOSE_DISCORD_PATH : CONVERSATIONS_PATH;
  } catch {
    return CONVERSATIONS_PATH;
  }
}

/** The parts of a loose `.json` export: one big array, regrouped. */
async function splitLooseJson(source: ByteSource): Promise<Uint8Array[]> {
  const packer = new PartPacker();
  await streamBytes(source, 0, source.size, arraySink(packer, looseLayout));
  await packer.pack();
  return packer.parts;
}

type ExportContainer = 'zip' | 'json';

function containerOf(name: string): ExportContainer | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  return lower.endsWith('.json') ? 'json' : null;
}

/** `chatgpt-history.zip` and 3 → `chatgpt-history.part-0003.zip`. */
function partName(name: string, index: number): string {
  const stem = name.slice(0, name.lastIndexOf('.'));
  return `${stem}.part-${String(index + 1).padStart(PART_NUMBER_DIGITS, '0')}.zip`;
}

/** One part as a document the run sends like any picked file. */
function toPartDocument(original: PickedDocument, zip: Uint8Array, index: number): PickedDocument {
  const name = partName(original.name, index);
  const source = original.source;
  return {
    name,
    uri: '',
    size: zip.length,
    seedable: true,
    browserFile: new File([zip as Uint8Array<ArrayBuffer>], name, { type: 'application/zip' }),
    ...(source
      ? {
          source: {
            namespace: source.namespace,
            relativePath: partName(source.relativePath, index),
          },
        }
      : {}),
    // A part is the same writing, so it keeps the level its export was marked with.
    ...(original.tier === undefined ? {} : { tier: original.tier }),
  };
}

/**
 * Whether a picked document is one this would try to open: an export's kind of
 * file, sendable, readable here, and too large to go over as it is.
 */
export function isSplitCandidate(document: PickedDocument): boolean {
  const file = document.browserFile;
  if (file === undefined || document.skipped !== undefined || !document.seedable) return false;
  if (containerOf(document.name) === null || !canReadZip() || !canWriteZip()) return false;
  return (document.size ?? file.size) > EXPORT_PART_MAX_BYTES;
}

/**
 * The parts a large export goes over as, in order, or null when the document
 * is left as it is: not a candidate, not an export this regroups, or not
 * readable. Never throws.
 */
export async function splitSeedExport(document: PickedDocument): Promise<PickedDocument[] | null> {
  const file = document.browserFile;
  if (file === undefined || !isSplitCandidate(document)) return null;
  try {
    const parts = await (containerOf(document.name) === 'zip'
      ? splitArchive(file)
      : splitLooseJson(file));
    if (parts === null || parts.length === 0) return null;
    return parts.map((zip, index) => toPartDocument(document, zip, index));
  } catch {
    // Swallowed deliberately: a damaged archive's error can quote its
    // contents, and the run only needs to know this one goes as it is.
    return null;
  }
}

/**
 * Replace each large export among `documents` with its parts, in place, and
 * say what is happening through `onNotice` while it does. Everything else is
 * returned exactly as it came.
 */
export async function expandSeedExports(
  documents: readonly PickedDocument[],
  onNotice: (_notice: string | null) => void,
): Promise<PickedDocument[]> {
  if (!documents.some(isSplitCandidate)) return [...documents];
  const expanded: PickedDocument[] = [];
  const notices: string[] = [];
  for (const document of documents) {
    if (isSplitCandidate(document)) onNotice(seedExportOpeningNotice(document.name));
    const parts = await splitSeedExport(document);
    if (parts === null) {
      expanded.push(document);
    } else {
      expanded.push(...parts);
      notices.push(seedExportPartsNotice(document.name, parts.length));
    }
  }
  onNotice(notices.length > 0 ? notices.join(' ') : null);
  return expanded;
}
