/**
 * Reads a `.zip` where it sits, a piece at a time, without ever holding the
 * whole archive in memory.
 *
 * A ChatGPT export is routinely hundreds of megabytes, nearly all of it
 * pictures; the conversations are one entry among thousands. So this reads the
 * archive the way the format was designed to be read: the directory at its end
 * says where each entry is, and only the entries somebody asks for are ever
 * opened, inflated in a stream and handed over in small chunks.
 *
 * It uses the platform's own `DecompressionStream` rather than a library, so
 * it works wherever that exists (every current browser) and
 * {@link canReadZip} says so where it does not.
 *
 * PRIVACY: nothing here logs, stores or sends a byte. Entry names and contents
 * exist only in the caller's scope.
 */

/** Anything that can hand back a byte range of itself: a `File`, a `Blob`. */
export interface ByteSource {
  readonly size: number;
  slice: (_start: number, _end: number) => { arrayBuffer: () => Promise<ArrayBuffer> };
}

/** One entry of the archive's directory. */
export interface ZipEntry {
  /** The entry's path inside the archive, `/`-separated. */
  path: string;
  /** 0 is stored as it is; 8 is deflate. Nothing else is read. */
  method: number;
  compressedSize: number;
  /** The entry's size once inflated, as the directory declares it. */
  size: number;
  /** Where the entry's own header starts in the archive. */
  headerOffset: number;
  encrypted: boolean;
}

const END_SIGNATURE = 0x06054b50;
const END_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_END_SIGNATURE = 0x06064b50;
const ZIP64_END_BYTES = 56;
const ENTRY_SIGNATURE = 0x02014b50;
const ENTRY_BYTES = 46;
const LOCAL_SIGNATURE = 0x04034b50;
const LOCAL_BYTES = 30;
const ZIP64_EXTRA_ID = 0x0001;
/** The value a 32-bit field holds when the real one is in the zip64 extra. */
const IN_ZIP64 = 0xffffffff;
const COUNT_IN_ZIP64 = 0xffff;
const ENCRYPTED_FLAG = 0x0001;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const U16 = 2;
const U32 = 4;
const U64 = 8;

/**
 * The largest directory this will load. A directory is a few dozen bytes per
 * entry, so this is hundreds of thousands of files -- past it, the archive is
 * not an export anybody's phone should be asked to index.
 */
export const MAX_ZIP_DIRECTORY_BYTES = 32 * 1024 * 1024;

/** How much of an entry is read from the archive per step. */
const READ_CHUNK_BYTES = 512 * 1024;

/** Whether this device can inflate an archive entry at all. */
export function canReadZip(): boolean {
  return typeof DecompressionStream === 'function';
}

async function readView(source: ByteSource, start: number, end: number): Promise<DataView> {
  return new DataView(await source.slice(start, end).arrayBuffer());
}

/** A 64-bit little-endian count as a number; exact for any real archive. */
function readU64(view: DataView, at: number): number {
  return Number(view.getBigUint64(at, true));
}

interface DirectoryLocation {
  offset: number;
  bytes: number;
  entries: number;
}

/** Find the end record by scanning back from the tail, past any comment. */
function findEndRecord(tail: DataView): number {
  for (let at = tail.byteLength - END_BYTES; at >= 0; at -= 1) {
    if (tail.getUint32(at, true) === END_SIGNATURE) return at;
  }
  return -1;
}

/** The directory's place as the zip64 records give it, or null when absent. */
async function locateZip64(
  source: ByteSource,
  endOffset: number,
): Promise<DirectoryLocation | null> {
  if (endOffset < ZIP64_LOCATOR_BYTES) return null;
  const locator = await readView(source, endOffset - ZIP64_LOCATOR_BYTES, endOffset);
  if (locator.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) return null;
  const at = readU64(locator, U64);
  const end = await readView(source, at, at + ZIP64_END_BYTES);
  if (end.byteLength < ZIP64_END_BYTES || end.getUint32(0, true) !== ZIP64_END_SIGNATURE) {
    return null;
  }
  const ENTRIES_AT = 32;
  return {
    entries: readU64(end, ENTRIES_AT),
    bytes: readU64(end, ENTRIES_AT + U64),
    offset: readU64(end, ENTRIES_AT + U64 + U64),
  };
}

/** Where the archive's directory is, or null when this is not a zip. */
async function locateDirectory(source: ByteSource): Promise<DirectoryLocation | null> {
  const tailStart = Math.max(0, source.size - END_BYTES - MAX_COMMENT_BYTES);
  const tail = await readView(source, tailStart, source.size);
  const at = findEndRecord(tail);
  if (at < 0) return null;
  const ENTRIES_AT = 10;
  const entries = tail.getUint16(at + ENTRIES_AT, true);
  const bytes = tail.getUint32(at + ENTRIES_AT + U16, true);
  const offset = tail.getUint32(at + ENTRIES_AT + U16 + U32, true);
  if (entries === COUNT_IN_ZIP64 || bytes === IN_ZIP64 || offset === IN_ZIP64) {
    return locateZip64(source, tailStart + at);
  }
  return { entries, bytes, offset };
}

/**
 * Fill in, from a zip64 extra starting at `at`, each field whose 32-bit slot
 * overflowed. The extra holds only those fields, in this order.
 */
function readZip64Fields(view: DataView, at: number, end: number, entry: ZipEntry): void {
  let field = at;
  for (const key of ['size', 'compressedSize', 'headerOffset'] as const) {
    if (entry[key] === IN_ZIP64 && field + U64 <= end) {
      entry[key] = readU64(view, field);
      field += U64;
    }
  }
}

