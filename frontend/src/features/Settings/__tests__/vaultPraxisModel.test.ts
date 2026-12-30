/**
 * Your Corpus's Praxis pages (#3908): grouped by cadence in Creek's order, and
 * a page is keyword-made the moment either of its two judgments is.
 */
import { describe, expect, it } from '@jest/globals';

import {
  PRAXIS_KEYWORD_LABEL,
  praxisCadenceLabel,
  praxisKindLabel,
  praxisMetaLine,
  praxisSummaryLine,
  VAULT_PRAXIS_HEADING,
} from '../vaultPraxisCopy';
import { groupPraxisByCadence, isKeywordMade } from '../vaultPraxisModel';

import type { VaultPraxisPage } from '@/api';

function page(overrides: Partial<VaultPraxisPage> = {}): VaultPraxisPage {
  return {
    praxis_id: 'praxis-frag-abc',
    cadence: 'Daily',
    praxis_type: 'habit',
    status: 'proposed',
    title: 'A morning sit',
    excerpt: 'Ten minutes, before the phone.',
    sources: [],
    derivation: { potential: 'model', cadence: 'model' },
    ...overrides,
  };
}

describe('groupPraxisByCadence', () => {
  it('groups in Creek order, keeps each group in listing order, and drops empty cadences', () => {
    const a = page({ praxis_id: 'a', cadence: 'Situational' });
    const b = page({ praxis_id: 'b', cadence: 'Daily' });
    const c = page({ praxis_id: 'c', cadence: 'Daily' });

    const groups = groupPraxisByCadence([a, b, c]);

    expect(groups.map((group) => group.cadence)).toEqual(['Daily', 'Situational']);
    expect(groups[0]?.pages.map((p) => p.praxis_id)).toEqual(['b', 'c']);
    expect(groups[1]?.pages.map((p) => p.praxis_id)).toEqual(['a']);
  });

  it('is empty for no pages', () => {
    expect(groupPraxisByCadence([])).toEqual([]);
  });
});

describe('isKeywordMade', () => {
  const cases: [VaultPraxisPage['derivation'], boolean][] = [
    [{ potential: 'model', cadence: 'model' }, false],
    [{ potential: 'keyword', cadence: 'model' }, true],
    [{ potential: 'model', cadence: 'keyword' }, true],
    [{ potential: 'keyword', cadence: 'keyword' }, true],
  ];
  it.each(cases)('%j -> %s', (derivation, expected) => {
    expect(isKeywordMade(page({ derivation }))).toBe(expected);
  });
});

describe('praxis copy', () => {
  it('names the section after your Corpus, never the vault or Creek', () => {
    expect(VAULT_PRAXIS_HEADING).toBe('Praxis in your Corpus');
    for (const words of [VAULT_PRAXIS_HEADING, PRAXIS_KEYWORD_LABEL]) {
      expect(words).not.toMatch(/creek|vault/i);
    }
  });

  it.each([
    [0, 0, 'No praxis pages yet. They fill as practices surface in your writing.'],
    [1, 0, '1 page'],
    [3, 0, '3 pages'],
    [3, 1, '3 pages · 1 found by keyword matching, not by the model'],
    [2, 2, '2 pages · all found by keyword matching, not by the model'],
  ])('summarises %i pages with %i keyword-made', (total, keyword, expected) => {
    expect(praxisSummaryLine(total, keyword)).toBe(expected);
  });

  it('words each kind and cadence, and puts them on one meta line', () => {
    expect(praxisKindLabel('commitment')).toBe('Commitment');
    expect(praxisCadenceLabel('Situational')).toBe('Situational');
    expect(praxisMetaLine(page({ praxis_type: 'insight', status: 'active' }))).toBe(
      'Insight · Active',
    );
  });

  it('labels keyword work plainly', () => {
    expect(PRAXIS_KEYWORD_LABEL).toBe('Found by keyword matching, not by the model');
  });
});
