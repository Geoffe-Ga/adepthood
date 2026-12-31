import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from '@jest/globals';

import { REPO_ROOT, backendPath } from '@/testing/backendSource';

/**
 * Tripwires for the real-wire e2e lane, modelled on the backend's
 * `tests/test_integration_lane_guard.py`.
 *
 * The failure mode of an e2e lane is not a red test -- it is a green job that
 * never reached the server, or a spec that quietly mocked the very client it
 * claims to exercise. This file runs on the DEFAULT frontend suite (no server,
 * no database), reads the lane's files as plain text, and asserts both that the
 * wiring is present and that none of the known ways to disarm it are.
 *
 * Some of those files are Python: the launcher and the lane's arrange helpers
 * live in the backend tree, so a backend-only commit can add the stub this file
 * forbids. Every module under `backend/tests/e2e/` is read, not just the one
 * named `server.py` -- a check scoped to a single filename leaves the next file
 * on that path as the one place it does not look. The directory comes from
 * `@/testing/backendSource` for that reason -- it is what makes backend CI run
 * this file on such a commit rather than months later.
 */

const FRONTEND_ROOT = resolve(__dirname, '..');

const WORKFLOW = join(REPO_ROOT, '.github', 'workflows', 'e2e.yml');
const PACKAGE_JSON = join(FRONTEND_ROOT, 'package.json');
const E2E_CONFIG = join(FRONTEND_ROOT, 'jest.e2e.config.js');
const BROWSER_E2E_CONFIG = join(FRONTEND_ROOT, 'playwright.config.ts');
const E2E_DIR = join(FRONTEND_ROOT, 'e2e');
const GLOBAL_SETUP = join(E2E_DIR, 'globalSetup.ts');
const FAKE_CREEK = join(E2E_DIR, 'fakeCreekServer.mjs');
const FAKE_VAULT = join(E2E_DIR, 'fakeCreekVault.mjs');
const SERVER_LAUNCHER = backendPath('tests', 'e2e', 'server.py');
const LANE_PYTHON_DIR = backendPath('tests', 'e2e');
const PROVISIONING_CLIENT = backendPath('src', 'services', 'creek_provisioning_client.py');
const BACKEND_ENV_EXAMPLE = backendPath('.env.example');

const E2E_SCRIPT = 'test:e2e';
const BROWSER_E2E_SCRIPT = 'test:e2e:web';
const AUTH_OVERFLOW_JOURNEY = 'auth-overflow.browser.e2e.test.ts';
const BROWSER_JOURNEY = 'course-passage.browser.e2e.test.ts';
const HABITS_VIEWPORT_JOURNEY = 'habits-viewport.browser.e2e.test.ts';
/** The one browser journey that boots its own, demo-configured frontend (#2491). */
const DEMO_TILE_JOURNEY = 'habits-demo-tile.browser.e2e.test.ts';
/**
 * Support modules a browser spec may delegate its signup to: the guard follows
 * each import so the real "Create account" click is still proven to exist.
 */
const SHARED_BROWSER_SUPPORT = ['journalHabitsBrowserSupport', 'welcomeBrowserSupport'];

/**
 * The support a journey uses to act as the lane's vault-bound account. That one
 * account exists before any spec runs, so its real door is the login screen.
 */
const VAULT_OWNER_SUPPORT = 'seedBrowserSupport';

const SIGN_UP_BUTTON = "getByRole('button', { name: 'Create account' })";
const LOG_IN_BUTTON = "getByRole('button', { name: 'Log in' })";

/**
 * Sorted, because `e2eFiles` is a bare `readdirSync` filter and directory order
 * is not guaranteed: an unsorted two-element comparison is an order-dependent
 * flake waiting for the first checkout that reads them the other way round.
 */
