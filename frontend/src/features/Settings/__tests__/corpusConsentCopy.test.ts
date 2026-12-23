/* eslint-env jest */
/* global describe, test, expect */
import * as fs from 'fs';
import * as path from 'path';

import {
  CORPUS_CONSENT_CONSEQUENCE_SENDING,
  CORPUS_CONSENT_COPY_ENTRIES,
  CORPUS_CONSENT_GAIN,
  CORPUS_CONSENT_LEAD,
  CORPUS_INVITATION_NEVER_LABEL,
  CORPUS_INVITATION_NOT_NOW_LABEL,
  CORPUS_INVITATION_OPEN_LABEL,
  CORPUS_INVITATION_REACH,
  CORPUS_SOURCE_COPY,
  SOURCES_ADEPTHOOD_SORTS,
  consentStatusLine,
  sourceCopy,
} from '../corpusConsentCopy';
import { HIGHER_SELF_GAIN } from '../higherSelfCopy';

import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';
import { backendPythonFiles, readBackendSource } from '@/testing/backendSource';

/**
 * What the consent screen is allowed to say, held to what the code does.
 *
 * A consent screen is the one surface where a sentence that has drifted from
 * the implementation is not a typo but a false statement about somebody's
 * writing. So the promises are read back out of the backend that keeps them:
 * the default is off because a Python constant says so, and only the sources
 * something actually sorts are offered as a decision.
 *
 * The reads go through `@/testing/backendSource`, which is what makes backend
 * CI run this file on the change that would break it -- a source gaining its
 * first writer is a backend-only diff, and this test going red only afterwards
 * is how it once turned `main` red.
 */

const CONSENT_SERVICE = ['src', 'services', 'corpus_consent.py'];
const SOURCE_ENUM_MODULE = path.join('models', 'corpus_fragment.py');

const DEFAULT_CONSTANT = /^CONSENT_GRANTED_BY_DEFAULT:\s*Final\[bool]\s*=\s*(True|False)$/m;
const NAMED_SOURCE = /CorpusSource\.([A-Z_]+)/g;

/**
 * The sources some backend module names when it writes a fragment.
 *
 * The enum's own module is skipped: declaring a member is not collecting
 * anything under it, and counting the declaration would make every source look
 * live the moment it was named.
 */
function sourcesWithAWriter(): string[] {
  const named = new Set<string>();
  for (const file of backendPythonFiles('src')) {
    if (file.endsWith(SOURCE_ENUM_MODULE)) continue;
    for (const match of fs.readFileSync(file, 'utf-8').matchAll(NAMED_SOURCE)) {
      named.add(String(match[1]).toLowerCase());
    }
  }
  return [...named].sort();
}

function servedSources(): string[] {
  const schema = JSON.parse(readBackendSource('openapi.json')) as {
    components: { schemas: Record<string, { enum?: string[] }> };
  };
  return schema.components.schemas['CorpusSource']?.enum ?? [];
}

describe('the corpus-consent copy, against what the backend actually does', () => {
  test('says the corpus is off until it is turned on because the server has it off', () => {
    const match = DEFAULT_CONSTANT.exec(readBackendSource(...CONSENT_SERVICE));

    expect(match?.[1]).toBe('False');
  });

  test('offers a decision only about the sources something writes fragments for', () => {
    expect([...SOURCES_ADEPTHOOD_SORTS].sort()).toEqual(sourcesWithAWriter());
  });

  test('has copy for every source the API serves, so no row shows a raw token', () => {
    for (const source of servedSources()) {
      expect(Object.keys(CORPUS_SOURCE_COPY)).toContain(source);
    }
  });

  test('says where a brought-in document goes, and that it has nowhere to go without one', () => {
    // #3016: a document goes to the account's vault or nowhere, so the switch
    // for documents is described as what it does today rather than as a way in.
    const { description } = sourceCopy('upload');

    expect(description).toMatch(/Corpus/u);
    expect(description).toMatch(/nowhere to go/u);
    expect(ranksOrShames(description)).toBe(false);
  });

  test('names an unknown source rather than rendering nothing for it', () => {
    const copy = sourceCopy('something-new');

    expect(copy.label.length).toBeGreaterThan(0);
    expect(copy.description.length).toBeGreaterThan(0);
  });
});

