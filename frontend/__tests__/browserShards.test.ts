import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { describe, expect, it, jest } from '@jest/globals';

import seconds from '../e2e/browserSpecSeconds.json';

/**
 * How the browser lane is dealt out between CI runners. A spec left out of
 * every shard would never run again and nothing would go red, so the plan is
 * checked against the real folder, not only against made-up names.
 */

type Seconds = Readonly<Record<string, number>>;

const { browserSpecs, planShards, playwrightArgs } = jest.requireActual<{
  browserSpecs: () => string[];
  planShards: (specs: readonly string[], seconds: Seconds, total: number) => string[][];
  playwrightArgs: (args: readonly string[], specs: readonly string[], seconds: Seconds) => string[];
}>('../e2e/browserShards.js');

const SPEC = (name: string): string => `${name}.browser.e2e.test.ts`;
const FRONTEND = join(__dirname, '..');

describe('planShards', () => {
  it.each([1, 2, 4, 6, 8, 12])('runs every real spec exactly once across %i shards', (total) => {
    const specs = browserSpecs();
    const shards = planShards(specs, seconds, total);

    expect(specs.length).toBeGreaterThan(100);
    expect(shards).toHaveLength(total);
    expect(shards.flat().sort()).toEqual([...specs].sort());
  });

  it('gives a slow spec a shard of its own rather than an equal count of files', () => {
    const cost = { [SPEC('slow')]: 90, [SPEC('a')]: 30, [SPEC('b')]: 30, [SPEC('c')]: 30 };

    expect(planShards(Object.keys(cost), cost, 2)).toEqual([
      [SPEC('slow')],
      [SPEC('a'), SPEC('b'), SPEC('c')],
    ]);
  });

  it('works out the same plan whatever order the folder is read in', () => {
    const specs = browserSpecs();

    expect(planShards([...specs].reverse(), seconds, 4)).toEqual(planShards(specs, seconds, 4));
  });

  it('runs a spec nobody has timed yet, counting it as the median one', () => {
    const cost = { [SPEC('a')]: 10, [SPEC('b')]: 20, [SPEC('c')]: 90 };

    expect(planShards([...Object.keys(cost), SPEC('new')], cost, 2)).toEqual([
      [SPEC('c')],
      [SPEC('a'), SPEC('b'), SPEC('new')],
    ]);
  });
});

describe('playwrightArgs', () => {
  const specs = [SPEC('welcome'), SPEC('data-welcome')];
  const cost = { [SPEC('welcome')]: 2, [SPEC('data-welcome')]: 1 };

  it('passes a run without --shard through untouched', () => {
    expect(playwrightArgs(['--config', 'x.ts', 'welcome'], specs, cost)).toEqual([
      '--config',
      'x.ts',
      'welcome',
    ]);
  });

  it('swaps --shard for filters that match that shard alone', () => {
    const args = playwrightArgs(['--config', 'x.ts', '--shard=1/2'], specs, cost);

    expect(args.slice(0, 2)).toEqual(['--config', 'x.ts']);
    expect(args).toHaveLength(3);
    const filter = new RegExp(args[2] ?? '', 'u');
    expect(filter.test(`/repo/frontend/e2e/${SPEC('welcome')}`)).toBe(true);
    expect(filter.test(`/repo/frontend/e2e/${SPEC('data-welcome')}`)).toBe(false);
  });

  it.each([['--shard=0/2'], ['--shard=3/2'], ['--shard=2'], ['--shard'], ['--shard=1/2x']])(
    'refuses %s instead of running the wrong specs',
    (flag) => {
      expect(() => playwrightArgs([flag], specs, cost)).toThrow('expected one --shard=i/n');
    },
  );

  it('refuses two shards at once', () => {
    expect(() => playwrightArgs(['--shard=1/2', '--shard=2/2'], specs, cost)).toThrow(
      'expected one --shard=i/n',
    );
  });

  it('refuses a shard with nothing in it, which Playwright would read as every spec', () => {
    expect(() => playwrightArgs(['--shard=3/3'], specs, cost)).toThrow('has no spec to run');
  });
});

describe('the command itself', () => {
  it('fails when Playwright does', () => {
    const run = spawnSync(process.execPath, ['e2e/browserShards.js', '--config', 'missing.ts'], {
      cwd: FRONTEND,
      encoding: 'utf8',
    });

    expect(run.status).not.toBe(0);
  });
});