const EXPECTED_BROWSER_JOURNEYS = [
  'account-decline-choices.browser.e2e.test.ts',
  'account-export-vault-content.browser.e2e.test.ts',
  'invitation-decline.browser.e2e.test.ts',
  'invitation-reason-copy.browser.e2e.test.ts',
  'action-rows.browser.e2e.test.ts',
  'api-key-local-model-inert.browser.e2e.test.ts',
  'api-key-rejected-notice.browser.e2e.test.ts',
  'api-key-remove.browser.e2e.test.ts',
  'auth-account-switch-purge.browser.e2e.test.ts',
  AUTH_OVERFLOW_JOURNEY,
  'client-diagnostics.browser.e2e.test.ts',
  'corpus-vault-first.browser.e2e.test.ts',
  BROWSER_JOURNEY,
  'course-chapter-pictures.browser.e2e.test.ts',
  'course-chapter-quotes.browser.e2e.test.ts',
  'course-chapter-tables.browser.e2e.test.ts',
  'course-chapter-to-resource.browser.e2e.test.ts',
  'course-promote-passage.browser.e2e.test.ts',
  'course-reading-position.browser.e2e.test.ts',
  'course-start-here-account-switch.browser.e2e.test.ts',
  'course-start-here-failure.browser.e2e.test.ts',
  'course-start-here.browser.e2e.test.ts',
  HABITS_VIEWPORT_JOURNEY,
  'header-actions-right-edge.browser.e2e.test.ts',
  'course-reflect-return.browser.e2e.test.ts',
  'csp-enforced.browser.e2e.test.ts',
  'date-picker-day-change.browser.e2e.test.ts',
  'date-picker-reflow.browser.e2e.test.ts',
  'empty-state-map-copy.browser.e2e.test.ts',
  'feedback-composer.browser.e2e.test.ts',
  'feedback-resilience.browser.e2e.test.ts',
  'habit-add-cadence.browser.e2e.test.ts',
  'habit-energy-cold-handoff.browser.e2e.test.ts',
  'habit-goblin-authoritative.browser.e2e.test.ts',
  'habit-invitation-decline.browser.e2e.test.ts',
  'habit-linked-units.browser.e2e.test.ts',
  'habit-onboarding-long-name.browser.e2e.test.ts',
  'habit-owner-switch.browser.e2e.test.ts',
  'habit-reorder.browser.e2e.test.ts',
  'habit-reveal-without-course.browser.e2e.test.ts',
  'habit-same-owner-reauth.browser.e2e.test.ts',
  'habit-ledger.browser.e2e.test.ts',
  'habit-story.browser.e2e.test.ts',
  'habit-subtractive-streak.browser.e2e.test.ts',
  'habit-walk-back.browser.e2e.test.ts',
  'habit-weekly-cadence.browser.e2e.test.ts',
  'habit-weekly-fill.browser.e2e.test.ts',
  'habit-weekly-streak.browser.e2e.test.ts',
  DEMO_TILE_JOURNEY,
  'habits-day-rollover.browser.e2e.test.ts',
  'habits-offline-replay.browser.e2e.test.ts',
  'habits-program-start-date.browser.e2e.test.ts',
  'habits-recovery.browser.e2e.test.ts',
  'habits-resumed-session.browser.e2e.test.ts',
  'journal-care-support.browser.e2e.test.ts',
  'privacy-choices.browser.e2e.test.ts',
  'prompts-history.browser.e2e.test.ts',
  'prompts-recovery.browser.e2e.test.ts',
  'journal-checklist-button.browser.e2e.test.ts',
  'journal-close-save.browser.e2e.test.ts',
  'journal-corpus-drawer.browser.e2e.test.ts',
  'journal-corpus-invitation-offer.browser.e2e.test.ts',
  'journal-dark-system-header.browser.e2e.test.ts',
  'journal-entry-controls.browser.e2e.test.ts',
  'journal-failed-checkoff.browser.e2e.test.ts',
  'journal-finish-habit-offer.browser.e2e.test.ts',
  'journal-finished-task-toggle.browser.e2e.test.ts',
  'journal-fold-selected-promoted-quotes.browser.e2e.test.ts',
  'journal-format-toolbar-scroll.browser.e2e.test.ts',
  'journal-habits-done-count.browser.e2e.test.ts',
  'journal-idle-timer-obstruction.browser.e2e.test.ts',
  'journal-inline-marks.browser.e2e.test.ts',
  'journal-keyless-free-answers.browser.e2e.test.ts',
  'journal-vault-dashboard-door.browser.e2e.test.ts',
  'journal-timer-drag.browser.e2e.test.ts',
  'journal-timer-elevation.browser.e2e.test.ts',
  'journal-timer-stows-in-header.browser.e2e.test.ts',
  'journal-intimate-page-never-read.browser.e2e.test.ts',
  'journal-intimate-quote-refused.browser.e2e.test.ts',
  'journal-letter-care-escalation.browser.e2e.test.ts',
  'journal-list-continuation.browser.e2e.test.ts',
  'journal-list-indent.browser.e2e.test.ts',
  'journal-live-edit-anchors.browser.e2e.test.ts',
  'journal-live-markdown.browser.e2e.test.ts',
  'journal-lost-answer.browser.e2e.test.ts',
  'journal-margin-alignment.browser.e2e.test.ts',
  'journal-margin-note-source.browser.e2e.test.ts',
  'journal-markdown.browser.e2e.test.ts',
  'journal-past-cycle-review-sources.browser.e2e.test.ts',
  'journal-payment-token-renewal.browser.e2e.test.ts',
  'journal-morning-page-title.browser.e2e.test.ts',
  'journal-morning-pages-dismiss.browser.e2e.test.ts',
  'journal-morning-pages-never-offer.browser.e2e.test.ts',
  'journal-notes-above-page.browser.e2e.test.ts',
  'journal-notification-center.browser.e2e.test.ts',
  'journal-only.browser.e2e.test.ts',
  'journal-ordered-list-edit.browser.e2e.test.ts',
  'journal-own-voice-letter.browser.e2e.test.ts',
  'journal-promote-explainer.browser.e2e.test.ts',
  'journal-promote-from-letter.browser.e2e.test.ts',
  'journal-promote-opener-keeps-scroll.browser.e2e.test.ts',
  'journal-promote-quote-long-entry.browser.e2e.test.ts',
  'journal-promote-quote.browser.e2e.test.ts',
  'journal-promote-selection-floating-button.browser.e2e.test.ts',
  'journal-promoted-quote-reflection.browser.e2e.test.ts',
  'journal-promoted-quotes-screen.browser.e2e.test.ts',
  'journal-readings-and-target-tiles.browser.e2e.test.ts',
  'journal-reflection-dismissal-owner.browser.e2e.test.ts',
  'journal-related-vault-pages.browser.e2e.test.ts',
  'journal-reconnect-load.browser.e2e.test.ts',
  'journal-refinish-edited-entry.browser.e2e.test.ts',
  'journal-resonance-refill.browser.e2e.test.ts',
  'journal-return-offer.browser.e2e.test.ts',
  'journal-review-from-shelf.browser.e2e.test.ts',
  'journal-running-timer-passthrough.browser.e2e.test.ts',
  'journal-save-retry.browser.e2e.test.ts',
  'journal-section-course-review.browser.e2e.test.ts',
  'journal-short-habit-offer.browser.e2e.test.ts',
  'journal-sort-the-rest-offer.browser.e2e.test.ts',
  'journal-sources-panel.browser.e2e.test.ts',
  'journal-stat-tiles-wrap.browser.e2e.test.ts',
  'journal-title-single-line.browser.e2e.test.ts',
  'journal-title-wrap.browser.e2e.test.ts',
  'journal-unlinked-timer-nudge.browser.e2e.test.ts',
  'journal-writing-offer-account-switch.browser.e2e.test.ts',
  'journal-writing-timer.browser.e2e.test.ts',
  'link-keyboard.browser.e2e.test.ts',
  'managed-agent-address-unconfirmed.browser.e2e.test.ts',
  'managed-vault-check-now.browser.e2e.test.ts',
  'managed-vault-own-key.browser.e2e.test.ts',
  'map-clear-light-mode.browser.e2e.test.ts',
  'map-continue-course.browser.e2e.test.ts',
  'map-legibility.browser.e2e.test.ts',
  'map-progress-door.browser.e2e.test.ts',
  'map-stage-colour.browser.e2e.test.ts',
  'map-stage-persona.browser.e2e.test.ts',
  'map-wavelength-phases.browser.e2e.test.ts',
  'practice-catalog-details.browser.e2e.test.ts',
  'practice-deep-link.browser.e2e.test.ts',
  'practice-details-refresh.browser.e2e.test.ts',
  'practice-habit-link.browser.e2e.test.ts',
  'practice-paused-sitting.browser.e2e.test.ts',
  'practice-repertoire.browser.e2e.test.ts',
  'practice-quick-launch-green.browser.e2e.test.ts',
  'practice-stats.browser.e2e.test.ts',
  'practice-unconfirmed-stage.browser.e2e.test.ts',
  'practice-weekly-count.browser.e2e.test.ts',
  'promote-by-highlighting.browser.e2e.test.ts',
  'promote-from-reading.browser.e2e.test.ts',
  'reauth-sheet-survives-anonymous-401.browser.e2e.test.ts',
  'resonance-credit-exhausted.browser.e2e.test.ts',
  'resonance-explainer.browser.e2e.test.ts',
  'resonance-key-ask.browser.e2e.test.ts',
  'revoked-entitlement-core-access.browser.e2e.test.ts',
  'money-copy.browser.e2e.test.ts',
  'return-habit-triage.browser.e2e.test.ts',
  'return-journal-hero.browser.e2e.test.ts',
  'return-daily-sit.browser.e2e.test.ts',
  'return-recover-habit.browser.e2e.test.ts',
  'return-mode.browser.e2e.test.ts',
  'return-relaunch.browser.e2e.test.ts',
  'restart-program.browser.e2e.test.ts',
  'settings-workshop-link.browser.e2e.test.ts',
  'auth-workshop-sign-in.browser.e2e.test.ts',
  'sign-out-everywhere.browser.e2e.test.ts',
  'screen-choices-returning.browser.e2e.test.ts',
  'screen-title-heading.browser.e2e.test.ts',
  'seed-folder-bundles.browser.e2e.test.ts',
  'seed-folder-import.browser.e2e.test.ts',
  'seed-interrupted-run-finished.browser.e2e.test.ts',
  'seed-json-export.browser.e2e.test.ts',
  'seed-large-export.browser.e2e.test.ts',
  'seed-leave-mid-run.browser.e2e.test.ts',
  'seed-long-name-row.browser.e2e.test.ts',
  'seed-privacy-level-per-file.browser.e2e.test.ts',
  'seed-same-name-different-file.browser.e2e.test.ts',
  'seed-settle-after-drain.browser.e2e.test.ts',
  'seed-skip-subscriber-data.browser.e2e.test.ts',
  'seed-skip-unsupported.browser.e2e.test.ts',
  'seed-upload-offline-pause.browser.e2e.test.ts',
  'seed-upload-own-key.browser.e2e.test.ts',
  'seed-upload-staged.browser.e2e.test.ts',
  'seed-upload-unconfirmed.browser.e2e.test.ts',
  'seed-upload-vault-busy.browser.e2e.test.ts',
  'settings-corpus-sharing.browser.e2e.test.ts',
  'settings-hub-corpus-sorting.browser.e2e.test.ts',
  'settings-gain-copy.browser.e2e.test.ts',
  'text-order.browser.e2e.test.ts',
  'vault-dashboard-every-receipt.browser.e2e.test.ts',
  'vault-dashboard-fix-now.browser.e2e.test.ts',
  'vault-corpus-readers.browser.e2e.test.ts',
  'vault-dashboard-praxis.browser.e2e.test.ts',
  'vault-dashboard-stage-rows.browser.e2e.test.ts',
  'vault-dashboard-still-loading.browser.e2e.test.ts',
  'vault-dashboard-voice-line.browser.e2e.test.ts',
  'vault-dashboard.browser.e2e.test.ts',
  'vault-deployment-owner.browser.e2e.test.ts',
  'welcome-choose-screens.browser.e2e.test.ts',
  'welcome.browser.e2e.test.ts',
  'writing-timer-habit-link.browser.e2e.test.ts',
  'writing-timer-presets-fit.browser.e2e.test.ts',
  'zero-payment-core-access.browser.e2e.test.ts',
].sort();
const LICENSE_STUB = 'verify_aptitude_license';
const EXPECTED_JOURNEYS = [
  'account-deletion.e2e.test.ts',
  'admin-feedback-triage.e2e.test.ts',
  'auth.e2e.test.ts',
  'corpus-consent.e2e.test.ts',
  'corpus-import.e2e.test.ts',
  'corpus-invitation.e2e.test.ts',
  'corpus-sweep-vault.e2e.test.ts',
  'corpus-sweep.e2e.test.ts',
  'course-every-stage.e2e.test.ts',
  'course-read-next.e2e.test.ts',
  'course.e2e.test.ts',
  'data-export.e2e.test.ts',
  'depth.e2e.test.ts',
  'habit-auto-reveal.e2e.test.ts',
  'habit-delete.e2e.test.ts',
  'habits-empty.e2e.test.ts',
  'habits.e2e.test.ts',
  'journal-byok-classification.e2e.test.ts',
  'journal-delete.e2e.test.ts',
  'journal-essay-economy.e2e.test.ts',
  'journal-habit-offer.e2e.test.ts',
  'journal-intimate-withdrawal.e2e.test.ts',
  'journal-practice-offer.e2e.test.ts',
  'journal-vault-fails-closed.e2e.test.ts',
  'journal-vault-habit-check.e2e.test.ts',
  'journal-vault-letter-fails-closed.e2e.test.ts',
  'journal-vault-withdrawal.e2e.test.ts',
  'journal.e2e.test.ts',
  'map.e2e.test.ts',
  'password-recovery.e2e.test.ts',
  'practice-catalog.e2e.test.ts',
  'practice-log-past.e2e.test.ts',
  'practice-tags.e2e.test.ts',
  'practice.e2e.test.ts',
  'prompt-history.e2e.test.ts',
  'prompt-set-aside.e2e.test.ts',
  'resonance.e2e.test.ts',
  'seed-upload.e2e.test.ts',
  'session-lifetime.e2e.test.ts',
  'stage-copy.e2e.test.ts',
  'vault-activation.e2e.test.ts',
  'vault-agent-activity.e2e.test.ts',
  'vault-agent-chatgpt.e2e.test.ts',
  'vault-agent-claude-code.e2e.test.ts',
  'vault-agent-consent-subset.e2e.test.ts',
  'vault-agent-consent.e2e.test.ts',
  'vault-agent-openclaw.e2e.test.ts',
  'vault-connection.e2e.test.ts',
  'vault-keyword-sort-refused.e2e.test.ts',
  'vault-partial-sort-classification.e2e.test.ts',
  'vault-rejected-key-classification.e2e.test.ts',
  'vault-stored-key-background-classification.e2e.test.ts',
  'vault-support-access-operator.e2e.test.ts',
  'vault-support-access-owner.e2e.test.ts',
  'voice-drafts-shelf.e2e.test.ts',
  'voice-readiness.e2e.test.ts',
];
const ONLY_MODULE_ALIAS = ['^@/(.*)$'];

