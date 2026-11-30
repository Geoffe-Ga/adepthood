/**
 * A loose conversation export: a `.json` sent on its own rather than inside the
 * `.zip` it arrived in (#3797).
 *
 * A ChatGPT `conversations.json`, a Claude export and a Discord `messages.json`
 * are each one JSON file, and a person who has already unpacked an export can
 * send that file as it is. **What a `.json` holds is the server's question,
 * never the device's**: the file is sent, and whether it is an export is
 * answered there. A `.json` small enough to go over whole is never opened
 * here; the name is all that is read, and only to choose the words of a row.
 *
 * The one exception is a `.json` too large to go over at all. That one is read
 * on the device (`splitSeedExport`) to see whether it is one long list, and a
 * list is regrouped into parts that fit. Even then nothing here decides what
 * it is: each part is sent, and the server still answers.
 *
 * Three outcomes read differently for a `.json` than for any other file,
 * because each has a remedy only an export has: the `.zip` it came in.
 *
 * The lines live here rather than in `seedCopy` so that this module is the
 * whole of what a `.json` adds, and every other file's words stay untouched.
 */
import { MANAGED_SEED_DOCUMENT_LABEL, MAX_SEED_DOCUMENT_LABEL } from './readSeedDocument';
import { SEED_STATUS_LINES } from './seedCopy';
import type { SeedItem, SeedItemStatus } from './seedRun';

/** The extension a loose conversation export carries. */
const JSON_EXPORT_EXTENSION = '.json';

/** Whether `name` (a filename or a folder path) ends in `.json`, in any letter case. */
export function isJsonExportName(name: string): boolean {
  return name.toLowerCase().endsWith(JSON_EXPORT_EXTENSION);
}

/**
 * Shown above the pickers, beside the invitation's "notes, exports, documents":
 * which exports come in as a single file, and that the archive still does.
 */
export const SEED_JSON_EXPORT_NOTE =
  'A ChatGPT, Claude or Discord conversation export can come in as its .json file, or as ' +
  'the .zip it arrived in. A large one is opened on this device and goes over in parts.';

/**
 * The outcomes a `.json` row words differently, keyed like
 * {@link SEED_STATUS_LINES}. Every other outcome reads as it does for any file.
 */
export const SEED_JSON_STATUS_LINES: Readonly<Partial<Record<SeedItemStatus, string>>> = {
  // Sent, and turned away for what it holds: a `package.json`, a plugin's
  // data, an export with no conversations in it. Worded to stay true of a
  // server that reads no loose export at all yet, which answers the same way
  // for every `.json`; the `.zip` goes over in both cases.
  unsupported_source:
    'Skipped · this .json is not a conversation export your Corpus reads, so nothing was ' +
    "stored. If it came from ChatGPT, Claude or Discord, send the export's .zip instead.",
  // Past the app's own ceiling and not regrouped into parts on the way in, so
  // it is not one big list of conversations or messages (#3797). The archive
  // it came in is opened on device and is the way it does go.
  too_large:
    `Skipped · larger than ${MAX_SEED_DOCUMENT_LABEL}, the largest single file this app ` +
    "sends, so it was never sent. If it is a conversation export, send the export's .zip " +
    'instead.',
  // The managed request ceiling (#3051), checked on the server before the
  // document left it. Splitting a `.json` by hand would break it, so the
  // archive, which is opened on device, is the remedy offered.
  managed_too_large:
    'Too large for where your Corpus is kept, so nothing was stored. It takes single files ' +
    `up to about ${MANAGED_SEED_DOCUMENT_LABEL}; if this is a conversation export, send the ` +
    "export's .zip instead.",
};

/**
 * The line beneath one document's name: the `.json` wording where there is
 * one, and otherwise the line every file with that outcome gets.
 */
export function seedStatusLine(item: Pick<SeedItem, 'name' | 'status'>): string {
  const jsonLine = isJsonExportName(item.name) ? SEED_JSON_STATUS_LINES[item.status] : undefined;
  return jsonLine ?? SEED_STATUS_LINES[item.status];
}
