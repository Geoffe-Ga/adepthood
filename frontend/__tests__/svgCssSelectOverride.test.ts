import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from '@jest/globals';
import { parse } from 'react-native-svg';
import type { XmlAST } from 'react-native-svg';
import { inlineStyles } from 'react-native-svg/css';

/**
 * GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr affect domutils <=4.0.2 and are
 * fixed only in 4.1.0; the 3.x line that css-select 5 pins never got a fix.
 * The package.json override moves react-native-svg onto css-select 7, whose
 * `domutils ^4.0.2` range resolves to the patched release. Both are ESM-only,
 * so these guards prove react-native-svg's own css-select caller still loads
 * and matches selectors under them, and that the lockfile keeps every copy of
 * the advised packages at a patched release.
 */
const STYLED_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">
  <style>.ember { fill: #c2410c; } rect + circle { stroke: #1f2937; }</style>
  <rect class="ember" width="4" height="4" />
  <circle cx="7" cy="7" r="2" />
</svg>`;

/** First release of each package carrying the advisory fix. */
const PATCHED_RELEASES: Record<string, readonly number[]> = {
  domutils: [4, 1, 0], // GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr
  'es-toolkit': [1, 53, 1], // GHSA-mc5p-3gj7-h877
};

const LOCKFILE = resolve(__dirname, '..', 'package-lock.json');

/** Read the inlined style inside the middleware: `parse` then rewrites the tree into elements. */
function styleOf(tag: string): unknown {
  let style: unknown;
  parse(STYLED_SVG, (ast) => {
    const styled = inlineStyles(ast);
    const match = styled.children.find(
      (child): child is XmlAST => typeof child === 'object' && child.tag === tag,
    );
    style = match?.props.style;
    return styled;
  });
  return style;
}

function atLeast(version: string, floor: readonly number[]): boolean {
  const parts = version.split('.').map(Number);
  for (const [index, minimum] of floor.entries()) {
    const part = parts[index] ?? 0;
    if (part !== minimum) {
      return part > minimum;
    }
  }
  return true;
}

function lockedVersions(pkg: string): string[] {
  const lock = JSON.parse(readFileSync(LOCKFILE, 'utf8')) as {
    packages: Record<string, { version?: string }>;
  };
  return Object.entries(lock.packages)
    .filter(([path]) => path === `node_modules/${pkg}` || path.endsWith(`/node_modules/${pkg}`))
    .map(([, entry]) => entry.version ?? '');
}

describe('react-native-svg on the patched css-select / domutils override', () => {
  it('inlines a <style> class rule through css-select', () => {
    expect(styleOf('rect')).toEqual({ fill: '#c2410c' });
  });

  it('matches a combinator selector, which walks the adapter', () => {
    expect(styleOf('circle')).toEqual({ stroke: '#1f2937' });
  });

  it.each(Object.entries(PATCHED_RELEASES))(
    'locks every copy of %s at a patched release',
    (pkg, floor) => {
      const versions = lockedVersions(pkg);
      expect(versions.length).toBeGreaterThan(0);
      expect(versions.filter((version) => !atLeast(version, floor))).toEqual([]);
    },
  );
});