/**
 * Text fragments that would leave the job structurally present but toothless:
 * a red lane reported as success, a shell that swallows the exit code, a run
 * that passes because it found no tests, or a disabled job.
 */
const DISARMING_FRAGMENTS = [
  'continue-on-error',
  '|| true',
  '|| exit 0',
  'set +e',
  'if: false',
  '--passWithNoTests',
  '--onlyFailures',
  '.skip',
];

/** Ways a spec could stop driving the real client while still looking like a test. */
const FORBIDDEN_IN_SPECS: Array<[string, RegExp]> = [
  ['jest.mock(', /\bjest\.mock\s*\(/],
  ['jest.spyOn(...fetch...)', /\bjest\.spyOn\s*\([^)]*fetch/i],
  ['global.fetch =', /\bglobal\.fetch\s*=/],
  ['globalThis.fetch =', /\bglobalThis\.fetch\s*=/],
];

/** Ways any file in the lane could turn an absent backend into a silent pass. */
const FORBIDDEN_SKIP_PATHS: Array<[string, RegExp]> = [
  ['describe.skip', /\bdescribe\.skip\b/],
  ['it.skip', /\bit\.skip\b/],
  ['test.skip', /\btest\.skip\b/],
  ['describe.only', /\bdescribe\.only\b/],
  ['it.only', /\bit\.only\b/],
  ['test.only', /\btest\.only\b/],
  ['xit(', /\bxit\s*\(/],
  ['xdescribe(', /\bxdescribe\s*\(/],
  ['bare early return', /^[ \t]*return;[ \t]*$/m],
];

/** Mocking machinery that has no business anywhere in the lane's python. */
const FORBIDDEN_IN_LANE_PYTHON = [
  'monkeypatch',
  'unittest.mock',
  'mock.patch',
  'MagicMock',
  'AsyncMock',
  'dependency_overrides',
  '@patch',
];

const JOBS_HEADER = /^jobs:[ \t]*$/m;
const PYTHON_ATTRIBUTE_ASSIGNMENT = /^[ \t]*([A-Za-z_]\w*(?:\.\w+)+)[ \t]*=(?!=)[ \t]*(\S+)/gm;
const PYTHON_DEF = /^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)/gm;
// Anchored on the key itself: `indexOf('moduleNameMapper')` also finds the word
// inside this config's own header comment and slices the wrong block.
const MAPPER_BLOCK = /moduleNameMapper\s*:\s*\{([^}]*)\}/;
const MAPPER_KEY = /'([^']+)'\s*:/g;