describe('the corpus-consent copy, as an invitation', () => {
  test('exposes its lines to sweep', () => {
    expect(CORPUS_CONSENT_COPY_ENTRIES.length).toBeGreaterThan(0);
  });

  test('no line ranks, shames, or pressures the reader into agreeing', () => {
    for (const entry of CORPUS_CONSENT_COPY_ENTRIES) {
      expect(ranksOrShames(entry)).toBe(false);
    }
  });

  test('no line claims a protection this repository has not built', () => {
    for (const entry of CORPUS_CONSENT_COPY_ENTRIES) {
      expect(entry).not.toMatch(/anonym/i);
      expect(entry).not.toMatch(/encrypt/i);
      expect(entry).not.toMatch(/\bprivate\b/i);
    }
  });

  test('says both consequences of agreeing before anything is agreed to', () => {
    const said = CORPUS_CONSENT_COPY_ENTRIES.join(' ');

    expect(said).toMatch(/only where your Corpus is kept/i);
    expect(said).toMatch(/deletes/i);
  });

  test('promises no sending that cannot happen for a writer with no storage for their Corpus (#4002)', () => {
    // ADR 0009 phase (a): the app's own classifier is never given a key, so a
    // writer with no Corpus has nothing sent anywhere to be sorted.
    // test_byok_only_cloud.py pins that; this copy must not say otherwise.
    for (const line of [CORPUS_CONSENT_LEAD, CORPUS_CONSENT_CONSEQUENCE_SENDING]) {
      expect(line).not.toMatch(/AI service that sorts|language-model provider/i);
    }
    expect(CORPUS_CONSENT_CONSEQUENCE_SENDING).toMatch(
      /Without storage for your Corpus[^.]*sends nothing/u,
    );
    expect(CORPUS_CONSENT_CONSEQUENCE_SENDING).toMatch(
      /With storage, each entry you finish is sorted/u,
    );
  });

  test('sweeps every line the Resonance-moment invitation adds (#2407)', () => {
    // The invitation reuses the consent lead and the sending consequence, and
    // adds its own reach sentence and three labels. Each new string is in the
    // sweep, so the rank/shame and unbuilt-protection rules above read them.
    for (const line of [
      CORPUS_INVITATION_REACH,
      CORPUS_INVITATION_OPEN_LABEL,
      CORPUS_INVITATION_NOT_NOW_LABEL,
      CORPUS_INVITATION_NEVER_LABEL,
    ]) {
      expect(CORPUS_CONSENT_COPY_ENTRIES).toContain(line);
    }
  });

  test('the reach sentence says the grant sweeps what was already written', () => {
    // A grant sends a Corpus the entries it does not have yet
    // (services/corpus_sort_run.py); an invitation that omitted that would be
    // vague about egress in exactly the way the issue forbids. Without a
    // Corpus a grant sends nothing (#4002), and the sentence says so.
    expect(CORPUS_INVITATION_REACH).toMatch(/already written/i);
    expect(CORPUS_INVITATION_REACH).toMatch(/intimate/i);
    expect(CORPUS_INVITATION_REACH).toMatch(/Without storage, nothing is sent/u);
  });
});

describe('consentStatusLine', () => {
  test('separates a question never asked from an answer of no', () => {
    const unasked = consentStatusLine({ source: 'journal', granted: false, decided_at: null });
    const declined = consentStatusLine({
      source: 'journal',
      granted: false,
      decided_at: '2026-08-18T09:00:00Z',
    });

    expect(unasked).not.toBe(declined);
    expect(declined).toMatch(/2026/);
  });

  test('dates a decision to agree', () => {
    const line = consentStatusLine({
      source: 'journal',
      granted: true,
      decided_at: '2026-08-18T09:00:00Z',
    });

    expect(line).toMatch(/2026/);
    expect(line).toMatch(/^On\b/);
  });

  test('says the plain state when a decision carries no date', () => {
    const line = consentStatusLine({ source: 'journal', granted: true, decided_at: null });

    expect(line).toMatch(/^On\b/);
    expect(line).not.toMatch(/Invalid/i);
  });
});

describe('the corpus-consent copy, on what saying yes gives (#3003)', () => {
  test('the gain is the shared Higher Self sentence, word for word', () => {
    expect(CORPUS_CONSENT_GAIN).toBe(HIGHER_SELF_GAIN);
  });

  test('the gain is swept, directly after the lead it sits beside', () => {
    const lead = CORPUS_CONSENT_COPY_ENTRIES.indexOf(CORPUS_CONSENT_LEAD);

    expect(lead).toBeGreaterThanOrEqual(0);
    expect(CORPUS_CONSENT_COPY_ENTRIES[lead + 1]).toBe(CORPUS_CONSENT_GAIN);
  });

  test('the lead still names the recent-entries floor and the complete answer', () => {
    expect(CORPUS_CONSENT_LEAD).toMatch(/reflections read your recent entries instead/u);
    expect(CORPUS_CONSENT_LEAD).toMatch(/complete answer/u);
  });
});
