import * as fs from 'fs';
import * as path from 'path';

import { describe, expect, it } from '@jest/globals';

/**
 * A browser spec runs in plain Node, outside the bundler. A source module it
 * imports for its copy or constants is therefore loaded by Node too, and an
 * icon library there pulls in react-native-svg's untranspiled source, which
 * Node cannot parse: every spec then fails at collection, before a test runs
 * (PR #3840, where ``welcomeContent.ts`` briefly carried its pillars' icons).
 *
 * This reads only each module's own imports. A module that reaches an icon
 * library through another file is caught by the browser lane itself.
 */

const FRONTEND = path.resolve(__dirname, '..', '..', '..');
const E2E = path.join(FRONTEND, 'e2e');
/** Packages whose Node entry loads source Node cannot parse. */
const BUNDLER_ONLY = ['lucide-react-native', 'react-native-svg'];
const SRC_IMPORT = /from '(\.\.\/src\/[^']+)'/gu;
const EXTENSIONS = ['.ts', '.tsx', '/index.ts', '/index.tsx'];

/** The source file a spec's ``../src/...`` specifier names. */
function resolveSource(specifier: string): string {
  const base = path.resolve(E2E, specifier);
  const found = EXTENSIONS.map((extension) => base + extension).find((file) => fs.existsSync(file));
  if (found === undefined) throw new Error(`cannot resolve ${specifier}`);
  return found;
}

/** Every source module any spec under ``e2e/`` imports. */
function specSourceImports(): string[] {
  const files = new Set<string>();
  for (const name of fs.readdirSync(E2E)) {
    if (!name.endsWith('.ts')) continue;
    const text = fs.readFileSync(path.join(E2E, name), 'utf8');
    for (const match of text.matchAll(SRC_IMPORT)) files.add(resolveSource(match[1] as string));
  }
  return [...files].sort();
}

/** Whether ``text`` imports ``pkg`` for its value (a type-only import is erased). */
function importsValueFrom(text: string, pkg: string): boolean {
  const statement = new RegExp(`import\\s+(?!type\\b)[^;]*?from '${pkg}'`, 'u');
  return statement.test(text);
}

describe('source modules a browser spec imports', () => {
  const modules = specSourceImports();

  it('finds the modules the specs import (non-vacuity)', () => {
    expect(modules.map((file) => path.relative(FRONTEND, file))).toContain(
      path.join('src', 'features', 'Welcome', 'welcomeContent.ts'),
    );
  });

  it('import no bundler-only icon package, which Node cannot load', () => {
    const offenders = modules.flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return BUNDLER_ONLY.filter((pkg) => importsValueFrom(text, pkg)).map(
        (pkg) => `${path.relative(FRONTEND, file)} imports ${pkg}`,
      );
    });
    expect(offenders).toEqual([]);
  });

  it('recognises a value import and ignores a type-only one', () => {
    expect(
      importsValueFrom("import { X } from 'lucide-react-native';", 'lucide-react-native'),
    ).toBe(true);
    expect(
      importsValueFrom(
        "import {\n  X,\n  type LucideIcon,\n} from 'lucide-react-native';",
        'lucide-react-native',
      ),
    ).toBe(true);
    expect(
      importsValueFrom(
        "import type { LucideIcon } from 'lucide-react-native';",
        'lucide-react-native',
      ),
    ).toBe(false);
  });
});
