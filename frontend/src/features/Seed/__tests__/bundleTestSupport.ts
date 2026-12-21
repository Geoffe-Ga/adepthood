/**
 * Builders the bundle tests share (#3993): a folder document holding real
 * bytes the way the browser's directory input hands one over, and a reader
 * that opens a sent bundle back into its entries.
 */
import { readZipDirectory, readZipEntry } from '../exportZipReader';
import type { PickedDocument } from '../pickSeedDocuments';

import { fileOf, textOf } from './exportTestSupport';

/** One entry of a sent bundle: its path inside the ZIP and the text it holds. */
export interface BundleEntry {
  path: string;
  text: string;
}

/** A folder document at `relativePath` holding `content`, as `useSeedFolder` builds one. */
export function folderDocument(
  relativePath: string,
  content: string | Uint8Array,
  namespace = 'My Vault',
): PickedDocument {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  return {
    name,
    uri: '',
    browserFile: fileOf(bytes, name),
    size: bytes.length,
    seedable: true,
    source: { namespace, relativePath },
  };
}

/** `length` bytes that do not compress at all, the same every run. */
export function incompressible(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(length);
  // xorshift32: integer-only, so the sequence never loses precision.
  let state = seed >>> 0 || 1;
  for (let index = 0; index < length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    bytes[index] = state & 0xff;
  }
  return bytes;
}

/** Decode base64 without Node's Buffer, as the device would. */
function bytesOfBase64(contentBase64: string): Uint8Array {
  const binary = globalThis.atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** The entries a sent bundle's ZIP holds, in the order it holds them. */
export async function bundleEntries(contentBase64: string): Promise<BundleEntry[]> {
  const source = fileOf(bytesOfBase64(contentBase64), 'bundle.zip');
  const entries = await readZipDirectory(source);
  if (entries === null) throw new Error('the bundle is not a readable ZIP');
  const read: BundleEntry[] = [];
  for (const entry of entries) {
    read.push({ path: entry.path, text: textOf(await readZipEntry(source, entry)) });
  }
  return read;
}
