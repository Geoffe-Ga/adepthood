import * as fs from 'fs';
import * as path from 'path';

import { describe, expect, it } from '@jest/globals';
import * as ts from 'typescript';

/**
 * Every sentence the app ships about privacy is written down in
 * `docs/legal/privacy-copy-inventory.json`, beside the promise it makes and the
 * tests that hold it (#3057).
 *
 * A sentence that is new, or that changed, fails here until somebody says in the
 * inventory which promise it makes, or that it makes none. A row whose sentence
 * is gone fails too, so the list never claims more than the app says. The
 * evidence itself is checked by
 * `backend/tests/scripts/test_privacy_copy_inventory.py`.
 *
 * The source is parsed rather than searched, so comments and identifiers do not
 * count, and a sentence built from several pieces reads as one. A value filled
 * in at run time reads as `{…}`.
 */

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const SRC = path.join(REPO, 'frontend', 'src');
const INVENTORY = path.join(REPO, 'docs', 'legal', 'privacy-copy-inventory.json');
const UNSHIPPED_DIRS = new Set(['__tests__', '__mocks__', 'testing']);
const FILLED_IN = '{…}';

/** The words that make a sentence one about privacy. */
const PRIVACY_WORDS = new RegExp(
  '\\b(?:intimate|encrypt(?:ed|ion)?|private(?:ly)?|sealed|never (?:goes?|leaves?|receives?)' +
    '|stay(?:s|ed)? on this device|who can read|technically read|can read (?:what|your))\\b' +
    '|no one else',
  'iu',
);

interface CopyRow {
  file: string;
  text: string;
}

/** Text joined with `+`, with whatever is not text read as filled in. */
function joinedText(node: ts.BinaryExpression): string | null {
  if (node.operatorToken.kind !== ts.SyntaxKind.PlusToken) return null;
  const parts = [textOf(node.left), textOf(node.right)];
  if (parts.every((part) => part === null)) return null;
  return parts.map((part) => part ?? FILLED_IN).join('');
}

/** What a person reads where `node` is shown, or null when the node is not text. */
function textOf(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return textOf(node.expression);
  if (ts.isBinaryExpression(node)) return joinedText(node);
  if (!ts.isTemplateExpression(node)) return null;
  return node.templateSpans.reduce(
    (text, span) => text + FILLED_IN + span.literal.text,
    node.head.text,
  );
}

/** Whether `text` is a sentence about privacy, rather than a one-word label or a token. */
const isPrivacyCopy = (text: string): boolean => text.includes(' ') && PRIVACY_WORDS.test(text);

/** Every privacy sentence in one source file, unwrapped, each once. */
export function privacyCopyIn(fileName: string, source: string): string[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isLiteralTypeNode(node)) return;
    const text = textOf(node);
    if (text === null) {
      ts.forEachChild(node, visit);
      return;
    }
    const read = text.replace(/\s+/gu, ' ').trim();
    if (isPrivacyCopy(read)) found.add(read);
  };
  visit(file);
  return [...found];
}

function shippedFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return UNSHIPPED_DIRS.has(entry.name) ? [] : shippedFiles(full);
    return /\.tsx?$/u.test(entry.name) && !entry.name.includes('.test.') ? [full] : [];
  });
}

const keyOf = ({ file, text }: CopyRow): string => `${file}: ${text}`;

const shipped = (): string[] =>
  shippedFiles(SRC).flatMap((full) =>
    privacyCopyIn(full, fs.readFileSync(full, 'utf-8')).map((text) =>
      keyOf({ file: path.relative(REPO, full).split(path.sep).join('/'), text }),
    ),
  );

const listed = (): string[] =>
  (JSON.parse(fs.readFileSync(INVENTORY, 'utf-8')) as { copy: CopyRow[] }).copy.map(keyOf);

describe('the privacy copy inventory (#3057)', () => {
  const onScreen = new Set(shipped());
  const rows = listed();

  it('lists every privacy sentence the app ships, word for word', () => {
    expect([...onScreen].filter((sentence) => !rows.includes(sentence))).toEqual([]);
  });

  it('lists nothing the app no longer says, and nothing twice', () => {
    expect(rows.filter((sentence) => !onScreen.has(sentence))).toEqual([]);
    expect(new Set(rows).size).toBe(rows.length);
  });
});

describe('what counts as a privacy sentence', () => {
  it.each([
    ['a constant', "export const A = 'Intimate pages stay here.';", 'Intimate pages stay here.'],
    [
      'pieces joined together',
      "const a = 'Nobody but you: ' + 'it is encrypted.';",
      'Nobody but you: it is encrypted.',
    ],
    [
      'a value filled in',
      'const a = `${name} never leaves this place`;',
      '{…} never leaves this place',
    ],
    ['text on a screen', 'const a = <Text>Your private\n  journal</Text>;', 'Your private journal'],
  ])('finds %s', (_name, source, expected) => {
    expect(privacyCopyIn('Example.tsx', source)).toEqual([expected]);
  });

  it('leaves comments, names, one-word labels and other sentences alone', () => {
    const source = `
      import { x } from './private notes';
      // Intimate pages never leave.
      const intimateNotice = 'intimate';
      const other = 'Your streak is safe.';
      type Tier = 'very private';
    `;
    expect(privacyCopyIn('example.ts', source)).toEqual([]);
  });
});
