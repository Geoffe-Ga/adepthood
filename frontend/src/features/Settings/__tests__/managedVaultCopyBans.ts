import * as fs from 'fs';
import * as path from 'path';

import * as ts from 'typescript';

/**
 * The words no managed-vault surface may say (#3890).
 *
 * The owner decided on 2026-11-30 that a managed vault keeps working
 * plaintext, so the people who run it can technically read it. Each of these
 * would tell a reader otherwise, negated or not: "not end-to-end encrypted"
 * still plants the idea, and the plain sentence says it better.
 */
export const MANAGED_VAULT_BANNED_PHRASES: readonly string[] = [
  'confidential',
  'enclave',
  'end-to-end',
  'end to end',
  'zero-knowledge',
  'zero knowledge',
  "can't read",
  'can’t read',
  'cannot read',
  'operator-blind',
  'operator blind',
];

/** The banned phrases ``text`` contains, case-insensitively. */
export function bannedPhrasesIn(text: string): string[] {
  const folded = text.toLowerCase();
  return MANAGED_VAULT_BANNED_PHRASES.filter((phrase) => folded.includes(phrase));
}

const SRC = path.resolve(__dirname, '..', '..', '..');

/**
 * Every source file that says something about who can read a managed vault,
 * relative to ``src``. A new managed-vault screen or copy module joins here.
 */
export const MANAGED_VAULT_SURFACES: readonly string[] = [
  'features/Settings/PrivateVaultActivationScreen.tsx',
  'features/Settings/VaultSettingsScreen.tsx',
  'features/Settings/vaultCopy.ts',
  'features/Settings/managedVaultAccessCopy.ts',
  'features/Settings/CorpusReadersList.tsx',
  'features/Settings/corpusReadersCopy.ts',
  'features/Settings/SupportAccessSection.tsx',
  'features/Settings/supportAccessCopy.ts',
  'features/Settings/VaultDashboardScreen.tsx',
  'features/Settings/vaultDashboardCopy.ts',
];

/**
 * The text a person can be shown from one source file: string literals,
 * template text and JSX text. Comments, identifiers and type names are not
 * copy, so an API field such as ``attested_confidential`` never trips the ban.
 */
export function shownStrings(relative: string): string[] {
  const file = path.join(SRC, relative);
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      found.push(node.text);
    } else if (ts.isJsxText(node)) {
      found.push(node.text.replace(/\s+/gu, ' ').trim());
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found.filter((text) => text.length > 0);
}
