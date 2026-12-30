/**
 * Bodies the client model must carry through parse → serialize untouched.
 *
 * Shared by the model suite, the inline-toggle property loop, and the live
 * mirror's parity test, so all three walk the same bodies.
 *
 * Frozen, and holding STRINGS rather than parsed documents, so the deliberate
 * mutation in "serializes only from the source stream" cannot leak into any
 * other case.
 *
 * Note: this is a CLIENT-MODEL corpus. `sanitize_user_text` on the backend
 * (backend/src/routers/journal.py -> backend/src/utils/text_sanitize.py) NFC
 * normalises and strips zero-width characters on save, so an end-to-end round
 * trip over the combining-mark and ZWJ entries below would be a false red on
 * deliberate security policy, not a bug.
 */
export const CORPUS: readonly string[] = Object.freeze([
  '',
  '\n',
  '\n\n\n',
  '***',
  'a **unclosed',
  'a *b _c*',
  'a \\*x\\* b',
  'éclair *bold*',
  '**\u{1F600}x**',
  '\u{1F468}‍\u{1F469}‍\u{1F467} tail',
  '*héllo* there',
  '>',
  '>\n> after',
  '>\tfoo',
  '\tindented\ttabs',
  '- one\n  - nested\n\t- tabbed',
  '+ plus\n* star\n- dash',
  'line\n',
  '  padded  ',
  'a <u>underlined</u> b',
  'a ==washed== b',
  'Intro\n- one\n- two\n> quoted\nplain',
  '- a **b** _c_ <u>d</u>\n> e *f*',
  'snake_case and for_ward_',
  '## Tuesday\n1. walked\n2. wrote\n- [x] called Sam\n- [ ] book the room\n---',
  '# h1\n###### h6\n####### seven\n#tag',
  '9. nine\n10) ten\n3.14 prose',
  '  - [X] nested **done**\n\t- [ ]',
  '---\n***\n___\n- - -\n  ***  ',
  '~~a~~ ==b== `*c*` #d',
  '- ==a== `b\n> ~~c',
  '[a *b*](https://x.org/c_d_) e',
  '**https://x.org/a_b** #t_a/g',
  '[x](javascript:y) 3#n',
]);
