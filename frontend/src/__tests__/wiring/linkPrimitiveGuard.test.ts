import * as fs from 'fs';
import * as path from 'path';

import { describe, expect, it } from '@jest/globals';
import * as ts from 'typescript';

/**
 * The link role has one source: `components/AppLink.tsx` (#3477).
 *
 * On the web, react-native-web gives an element with the link role a tab stop
 * and leaves Enter to the browser, which follows only a real `<a href>`. A
 * `TouchableOpacity accessibilityRole="link"` written by hand therefore takes
 * focus and then ignores the key, and no native-side test can see it. `AppLink`
 * and `InlineLink` carry both halves, so any `accessibilityRole` or `role` that
 * can be `'link'` is flagged elsewhere: as a JSX prop, in a props object, or as
 * one arm of a conditional. A role kept in a variable is out of a per-file
 * scan's reach and is left to review.
 */

const SRC = path.resolve(__dirname, '..', '..');
const IGNORED_DIRS = new Set(['__tests__', '__mocks__', 'node_modules']);
const ROLE_PROPS = new Set(['accessibilityRole', 'role']);
const LINK_ROLE = 'link';
/**
 * The primitive itself, and the links a writer puts in an entry: those are
 * already real anchors, and allow the `http:` the app's own links refuse.
 */
const LINK_SOURCES = [
  path.join('components', 'AppLink.tsx'),
  path.join('features', 'Journal', 'entryLink.ts'),
];

const isSourceFile = (name: string): boolean =>
  /\.tsx?$/u.test(name) && !/\.(test|spec)\.tsx?$/u.test(name);

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
      found.push(...walk(full));
    } else if (entry.isFile() && isSourceFile(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/** The value a role prop is given, or undefined when `node` sets no role. */
function roleValue(node: ts.Node, file: ts.SourceFile): ts.Node | undefined {
  if (!ts.isJsxAttribute(node) && !ts.isPropertyAssignment(node)) return undefined;
  const name = node.name.getText(file).replace(/['"]/gu, '');
  return ROLE_PROPS.has(name) ? node.initializer : undefined;
}

function canBeLink(value: ts.Node): boolean {
  if (ts.isStringLiteralLike(value)) return value.text === LINK_ROLE;
  return ts.forEachChild(value, (child) => canBeLink(child) || undefined) ?? false;
}

/** The line of every hand-written link role in `source`. */
export function findHandWrittenLinks(fileName: string, source: string): number[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX,
  );
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    const value = roleValue(node, file);
    if (value !== undefined && canBeLink(value)) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

const scan = (source: string): number[] => findHandWrittenLinks('fixture.tsx', source);

describe('findHandWrittenLinks', () => {
  it('flags the role on any element, however the prop is written', () => {
    const source = [
      '<TouchableOpacity accessibilityRole="link" />;',
      `<Pressable`,
      `  onPress={() => go()}`,
      `  accessibilityRole={'link'}`,
      `/>;`,
      '<Text role="link" />;',
    ].join('\n');
    expect(scan(source)).toEqual([1, 4, 6]);
  });

  it('flags one arm of a conditional and a props object to spread', () => {
    const source = [
      `<Pressable accessibilityRole={url ? 'link' : 'button'} />;`,
      `const props = { accessibilityRole: 'link' };`,
      `const quoted = { 'accessibilityRole': 'link' as const };`,
    ].join('\n');
    expect(scan(source)).toEqual([1, 2, 3]);
  });

  it('leaves other roles, the primitive, and the word itself alone', () => {
    const source = [
      '<Button accessibilityRole="button" />;',
      '<AppLink onPress={back} />;',
      '<InlineLink onPress={open}>x</InlineLink>;',
      `const kind = 'link';`,
      `const format = { kind: 'link' };`,
    ].join('\n');
    expect(scan(source)).toEqual([]);
  });
});

describe('the app draws every link through the one primitive', () => {
  it('scans the app source, and both sanctioned files do set the role', () => {
    const files = walk(SRC);
    for (const source of LINK_SOURCES) {
      const file = path.join(SRC, source);
      expect(files).toContain(file);
      expect(findHandWrittenLinks(file, fs.readFileSync(file, 'utf-8'))).not.toEqual([]);
    }
  });

  it('finds no hand-written link role anywhere else in src', () => {
    const offenders = walk(SRC)
      .filter((file) => !LINK_SOURCES.includes(path.relative(SRC, file)))
      .flatMap((file) =>
        findHandWrittenLinks(file, fs.readFileSync(file, 'utf-8')).map(
          (line) => `${path.relative(SRC, file)}:${line}`,
        ),
      );
    expect(offenders).toEqual([]);
  });
});
