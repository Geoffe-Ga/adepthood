/**
 * Builders the export tests share: deterministic filler text, and archives in
 * the shapes the reader has to cope with that the app's own writer never makes
 * (stored entries, zip64 records, a wrapping folder).
 */
import { concatBytes } from '../exportZipReader';
import { crc32 } from '../exportZipWriter';

const encoder = new TextEncoder();

/** UTF-8 bytes of `text`. */
export function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

/** The text `bytes` hold. */
export function textOf(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** A `File` holding `bytes`, as the browser's picker would supply it. */
export function fileOf(bytes: Uint8Array, name: string): File {
  return new File([bytes as Uint8Array<ArrayBuffer>], name);
}

/**
 * `length` characters that barely compress, the same every run: what stands in
 * for a long conversation, so a part's size is decided by its content.
 */
export function noise(length: number, seed = 1): string {
  let state = seed;
  let text = '';
  while (text.length < length) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    text += state.toString(36);
  }
  return text.slice(0, length);
}

export interface StoredFile {
  path: string;
  bytes: Uint8Array;
}

export interface StoredZipOptions {
  /** Put every size and offset in zip64 records, as a >4 GB archive would. */
  zip64?: boolean;
  /** Set the "encrypted" flag on every entry. */
  encrypted?: boolean;
  /** Claim this compression method while storing the bytes as they are. */
  method?: number;
  /** Trailing archive comment. */
  comment?: string;
}

const FF32 = 0xffffffff;

function u16(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32(value: number): number[] {
  return [...u16(value & 0xffff), ...u16(value >>> 16)];
}

function u64(value: number): number[] {
  return [...u32(value >>> 0), ...u32(Math.floor(value / 2 ** 32))];
}

type Resolved = Required<StoredZipOptions>;

/** The fields a local header and a directory record share. */
function sharedFields(options: Resolved): number[] {
  const flags = options.encrypted ? 1 : 0;
  return [...u16(20), ...u16(flags), ...u16(options.method), ...u16(0), ...u16(0x21)];
}

function localRecord(file: StoredFile, name: Uint8Array, options: Resolved): Uint8Array {
  const size = file.bytes.length;
  return new Uint8Array([
    ...u32(0x04034b50),
    ...sharedFields(options),
    ...u32(crc32(file.bytes)),
    ...u32(size),
    ...u32(size),
    ...u16(name.length),
    ...u16(0),
    ...name,
  ]);
}

/** The zip64 extra, behind an unrelated one so it has to be searched for. */
function zip64Extra(size: number, offset: number): number[] {
  const unrelated = [...u16(0x9999), ...u16(2), 0, 0];
  return [...unrelated, ...u16(1), ...u16(24), ...u64(size), ...u64(size), ...u64(offset)];
}

function directoryRecord(
  file: StoredFile,
  name: Uint8Array,
  offset: number,
  options: Resolved,
): Uint8Array {
  const size = file.bytes.length;
  const extra = options.zip64 ? zip64Extra(size, offset) : [];
  const size32 = options.zip64 ? FF32 : size;
  return new Uint8Array([
    ...u32(0x02014b50),
    ...u16(20),
    ...sharedFields(options),
    ...u32(crc32(file.bytes)),
    ...u32(size32),
    ...u32(size32),
    ...u16(name.length),
    ...u16(extra.length),
    ...u16(0),
    ...u16(0),
    ...u16(0),
    ...u32(0),
    ...u32(options.zip64 ? FF32 : offset),
    ...name,
    ...extra,
  ]);
}

/** The zip64 end record and its locator, for a directory at `offset`. */
function zip64Tail(count: number, directoryBytes: number, offset: number): number[] {
  return [
    ...u32(0x06064b50),
    ...u64(44),
    ...u16(45),
    ...u16(45),
    ...u32(0),
    ...u32(0),
    ...u64(count),
    ...u64(count),
    ...u64(directoryBytes),
    ...u64(offset),
    ...u32(0x07064b50),
    ...u32(0),
    ...u64(offset + directoryBytes),
    ...u32(1),
  ];
}

function endRecord(count: number, directoryBytes: number, offset: number, options: Resolved) {
  const comment = bytesOf(options.comment);
  return [
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(options.zip64 ? 0xffff : count),
    ...u16(options.zip64 ? 0xffff : count),
    ...u32(options.zip64 ? FF32 : directoryBytes),
    ...u32(options.zip64 ? FF32 : offset),
    ...u16(comment.length),
    ...comment,
  ];
}

/** An archive whose entries are stored uncompressed. */
export function storedZip(
  files: readonly StoredFile[],
  options: StoredZipOptions = {},
): Uint8Array {
  const resolved: Resolved = { zip64: false, encrypted: false, method: 0, comment: '', ...options };
  const locals: Uint8Array[] = [];
  const records: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = bytesOf(file.path);
    const local = localRecord(file, name, resolved);
    records.push(directoryRecord(file, name, offset, resolved));
    locals.push(local, file.bytes);
    offset += local.length + file.bytes.length;
  }
  const directory = concatBytes(records);
  const tail = [
    ...(resolved.zip64 ? zip64Tail(files.length, directory.length, offset) : []),
    ...endRecord(files.length, directory.length, offset, resolved),
  ];
  return concatBytes([...locals, directory, new Uint8Array(tail)]);
}