/** The sizes and offset an entry keeps in its zip64 extra, when it has one. */
function applyZip64Extra(view: DataView, start: number, end: number, entry: ZipEntry): void {
  let at = start;
  while (at + U32 <= end) {
    const id = view.getUint16(at, true);
    const length = view.getUint16(at + U16, true);
    if (id === ZIP64_EXTRA_ID) {
      readZip64Fields(view, at + U32, end, entry);
      return;
    }
    at += U32 + length;
  }
}

/** One directory record at `at`, and where the next one starts. */
function readEntry(view: DataView, at: number, decoder: TextDecoder): [ZipEntry, number] | null {
  if (at + ENTRY_BYTES > view.byteLength || view.getUint32(at, true) !== ENTRY_SIGNATURE) {
    return null;
  }
  const FLAGS_AT = 8;
  const METHOD_AT = 10;
  const SIZES_AT = 20;
  const NAME_LENGTH_AT = 28;
  const OFFSET_AT = 42;
  const nameLength = view.getUint16(at + NAME_LENGTH_AT, true);
  const extraLength = view.getUint16(at + NAME_LENGTH_AT + U16, true);
  const commentLength = view.getUint16(at + NAME_LENGTH_AT + U32, true);
  const nameStart = at + ENTRY_BYTES;
  const extraStart = nameStart + nameLength;
  const next = extraStart + extraLength + commentLength;
  if (next > view.byteLength) return null;
  const entry: ZipEntry = {
    path: decoder.decode(new Uint8Array(view.buffer, view.byteOffset + nameStart, nameLength)),
    method: view.getUint16(at + METHOD_AT, true),
    compressedSize: view.getUint32(at + SIZES_AT, true),
    size: view.getUint32(at + SIZES_AT + U32, true),
    headerOffset: view.getUint32(at + OFFSET_AT, true),
    encrypted: (view.getUint16(at + FLAGS_AT, true) & ENCRYPTED_FLAG) !== 0,
  };
  applyZip64Extra(view, extraStart, extraStart + extraLength, entry);
  return [entry, next];
}

/**
 * The archive's directory: every entry it holds, in the order the archive
 * lists them. Null when the bytes are not a zip this can index.
 */
export async function readZipDirectory(source: ByteSource): Promise<ZipEntry[] | null> {
  if (source.size < END_BYTES) return null;
  const where = await locateDirectory(source);
  if (where === null || where.bytes > MAX_ZIP_DIRECTORY_BYTES) return null;
  if (where.offset + where.bytes > source.size) return null;
  const view = await readView(source, where.offset, where.offset + where.bytes);
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let at = 0;
  while (entries.length < where.entries) {
    const read = readEntry(view, at, decoder);
    if (read === null) return null;
    entries.push(read[0]);
    at = read[1];
  }
  return entries;
}

/** Where an entry's data starts: past its own header, name and extra. */
async function dataOffset(source: ByteSource, entry: ZipEntry): Promise<number> {
  const header = await readView(source, entry.headerOffset, entry.headerOffset + LOCAL_BYTES);
  if (header.byteLength < LOCAL_BYTES || header.getUint32(0, true) !== LOCAL_SIGNATURE) {
    throw new Error('zip entry header missing');
  }
  const NAME_LENGTH_AT = 26;
  const nameLength = header.getUint16(NAME_LENGTH_AT, true);
  const extraLength = header.getUint16(NAME_LENGTH_AT + U16, true);
  return entry.headerOffset + LOCAL_BYTES + nameLength + extraLength;
}

/** What receives an entry's bytes, a chunk at a time; may take its time. */
export type ChunkSink = (_chunk: Uint8Array) => void | Promise<void>;

/** Hand `sink` the range `[start, end)` of `source` in bounded steps. */
export async function streamBytes(
  source: ByteSource,
  start: number,
  end: number,
  sink: ChunkSink,
): Promise<void> {
  for (let at = start; at < end; at += READ_CHUNK_BYTES) {
    const stop = Math.min(end, at + READ_CHUNK_BYTES);
    await sink(new Uint8Array(await source.slice(at, stop).arrayBuffer()));
  }
}

/** Inflate the range `[start, end)` of `source` into `sink`. */
async function inflate(source: ByteSource, start: number, end: number, sink: ChunkSink) {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  // Written and read at once: the stream holds only what has not been taken.
  const writing = (async () => {
    await streamBytes(source, start, end, async (chunk) => {
      await writer.write(chunk as Uint8Array<ArrayBuffer>);
    });
    await writer.close();
  })();
  // A failed write surfaces through the read below; this keeps it from also
  // being reported as unhandled before that happens.
  writing.catch(() => undefined);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await sink(value);
  }
  await writing;
}

/** Whether {@link streamZipEntry} can open this entry. */
export function isReadableEntry(entry: ZipEntry): boolean {
  return !entry.encrypted && (entry.method === METHOD_STORED || entry.method === METHOD_DEFLATE);
}

/**
 * Hand `sink` one entry's contents, inflated, a chunk at a time. Throws when
 * the entry is not where the directory says, or its data is damaged.
 */
export async function streamZipEntry(
  source: ByteSource,
  entry: ZipEntry,
  sink: ChunkSink,
): Promise<void> {
  if (!isReadableEntry(entry)) throw new Error('zip entry not readable');
  const start = await dataOffset(source, entry);
  const end = start + entry.compressedSize;
  if (end > source.size) throw new Error('zip entry past the end');
  await (entry.method === METHOD_STORED
    ? streamBytes(source, start, end, sink)
    : inflate(source, start, end, sink));
}

/** One whole entry as bytes. Only for entries known to be small. */
export async function readZipEntry(source: ByteSource, entry: ZipEntry): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await streamZipEntry(source, entry, (chunk) => {
    chunks.push(chunk);
  });
  return concatBytes(chunks);
}

/** Join byte runs end to end. */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.length;
  }
  return joined;
}