function read(path: string, why: string): string {
  if (!existsSync(path)) {
    throw new Error(`${path} does not exist. ${why}`);
  }
  return readFileSync(path, 'utf8');
}

/** Split the workflow into its trigger preamble and its `jobs:` body. */
function splitWorkflow(): [string, string] {
  const text = read(WORKFLOW, 'The e2e lane only runs once a workflow invokes it.');
  const header = JOBS_HEADER.exec(text);
  if (header === null) {
    throw new Error(`${WORKFLOW} has no top-level "jobs:" key.`);
  }
  return [text.slice(0, header.index), text.slice(header.index)];
}

function workflowText(): string {
  return read(WORKFLOW, 'The e2e lane only runs once a workflow invokes it.');
}

function packageScripts(): Record<string, string> {
  const raw: unknown = JSON.parse(read(PACKAGE_JSON, 'The frontend package manifest is missing.'));
  const scripts = (raw as { scripts?: Record<string, string> }).scripts;
  if (scripts === undefined) {
    throw new Error(`${PACKAGE_JSON} declares no "scripts" block.`);
  }
  return scripts;
}

function e2eScript(): string {
  const script = packageScripts()[E2E_SCRIPT];
  if (script === undefined) {
    throw new Error(
      `${PACKAGE_JSON} has no "${E2E_SCRIPT}" script, so nothing runs jest.e2e.config.js.`,
    );
  }
  return script;
}

/** The literal keys declared in jest.e2e.config.js's `moduleNameMapper`. */
function mapperKeys(): string[] {
  const text = read(E2E_CONFIG, 'The e2e jest project config is missing.');
  const block = MAPPER_BLOCK.exec(text);
  if (block === null) {
    throw new Error(`${E2E_CONFIG} declares no moduleNameMapper block.`);
  }
  return [...(block[1] ?? '').matchAll(MAPPER_KEY)].map((match) => match[1] ?? '');
}

function e2eFiles(suffix: string): string[] {
  if (!existsSync(E2E_DIR)) {
    throw new Error(`${E2E_DIR} does not exist; the e2e lane has no specs.`);
  }
  return readdirSync(E2E_DIR).filter((name) => name.endsWith(suffix));
}

/** API-client journeys run in Jest; browser journeys have their own Playwright contract. */
function apiJourneyFiles(): string[] {
  return e2eFiles('.e2e.test.ts').filter((name) => !name.endsWith('.browser.e2e.test.ts'));
}

function launcherText(): string {
  return read(
    SERVER_LAUNCHER,
    'The lane needs a launcher that boots the real FastAPI app on ephemeral Postgres.',
  );
}

/**
 * Every python module the lane ships, as `[path, text]` pairs.
 *
 * The launcher is not the only one any more: the helper that arranges a program
 * anchor for the Map journey lives beside it, and both sit on the lane's path.
 */
function lanePythonModules(): Array<[string, string]> {
  if (!existsSync(LANE_PYTHON_DIR)) {
    throw new Error(`${LANE_PYTHON_DIR} does not exist; the e2e lane has no python at all.`);
  }
  const modules = readdirSync(LANE_PYTHON_DIR)
    .filter((name) => name.endsWith('.py'))
    .map((name): [string, string] => {
      const path = join(LANE_PYTHON_DIR, name);
      return [path, readFileSync(path, 'utf8')];
    });
  if (modules.length === 0) {
    throw new Error(`${LANE_PYTHON_DIR} holds no python module, so the lane cannot boot.`);
  }
  return modules;
}

/**
 * Attribute assignments in the lane's python whose value is a callable, as
 * `[path, target]` pairs.
 *
 * Rebinding a module attribute to a function (or a lambda, or a Mock) is what
 * "stubbing" means here, and it is the only thing worth forbidding: the launcher
 * legitimately assigns scalars to configure alembic and uvicorn, so a blanket
 * ban on attribute assignment would flag ordinary setup as a fake. The defined
 * names are collected per module rather than across all of them, so a function
 * declared in one file cannot excuse an assignment in another.
 */
