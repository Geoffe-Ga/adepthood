/**
 * Run the browser lane, or one evenly timed share of it.
 *
 *   node e2e/browserShards.js --config playwright.config.ts [--shard=2/4] [...]
 *
 * Playwright's own `--shard` cuts the file list into runs of equal test COUNT,
 * so the slow upload and vault specs, which sort last, all landed in the last
 * shard and it took half as long again as the others. This deals whole files out by the
 * seconds each one took (`browserSpecSeconds.json`), slowest first, always to
 * the shard with the least so far. A spec with no recorded time counts as the
 * median one: the file only steers the balance, never what runs.
 */
const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

const SPEC_SUFFIX = '.browser.e2e.test.ts';
const SHARD_FLAG = /^--shard=(\d+)\/(\d+)$/;

/**
 * Deal every spec to exactly one of `total` shards.
 *
 * @param {readonly string[]} specs
 * @param {Readonly<Record<string, number>>} seconds
 * @param {number} total
 * @returns {string[][]}
 */
function planShards(specs, seconds, total) {
  const known = Object.values(seconds).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)] ?? 1;
  const cost = (/** @type {string} */ spec) => seconds[spec] ?? median;
  // Ties break on the name, so every runner works out the same plan.
  const slowestFirst = [...specs].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1));
  const shards = Array.from({ length: total }, () => ({
    load: 0,
    specs: /** @type {string[]} */ ([]),
  }));
  for (const spec of slowestFirst) {
    const lightest = shards.reduce((least, shard) => (shard.load < least.load ? shard : least));
    lightest.load += cost(spec);
    lightest.specs.push(spec);
  }
  return shards.map((shard) => shard.specs.sort());
}

/** Every spec Playwright's `testMatch` finds: they all sit directly in `e2e/`. */
function browserSpecs() {
  return readdirSync(__dirname).filter((name) => name.endsWith(SPEC_SUFFIX));
}

/**
 * Read `--shard=i/n`, refusing anything that would not name one real shard.
 *
 * @param {readonly string[]} flags
 * @returns {{ shard: number, total: number }}
 */
function parseShard(flags) {
  const match = SHARD_FLAG.exec(flags.join(' '));
  const shard = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!(shard >= 1 && shard <= total)) {
    throw new Error(`expected one --shard=i/n with 1 <= i <= n, got ${flags.join(' ')}`);
  }
  return { shard, total };
}

/**
 * Playwright's arguments for ours: `--shard=i/n` becomes that shard's files.
 *
 * @param {readonly string[]} args
 * @param {readonly string[]} specs
 * @param {Readonly<Record<string, number>>} seconds
 * @returns {string[]}
 */
function playwrightArgs(args, specs, seconds) {
  const flags = args.filter((arg) => arg.startsWith('--shard'));
  if (flags.length === 0) return [...args];
  const { shard, total } = parseShard(flags);
  const mine = planShards(specs, seconds, total)[shard - 1] ?? [];
  // With no filter Playwright runs every spec, which would hide the mistake.
  if (mine.length === 0) throw new Error(`shard ${shard}/${total} has no spec to run`);
  // File filters are regular expressions matched against the whole path; the
  // slash keeps `a.browser...` from also selecting `data-a.browser...`.
  const filters = mine.map((spec) => `/e2e/${spec.replaceAll('.', '\\.')}$`);
  return [...args.filter((arg) => !arg.startsWith('--shard')), ...filters];
}

function main() {
  const args = playwrightArgs(
    process.argv.slice(2),
    browserSpecs(),
    require('./browserSpecSeconds.json'),
  );
  const cli = join(__dirname, '..', 'node_modules', '@playwright', 'test', 'cli.js');
  const run = spawnSync(process.execPath, [cli, 'test', ...args], { stdio: 'inherit' });
  if (run.error) throw run.error;
  // A run killed by a signal has no exit code, and must not read as a pass.
  process.exitCode = run.status ?? 1;
}

module.exports = { browserSpecs, planShards, playwrightArgs };

if (require.main === module) main();
