/**
 * What choosing a privacy level file by file says out loud.
 *
 * The level chosen for everything stays the ordinary way. These words offer the
 * other one: a level for a single file, before anything is sent.
 */

/** The switch that holds chosen files back so each can be given a level. */
export const SEED_PER_FILE_LABEL = 'Let me set the level file by file';

export const SEED_PER_FILE_HINT =
  'Files you choose wait here first. Any you leave alone go at the level above.';

/** Said under a file marked Intimate, before it goes: it will not be added. */
export const SEED_FILE_INTIMATE_NOTE = "Intimate files aren't added to your Corpus.";

/** What a screen reader calls the button that opens one file's choices. */
export function seedFileLevelLabel(name: string, level: string): string {
  return `${level} privacy for ${name}. Change it`;
}

/** What a screen reader calls one file's choices, once they are open. */
export function seedFilePrivacyLabel(name: string): string {
  return `Privacy for ${name}`;
}