function laneStubTargets(): Array<[string, string]> {
  const targets: Array<[string, string]> = [];
  for (const [path, text] of lanePythonModules()) {
    const defined = new Set([...text.matchAll(PYTHON_DEF)].map((match) => match[1] ?? ''));
    for (const assignment of text.matchAll(PYTHON_ATTRIBUTE_ASSIGNMENT)) {
      const value = (assignment[2] ?? '').replace(/\(.*$/, '');
      if (defined.has(value) || value === 'lambda' || value.endsWith('Mock')) {
        targets.push([path, assignment[1] ?? '']);
      }
    }
  }
  return targets;
}

describe('e2e workflow is wired and cannot be silently disarmed', () => {
  it('exists and triggers on pull_request', () => {
    const [triggers] = splitWorkflow();

    expect(triggers).toMatch(/^\s{2}pull_request:/m);
  });

  it('provisions a postgres:16 service container', () => {
    expect(workflowText()).toMatch(/image:[ \t]*["']?postgres:16\b/);
  });

  it('points the lane at that database via TEST_POSTGRES_URL', () => {
    expect(workflowText()).toMatch(/^[ \t]*TEST_POSTGRES_URL:[ \t]+\S/m);
  });

  it(`runs the ${E2E_SCRIPT} script`, () => {
    expect(workflowText()).toContain(E2E_SCRIPT);
  });

  it.each(DISARMING_FRAGMENTS)('carries no "%s" escape hatch', (fragment) => {
    const text = workflowText();

    if (text.includes(fragment)) {
      throw new Error(`${WORKFLOW} contains the disarming fragment "${fragment}".`);
    }
    expect(text).not.toContain(fragment);
  });
});

describe('package.json exposes the lane as its own script', () => {
  it(`declares ${E2E_SCRIPT} against jest.e2e.config.js`, () => {
    expect(e2eScript()).toContain('jest.e2e.config.js');
  });

  it.each(['--passWithNoTests', '--coverage', '.skip'])(
    `keeps "%s" out of the ${E2E_SCRIPT} script`,
    (fragment) => {
      expect(e2eScript()).not.toContain(fragment);
    },
  );
});

describe('the real-browser journey is wired as a separate mandatory lane', () => {
  it(`declares ${BROWSER_E2E_SCRIPT} against the Playwright config`, () => {
    expect(packageScripts()[BROWSER_E2E_SCRIPT]).toContain('playwright.config.ts');
  });

  it('runs the browser script in the e2e workflow', () => {
    const workflow = workflowText();
    expect(workflow).toMatch(/^ {2}browser-journey:/m);
    expect(workflow).toContain(BROWSER_E2E_SCRIPT);
    expect(workflow).toContain('playwright install --with-deps chromium');
  });

  it('drives every Playwright journey through the real browser UI', () => {
    const config = read(BROWSER_E2E_CONFIG, 'The browser journey needs a Playwright config.');

    expect(config).toContain("testMatch: '**/*.browser.e2e.test.ts'");
    for (const name of EXPECTED_BROWSER_JOURNEYS) {
      const spec = read(join(E2E_DIR, name), `The browser journey spec ${name} is missing.`);
      const signupDriver = [
        spec,
        ...SHARED_BROWSER_SUPPORT.filter((module) => spec.includes(`'./${module}'`)).map((module) =>
          read(join(E2E_DIR, `${module}.ts`), `The shared browser support ${module} is missing.`),
        ),
      ].join('\n');

      expect(spec).toContain("from '@playwright/test'");
      if (signupDriver.includes(SIGN_UP_BUTTON)) continue;
      // No sign-up: only the vault owner may skip it, and only by logging in.
      expect(spec).toContain('loginVaultOwner(page)');
      expect(spec).toContain(`'./${VAULT_OWNER_SUPPORT}'`);
      expect(
        read(join(E2E_DIR, `${VAULT_OWNER_SUPPORT}.ts`), 'The vault owner support is missing.'),
      ).toContain(LOG_IN_BUTTON);
    }
  });

  it('keeps the passage journey driving the journal editor it exists for', () => {
    const spec = read(join(E2E_DIR, BROWSER_JOURNEY), 'The browser journey spec is missing.');

    expect(spec).toContain("getByRole('textbox', { name: 'Entry body' })");
  });

  it('keeps the habits journey measuring the grid against its own footer controls', () => {
    const spec = read(
      join(E2E_DIR, HABITS_VIEWPORT_JOURNEY),
      'The habits viewport journey spec is missing.',
    );

    // Geometry, not text: a spec that stopped reading these boxes would still
    // sign up and still pass, and would prove nothing about the layout.
    expect(spec).toContain("getByTestId('habits-list')");
    expect(spec).toContain("getByTestId('habits-pagination')");
    expect(spec).toContain('boundingBox()');
  });

  it('keeps the auth journey measuring both ends of every shared scroll surface', () => {
    const spec = read(
      join(E2E_DIR, AUTH_OVERFLOW_JOURNEY),
      'The auth overflow browser journey spec is missing.',
    );

    for (const testID of [
      'get-started',
      'login',
      'signup',
      'forgot-password',
      'reset-password',
      'cancel-reset',
    ]) {
      expect(spec).toContain(`'${testID}'`);
    }
    expect(spec).toContain('scrollHeight');
    expect(spec).toContain('boundingBox()');
    expect(spec).toContain('element.scrollTop = element.scrollHeight');
  });

  it('keeps the default browser lane non-demo and confines the demo build to one spec', () => {
    // `EXPO_PUBLIC_HABIT_DEMO_MODE` is inlined into the bundle at build time, so
    // a server started with it changes the app for every spec that runs there.
    // Keyed on what STARTS a server with it -- the demo env constant and the
    // launcher -- rather than on the flag's name, which a spec may mention in
    // prose (habits-viewport explains why it does not use it).
    for (const [path, why] of [
      [join(E2E_DIR, 'browserGlobalSetup.ts'), 'The browser lane boot is missing.'],
      [BROWSER_E2E_CONFIG, 'The browser journey needs a Playwright config.'],
      [WORKFLOW, 'The e2e lane only runs once a workflow invokes it.'],
    ] as const) {
      const text = read(path, why);
      expect(text).not.toContain('HABIT_DEMO_ENV');
      expect(text).not.toContain('EXPO_PUBLIC_HABIT_DEMO_MODE');
    }
    const demoServers = EXPECTED_BROWSER_JOURNEYS.filter((name) => {
      const spec = read(join(E2E_DIR, name), `The browser journey spec ${name} is missing.`);
      return spec.includes('HABIT_DEMO_ENV') || spec.includes('launchFrontend(');
    });
    expect(demoServers).toEqual([DEMO_TILE_JOURNEY]);
  });

  it('keeps Playwright specs out of the Jest API journey lane', () => {
    const config = read(E2E_CONFIG, 'The API journey needs a Jest config.');

    expect(config).toContain(
      "testPathIgnorePatterns: ['<rootDir>/e2e/.*[.]browser[.]e2e[.]test[.]ts$']",
    );
  });
});

describe('jest.e2e.config.js isolates the lane without weakening anything', () => {
  it('declares no coverage gate of its own', () => {
    const text = read(E2E_CONFIG, 'The e2e jest project config is missing.');

    expect(text).not.toContain('coverageThreshold');
    expect(text).not.toContain('collectCoverage');
  });

  it('maps the @/ alias and nothing else', () => {
    expect(mapperKeys()).toEqual(ONLY_MODULE_ALIAS);
  });

  it.each(['api', 'fetch', 'expo'])('maps no module matching "%s"', (needle) => {
    const offenders = mapperKeys().filter((key) => key.toLowerCase().includes(needle));

    expect(offenders).toEqual([]);
  });
});

describe('e2e specs drive the unmocked production client', () => {
  it('ships exactly the journeys the lane is built around', () => {
    expect(apiJourneyFiles().sort()).toEqual(EXPECTED_JOURNEYS);
    expect(e2eFiles('.browser.e2e.test.ts').sort()).toEqual(EXPECTED_BROWSER_JOURNEYS);
  });

  it('imports the real API client in every journey', () => {
    for (const name of apiJourneyFiles()) {
      const text = readFileSync(join(E2E_DIR, name), 'utf8');
      if (!/from '@\/api'/.test(text)) {
        throw new Error(`e2e/${name} never imports from "@/api"; it exercises nothing real.`);
      }
    }
  });

  it.each(FORBIDDEN_IN_SPECS)('contains no %s in any journey', (label, pattern) => {
    const offenders = e2eFiles('.e2e.test.ts').filter((name) =>
      pattern.test(readFileSync(join(E2E_DIR, name), 'utf8')),
    );

    if (offenders.length > 0) {
      throw new Error(`${offenders.join()} use "${label}", which fakes the request path.`);
    }
    expect(offenders).toEqual([]);
  });

  it.each(FORBIDDEN_SKIP_PATHS)('offers no %s skip path anywhere in e2e/', (label, pattern) => {
    const offenders = e2eFiles('.ts').filter((name) =>
      pattern.test(readFileSync(join(E2E_DIR, name), 'utf8')),
    );

    if (offenders.length > 0) {
      throw new Error(
        `e2e/${offenders.join()} contains "${label}". An absent backend must fail the ` +
          `lane, never skip it -- throw instead.`,
      );
    }
    expect(offenders).toEqual([]);
  });
});

describe('e2e fixture startup is transactional', () => {
  it('reaps partial process groups and credential directories before setup can fail', () => {
    const setup = read(GLOBAL_SETUP, 'The e2e lane needs a transactional fixture launcher.');

    expect(setup).toContain('await cleanupPartialLaneFixtures(cleanups);');
    expect(setup).toContain('for (const cleanup of cleanups.reverse()) await cleanup();');
    for (const [process, directory] of [
      ['creek', 'credentialDir'],
      ['provider', 'keyDir'],
      ['vault', 'keyDir'],
      ['habitGoblin', 'fixtureDir'],
    ]) {
      expect(setup).toContain(
        `cleanups.push(() => cleanupProcessFixture(${process}.pid, ${process}.${directory}));`,
      );
    }
    expect(setup).toContain(
      'cleanups.push(() => rmSync(mail.mailDir, { recursive: true, force: true }));',
    );
  });
});

describe('the external Creek boundary stays protocol-shaped and secret hostile', () => {
  it('launches the fake as a separate process and wires only production provisioning settings', () => {
    const setup = read(GLOBAL_SETUP, 'The activation journey needs its external Creek boundary.');
    const client = read(
      PROVISIONING_CLIENT,
      'The activation journey must retain the production mounted-secret reader.',
    );
    const envExample = read(
      BACKEND_ENV_EXAMPLE,
      'Production configuration must not advertise an E2E-only secret root.',
    );

    expect(setup).toContain("spawn(process.execPath, [join(__dirname, 'fakeCreekServer.mjs')]");
    expect(setup).toContain('CREEK_PROVISIONING_URL:');
    expect(setup).toContain('CREEK_PROVISIONING_AUTH_FILE:');
    expect(setup).toContain('CREEK_PROVISIONING_HANDOFF_AUTH_FILE:');
    expect(setup).toContain('CREEK_MANAGED_VAULT_ALERT_EMAIL: MANAGED_VAULT_ALERT_EMAIL');
    expect(setup).toContain('ADEPTHOOD_E2E_MANAGED_VAULT_SECRET_ROOT: creek.credentialDir');
    expect(setup).toContain("ENV: 'e2e'");
    expect(setup).toContain("join(credentialDir, 'creek-control-bearer')");
    expect(setup).toContain("join(credentialDir, 'creek-handoff-bearer')");
    expect(setup.match(/mode: 0o400/gu)).toHaveLength(2);
    expect(setup).not.toContain('dependency_overrides');
    expect(client).toContain('return read_secure_mounted_secret(configured_path)');
    expect(client).toContain('if os.getenv("ENV", "") != "e2e":');
    expect(envExample).not.toContain('ADEPTHOOD_E2E_MANAGED_VAULT_SECRET_ROOT');
  });

  it('requires contract 2.0 provider custody and exposes no ceremony route or secret fields', () => {
    const fake = read(FAKE_CREEK, 'The activation journey needs a protocol-shaped Creek fake.');

    expect(fake).toContain("const CONTRACT_HEADER = 'Creek-Provisioning-Version'");
    expect(fake).toContain("const CONTRACT_VERSION = '2.0.0'");
    expect(fake).toContain("custody_mode: job.state === 'ready' ? 'provider_managed' : null");
    expect(fake).toContain('/internal/vault-provisioning/completions');
    expect(fake).not.toContain('/key-ceremony');
    expect(fake).not.toContain('passphrase_wrapped');
    expect(fake).not.toContain('recovery_wrapped');
  });

  it('moves one handoff to an address nothing resolves, only when a journey arms it', () => {
    // Off by default and spent by the handoff it changes, so every other
    // journey's managed vault keeps its address. `.invalid` is reserved, so the
    // dial guard refuses it on any network: no SSRF control is relaxed for it.
    const fake = read(FAKE_CREEK, 'The Check now journey needs an undialable allocation.');

    expect(fake).toContain('let unresolvableHandoffArmed = false;');
    expect(fake).toContain(
      'if (!unresolvableHandoffArmed) return CLIENT_VAULT_URL;\n  unresolvableHandoffArmed = false;',
    );
    expect(fake).toMatch(/const UNRESOLVABLE_VAULT_URL = 'https:\/\/[a-z.-]+\.invalid';/u);
    expect(fake).toContain("pathname === '/__lane/unresolvable-next-handoff'");
  });
});

describe('the external Creek Vault boundary stays protocol-shaped and narrowly advertised', () => {
  it('launches the vault fake as a separate process and wires only production settings', () => {
    const setup = read(GLOBAL_SETUP, 'The seed journey needs a vault to seed a document into.');

    expect(setup).toContain("spawn(process.execPath, [join(__dirname, 'fakeCreekVault.mjs')]");
    expect(setup).toContain('CREEK_VAULT_URL:');
    expect(setup).toContain('CREEK_VAULT_API_KEY:');
    expect(setup).toContain('CREEK_VAULT_OWNER_USER_ID:');
    expect(setup).not.toContain('dependency_overrides');
  });

  it('keeps eight default capabilities and makes classification explicitly opt-in', () => {
    // The sharpest constraint on this boundary: every added word is a new class
    // of production traffic. The deployment owner is reserved for the upload
    // and withdrawal specs, while all other accounts stay on local fallback.
    // `reflections` and `letters` are the deliberate additions (#3061, #3203):
    // the owner is vault-bound, so the withdrawal journey's margin note and its
    // letter can only come from this vault -- the app provider is never asked.
    // `agent-activity` (#3535) is a content-free read of the audit log the
    // recent-activity journey fills itself; it carries no writing either way.
    const fake = read(FAKE_VAULT, 'The seed journey needs a contract-shaped vault to reach.');

    expect(fake).toContain(
      "  'capabilities',\n  'upload',\n  'journal-upsert',\n  'journal-withdraw',\n  'voice-drafts',\n  'reflections',\n  'letters',\n  'agent-activity',\n];",
    );
    expect(fake).not.toContain("'wheel'");
    expect(fake).toContain('let pipelineAdvertised = false;');
    expect(fake).toContain(".concat(pipelineAdvertised ? ['pipeline'] : [])");
    expect(fake).toContain("pathname === '/__lane/enable-pipeline'");
    expect(fake).toContain("pathname === '/__lane/disable-pipeline'");
    expect(fake).not.toContain("'classify'");
  });

  it('sheds one armed classification admission, never more, and boots with at-rest encryption', () => {
    // The stored-key journey (#3647) forces a background classification submit
    // by having the vault shed one admission with Creek's own 503. Off by
    // default, consumed by the one admission it refuses, cleared by either
    // pipeline switch -- so no other journey can meet a refusal it did not arm.
    // Retention needs at-rest encryption, which every deployment runs with.
    const fake = read(FAKE_VAULT, 'The stored-key journey needs a vault that sheds one admission.');
    const setup = read(GLOBAL_SETUP, 'The stored-key journey needs a server that keeps the key.');

    expect(fake).toContain('let classificationRefusalArmed = false;');
    expect(fake).toContain(
      "if (method === 'llm' && classificationRefusalArmed) {\n    classificationRefusalArmed = false;",
    );
    expect(fake).toContain(
      'pipelineJobsHeld = pipelineAdvertised;\n      classificationRefusalArmed = false;',
    );
    expect(fake).toContain(
      "refuse(response, HTTP_SERVICE_UNAVAILABLE, 'temporarily_unavailable');",
    );
    expect(setup).toContain('process.env[AT_REST_KEYS_ENV] = mintAtRestKey();');
    expect(setup).toContain('[AT_REST_KEYS_ENV]: process.env[AT_REST_KEYS_ENV],');
  });

  it("serves the 0.27 owner export only when armed, over Creek's own published cell", () => {
    // `export` hands a vault's content -- Intimate included -- to whoever reads
    // it, so it is never in the default list: a journey must arm it, and it
    // declares 0.27 or is refused. Every item is built over the vendored
    // `export` success cell and checked key-for-key, so contract drift fails
    // the lane at boot rather than serving a shape Creek never published.
    const fake = read(FAKE_VAULT, 'The vault-export journey needs a vault that exports.');

    expect(fake).toContain("let exportMode = 'absent';");
    expect(fake).toContain(".concat(exportMode === 'absent' ? [] : ['export'])");
    expect(fake).toContain("const EXPORT_MINOR = '0.27';");
    expect(fake).toContain("if (exportMode !== 'served' || declared !== EXPORT_MINOR) {");
    expect(fake).toContain('creek_export_v027/examples/export/success.json');
    expect(fake).toContain('shapedLike(EXPORT_SUCCESS.documents[0], {');
    expect(fake).toContain('shapedLike(EXPORT_SUCCESS.fragments[0], {');
    expect(fake).toContain("['/__lane/withdraw-export', 'absent']");
  });

  it("stages a busy upload only when armed, over Creek's own 0.59 schemas", () => {
    // A vault that lists 0.59 is declared 0.59 on every single-file upload
    // (#4006), so listing it by default would change every seed journey's
    // wire. Off by default: only the staged-upload journey (#4074) lists it,
    // holds the content lock, and puts both back after each test. Every
    // staged answer and job status is checked against the vendored 0.59
    // schemas, so contract drift fails the journey rather than serving a
    // shape Creek never published.
    const fake = read(FAKE_VAULT, 'The staged-upload journey needs a vault that stages.');

    expect(fake).toContain("const UPLOAD_STAGED_MINOR = '0.59';");
    expect(fake).toContain('let uploadStagedServed = false;');
    expect(fake).toContain('let contentLockHeld = false;');
    expect(fake).toContain('.concat(uploadStagedServed ? [UPLOAD_STAGED_MINOR] : [])');
    expect(fake).toContain('creek_upload_staged_v059/schemas/${model}.schema.json');
    expect(fake).toContain("publishedAs(STAGED_SCHEMA, 'UploadStagedResponse', staged)");
    expect(fake).toContain("publishedAs(JOB_STATUS_SCHEMA, 'JobStatusResponse', status)");
    expect(fake).toContain("'/__lane/withdraw-upload-staged'");
    expect(fake).toContain('if (!uploadStagedServed) contentLockHeld = false;');
  });

  it("runs a voice pass only when armed, over Creek's own 0.50 voice cell", () => {
    // A vault that names `voice-profiles` and lists 0.50 has the server climb
    // a voice rung on every pass, so it is never in the default handshake: only
    // the Voice line journey (#3816) arms it and puts it back after each test.
    // The job's result is Creek's vendored 0.50 cell read verbatim, a submit
    // declaring any other minor is refused, and a writer key it carries lands
    // on the keyed ledger by digest like every keyed call's.
    const fake = read(FAKE_VAULT, 'The Voice line journey needs a vault that learns a voice.');

    expect(fake).toContain("const VOICE_PROFILES_MINOR = '0.50';");
    expect(fake).toContain('let voiceProfilesServed = false;');
    expect(fake).toContain('.concat(voiceProfilesServed ? [VOICE_PROFILES_MINOR] : [])');
    expect(fake).toContain(".concat(voiceProfilesServed ? ['voice-profiles'] : [])");
    expect(fake).toContain('creek_voice_profiles_v050/examples/voice-profiles/success.json');
    expect(fake).toContain('if (!voiceProfilesServed || declared !== VOICE_PROFILES_MINOR) {');
    expect(fake).toContain('pipelineJobs.set(handle, VOICE_PROFILES_SUCCESS);');
    expect(fake).toContain("'/__lane/withdraw-voice-profiles'");
  });

  it('serves reflections on the published request shape and an admitted ceiling only', () => {
    const fake = read(FAKE_VAULT, 'The withdrawal journey needs a vault that reflects.');

    expect(fake).toContain("const REFLECTION_REQUEST_FIELDS = ['content', 'max_notes']");
    expect(fake).toContain('ADMITTED_TIERS.includes(ceiling)');
  });

  it("relates pages only from Creek's own cell, and only to the one reflection armed for them", () => {
    const fake = read(FAKE_VAULT, 'The related-pages journey needs a vault that relates pages.');

    // Creek's published shape, never one written here: the pages are read from
    // the vendored success cell, so a drifted contract fails the journey.
    expect(fake).toContain('examples/reflections/success.json');
    expect(fake).toContain('related_praxis: REFLECTION_SUCCESS.related_praxis');
    expect(fake).toContain('related_eddies: REFLECTION_SUCCESS.related_eddies');
    // One-shot: consumed by the reflection it was armed for, so it cannot leak
    // into another journey's pass on the shared owner.
    expect(fake).toContain('relatedPagesArmed = false;\n  received.push(');
    expect(fake).toContain('...reflectionPages(related, ownVoice)');
    expect(fake).toContain('if (!ownVoice) return related ? RELATED_PAGES : NO_RELATED_PAGES;');
  });

  it("speaks in the owner's voice only from Creek's 0.36 cells, and only once it lists 0.36", () => {
    const fake = read(FAKE_VAULT, 'The own-voice letter journey needs a vault that lists 0.36.');

    // Creek's published pages and voice, never ones written here (#3778).
    expect(fake).toContain('creek_related_voice_v036/examples/${name}/success.json');
    expect(fake).toContain('related_threads: OWN_VOICE_LETTER.related_threads');
    expect(fake).toContain('const OWNER_VOICE = OWN_VOICE_LETTER.voice;');
    // Off by default, as a pre-0.35 vault: 0.36 is listed and answered only once advertised.
    expect(fake).toContain('let ownVoiceServed = false;');
    expect(fake).toContain('.concat(ownVoiceServed ? [OWN_VOICE_MINOR] : [])');
    expect(fake).toContain('if (ownVoiceServed && declared === OWN_VOICE_MINOR) return declared;');
  });

  it('writes letters on the published request shape and holds no writer prose', () => {
    const fake = read(FAKE_VAULT, 'The withdrawal journeys need a vault that writes letters.');

    expect(fake).toContain("const LETTER_REQUEST_FIELDS = ['content', 'note', 'tier']");
    expect(fake).toContain("const LETTER_NOTE_FIELDS = ['anchor_text', 'kind', 'note']");
    // The stored draft is the lane's own sentinel letter, never the entry.
    expect(fake).toContain("store('voice-draft', externalId, digestOf(LANE_LETTER))");
  });

  it('requires the contract version on capability routes and admits no third tier', () => {
    const fake = read(FAKE_VAULT, 'The seed journey needs a contract-shaped vault to reach.');

    expect(fake).toContain("const CONTRACT_HEADER = 'x-creek-contract-version'");
    expect(fake).toContain("const CONTRACT_VERSION = '0.22.0'");
    // Since contract 0.18 (Creek-Vault ADR-0015): a self-connected vault lists no key vendor.
    expect(fake).toContain(
      'request_key_providers: requestKeysAdvertised ? REQUEST_KEY_PROVIDERS : []',
    );
    expect(fake).toContain('incompatible_version');
    expect(fake).toContain("const ADMITTED_TIERS = ['open', 'personal']");
    // Declared *and* enforced: a constant nothing consults would leave the
    // privacy assertion resting on adepthood's refusal alone.
    expect(fake).toContain('ADMITTED_TIERS.includes(body.tier)');
    expect(fake).toContain('if (!hasContract(request, response)) return');
  });
});

describe('the lane python stubs exactly one third-party call', () => {
  it('ships a launcher', () => {
    expect(launcherText().length).toBeGreaterThan(0);
  });

  it('reads every module on the lane path, the launcher among them', () => {
    // A reader that resolved the directory wrongly would match nothing and
    // report every rule below as satisfied.
    expect(lanePythonModules().map(([path]) => path)).toContain(SERVER_LAUNCHER);
  });

  it(`stubs ${LICENSE_STUB} exactly once`, () => {
    const stubs = laneStubTargets().filter(([, target]) => target.endsWith(LICENSE_STUB));

    expect(stubs).toHaveLength(1);
  });

  it('stubs nothing else on the request path', () => {
    const others = laneStubTargets().filter(([, target]) => !target.endsWith(LICENSE_STUB));

    if (others.length > 0) {
      const named = others.map(([path, target]) => `${path} rebinds ${target}`).join('; ');
      throw new Error(
        `${named} to a callable; the Gumroad license check is the only stub the lane ` +
          `permits on the request path.`,
      );
    }
    expect(others).toEqual([]);
  });

  it.each(FORBIDDEN_IN_LANE_PYTHON)('uses no "%s" mocking machinery', (fragment) => {
    const offenders = lanePythonModules()
      .filter(([, text]) => text.includes(fragment))
      .map(([path]) => path);

    if (offenders.length > 0) {
      throw new Error(`${offenders.join()} contains "${fragment}", which fakes the request path.`);
    }
    expect(offenders).toEqual([]);
  });
});
