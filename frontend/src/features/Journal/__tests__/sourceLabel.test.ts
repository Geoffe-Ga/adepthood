/* eslint-env jest */
import { describe, expect, it } from '@jest/globals';

import { SOURCE_LABEL_COPY, reportedIdentityCaption, sourceLabel } from '../sourceLabel';

describe('sourceLabel', () => {
  it.each([undefined, null, 'local', 'creek_vault ', 'CREEK_VAULT', 42, {}, [], true])(
    'reads %p as "Source not recorded" -- never a guess',
    (value) => {
      expect(sourceLabel(value)).toBe(SOURCE_LABEL_COPY.notRecorded);
      expect(SOURCE_LABEL_COPY.notRecorded).toBe('Source not recorded');
    },
  );

  it('labels the stub as an unmistakable demo', () => {
    expect(sourceLabel('demo')).toMatch(/^Demo/);
    expect(sourceLabel('demo')).toMatch(/not a real reflection/);
  });

  it('labels each recorded source with its own copy', () => {
    expect(sourceLabel('creek_vault')).toBe(SOURCE_LABEL_COPY.creekVault);
    expect(sourceLabel('app_provider')).toBe(SOURCE_LABEL_COPY.appProvider);
    expect(sourceLabel('none')).toBe(SOURCE_LABEL_COPY.notRun);
    const distinct = new Set(
      ['creek_vault', 'app_provider', 'demo', 'none', null].map((v) => sourceLabel(v)),
    );
    expect(distinct.size).toBe(5);
  });

  it("names the writer's own key on a vault's answer, and only there", () => {
    expect(sourceLabel('creek_vault', 'anthropic')).toBe(
      'From your Corpus, written with your own Anthropic key',
    );
    expect(sourceLabel('creek_vault', 'openai')).toBe(
      'From your Corpus, written with your own OpenAI key',
    );
    for (const source of ['app_provider', 'demo', 'none', null]) {
      expect(sourceLabel(source, 'anthropic')).toBe(sourceLabel(source));
    }
  });

  it.each([undefined, null, '', 'mistral', 'Anthropic', 'toString', 7, {}])(
    'adds nothing for a key recorded as %p',
    (ownKey) => {
      expect(sourceLabel('creek_vault', ownKey)).toBe(SOURCE_LABEL_COPY.creekVault);
    },
  );

  it('makes no locality, privacy or vendor claim in any label', () => {
    for (const copy of Object.values(SOURCE_LABEL_COPY)) {
      expect(copy).not.toMatch(/local|private|in your vault|on your device|anthropic|openai/i);
    }
  });
});

describe('reportedIdentityCaption', () => {
  it('says nothing when the provider only repeats the source', () => {
    expect(reportedIdentityCaption('creek_vault', 'creek', null)).toBeNull();
    expect(reportedIdentityCaption('demo', 'stub', null)).toBeNull();
  });

  it('says nothing about an identity that was not recorded', () => {
    expect(reportedIdentityCaption('app_provider', null, null)).toBeNull();
    expect(reportedIdentityCaption(null, null, '')).toBeNull();
  });

  it('names a third-party provider and its model on one hedged line', () => {
    expect(reportedIdentityCaption('app_provider', 'openai', 'gpt-x')).toBe(
      'Reported: OpenAI · gpt-x',
    );
    expect(reportedIdentityCaption('app_provider', 'anthropic', null)).toBe('Reported: Anthropic');
  });

  it("keeps a demo's reported model while dropping its redundant provider", () => {
    expect(reportedIdentityCaption('demo', 'stub', 'stub-model')).toBe('Reported: stub-model');
  });

  it('still names a provider the source does not imply', () => {
    expect(reportedIdentityCaption('creek_vault', 'openai', null)).toBe('Reported: OpenAI');
  });
});
