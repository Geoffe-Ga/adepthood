/* eslint-env jest */
/* global describe, test, expect */
import { SEED_EMPTY_INVITATION } from '@/features/Seed/seedCopy';
import {
  CORPUS_DESIGN_CEILING_PASSAGES,
  passagesOfCeilingLine,
} from '@/features/Settings/vaultDashboardCopy';
import { corpusPassageCount } from '@/features/Settings/vaultDashboardModel';
import { folder, SHAPE_FOLDERS } from '@/testing/vaultPipelineFixtures';

/**
 * The size a managed vault is built for, said where a writer can see how full
 * theirs is and where they bring more in (#3890; ADR 0011's 50,000-fragment
 * envelope, owner decision 2026-11-30).
 */

describe('the Corpus design ceiling (#3890)', () => {
  test('is the 50,000 passages ADR 0011 sets for a managed vault', () => {
    expect(CORPUS_DESIGN_CEILING_PASSAGES).toBe(50_000);
  });

  test('says the whole-Corpus count beside the ceiling, as "about"', () => {
    expect(passagesOfCeilingLine(12_886)).toBe('12,886 of about 50,000 passages');
    expect(passagesOfCeilingLine(0)).toBe('0 of about 50,000 passages');
    expect(passagesOfCeilingLine(61_000)).toBe('61,000 of about 50,000 passages');
  });

  test('counts every passage under the fragments shelf, at every depth, and nothing else', () => {
    const folders = [
      folder('01-Fragments', null, { count: 6 }),
      folder('01-Fragments/Notes', 'ingest', { count: 40 }),
      folder('01-Fragments/Writing/Substack', 'ingest', { count: 12_840 }),
      folder('01-Fragments-Old', null, { count: 999 }),
      folder('03-Eddies', 'link.eddies', { count: 9 }),
      folder('10-Liminal/Compost', 'generate.compost', { count: 3 }),
    ];
    expect(corpusPassageCount(folders)).toBe(12_886);
    expect(corpusPassageCount(SHAPE_FOLDERS)).toBe(212);
    expect(corpusPassageCount([])).toBe(0);
  });

  test("Seed's invitation says what a managed vault is built for, and that a big import takes time", () => {
    expect(SEED_EMPTY_INVITATION).toBe(
      'Whatever you have already written elsewhere can live here too — notes, exports, ' +
        'documents, a folder of markdown. Bring as much or as little as you like. Managed ' +
        'storage is built for up to about 50,000 passages, and a very large import may take ' +
        'more than one night to sort.',
    );
  });
});
