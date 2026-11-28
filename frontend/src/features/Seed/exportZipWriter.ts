/**
 * Writes a small `.zip` from bytes already in hand: the container one
 * part of a large export goes over in.
 *
 * Deliberately the plainest archive the format allows -- deflated entries, no
 * zip64, no data descriptors, no comment -- because the reader on the other
 * side is the vault's export unpacker, and a part is a few megabytes at most.
 * Compression is the platform's own `CompressionStream`.
 */
import { concatBytes } from './exportZipReader';

/** One file to put in the archive. */
export interface ZipFile {
  /** Its path inside the archive, `/`-separated. */
  path: string;
  bytes: Uint8Array;
}

const LOCAL_SIGNATURE = 0x04034b50;
const LOCAL_BYTES = 30;
const ENTRY_SIGNATURE = 0x02014b50;
const ENTRY_BYTES = 46;
const END_SIGNATURE = 0x06054b50;
const END_BYTES = 22;
/** Zip 2.0: the version that introduced deflate. */
const VERSION = 20;
/** Bit 11: the entry's name is UTF-8. */
const UTF8_FLAG = 0x0800;
const METHOD_DEFLATE = 8;
/** 1980-01-01, the format's epoch: a part carries no time worth keeping. */
const DOS_DATE = 0x0021;
const U16 = 2;
const U32 = 4;

const CRC_POLYNOMIAL = 0xedb88320;
const BYTE_VALUES = 256;
const BITS_PER_BYTE = 8;
const BYTE_MASK = 0xff;
const CRC_INITIAL = 0xffffffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(BYTE_VALUES);
  for (let value = 0; value < BYTE_VALUES; value += 1) {
    let crc = value;
    for (let bit = 0; bit < BITS_PER_BYTE; bit += 1) {
      crc = (crc & 1) === 1 ? (crc >>> 1) ^ CRC_POLYNOMIAL : crc >>> 1;
    }
    table[value] = crc >>> 0;
  }
  return table;
})();

/** The CRC-32 a zip records for each entry's uncompressed bytes. */
export function crc32(bytes: Uint8Array): number {
  let crc = CRC_INITIAL;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & BYTE_MASK] ?? 0) ^ (crc >>> BITS_PER_BYTE);
  }
  return (crc ^ CRC_INITIAL) >>> 0;
}

/** Whether this device can build an archive at all. */
export function canWriteZip(): boolean {
  return typeof CompressionStream === 'function';
}

/** Raw deflate of `bytes`. */
async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const writing = writer.write(bytes as Uint8Array<ArrayBuffer>).then(() => writer.close());
  writing.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await writing;
  return concatBytes(chunks);
}

interface PackedFile {
  name: Uint8Array;
  crc: number;
  size: number;
  data: Uint8Array;
  offset: number;
}

/** The fields a local header and a directory record share, from `at`. */
function writeShared(view: DataView, at: number, file: PackedFile): void {
  view.setUint16(at, VERSION, true);
  view.setUint16(at + U16, UTF8_FLAG, true);
  view.setUint16(at + U32, METHOD_DEFLATE, true);
  // The time field after the method stays zero: midnight.
  const DATE_AT = at + U32 + U32;
  view.setUint16(DATE_AT, DOS_DATE, true);
  view.setUint32(DATE_AT + U16, file.crc, true);
  view.setUint32(DATE_AT + U16 + U32, file.data.length, true);
  view.setUint32(DATE_AT + U16 + U32 + U32, file.size, true);
  view.setUint16(DATE_AT + U16 + U32 + U32 + U32, file.name.length, true);
}

function localHeader(file: PackedFile): Uint8Array {
  const bytes = new Uint8Array(LOCAL_BYTES + file.name.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, LOCAL_SIGNATURE, true);
  writeShared(view, U32, file);
  bytes.set(file.name, LOCAL_BYTES);
  return bytes;
}

function directoryRecord(file: PackedFile): Uint8Array {
  const bytes = new Uint8Array(ENTRY_BYTES + file.name.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, ENTRY_SIGNATURE, true);
  view.setUint16(U32, VERSION, true);
  writeShared(view, U32 + U16, file);
  const OFFSET_AT = 42;
  view.setUint32(OFFSET_AT, file.offset, true);
  bytes.set(file.name, ENTRY_BYTES);
  return bytes;
}

function endRecord(count: number, directoryBytes: number, directoryOffset: number): Uint8Array {
  const bytes = new Uint8Array(END_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, END_SIGNATURE, true);
  const COUNT_AT = 8;
  view.setUint16(COUNT_AT, count, true);
  view.setUint16(COUNT_AT + U16, count, true);
  view.setUint32(COUNT_AT + U32, directoryBytes, true);
  view.setUint32(COUNT_AT + U32 + U32, directoryOffset, true);
  return bytes;
}

/** An archive holding `files`, in the order given. */
export async function writeZip(files: readonly ZipFile[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const pieces: Uint8Array[] = [];
  const records: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const packed: PackedFile = {
      name: encoder.encode(file.path),
      crc: crc32(file.bytes),
      size: file.bytes.length,
      data: await deflate(file.bytes),
      offset,
    };
    const header = localHeader(packed);
    pieces.push(header, packed.data);
    records.push(directoryRecord(packed));
    offset += header.length + packed.data.length;
  }
  const directory = concatBytes(records);
  return concatBytes([...pieces, directory, endRecord(files.length, directory.length, offset)]);
}
