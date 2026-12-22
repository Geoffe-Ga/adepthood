# Does a review say anything? (#3551)
#
# A review run once returned {"verdict":"LGTM","verdict_rationale":"test",
# "review_markdown":"test"}. It was valid JSON for the right PR, so it was
# published, and an LGTM comment is what clears a merge.
#
# The rule is not a word count: a one-line review can be a real one. It drops
# every line that carries no words of the reviewer's own (headings, the review
# template's unfilled prompts, bracketed slots like "<summary here>", filler
# such as "test" or "N/A") and asks whether anything is left.
#
# Two consumers read these definitions, so they cannot disagree:
#   pr-ready.sh               `is_placeholder_review`, on a posted comment
#   claude-code-review.yml    `has_substance`, on each field before posting
#
# Both jq and gh's built-in gojq must run this, so patterns stay within the
# syntax they share: no lookarounds, no backreferences.

# Lowercased words only: markup, bullets, emoji and punctuation become spaces.
def _words:
  ascii_downcase | gsub("[^\\p{L}\\p{N}]+"; " ") | gsub("^ +| +$"; "");

# The text's lines without HTML comments and without the verdict itself. Prose
# after a verdict on the same line survives.
def _review_lines:
  gsub("(?s)<!--.*?-->"; "")
  | split("\n")
  | map(gsub("(?i)^[\\s#*_]*verdict[\\s:*_]+(lgtm|comments|changes[_ ]requested)\\b[*_`]*"; ""))
  | map(select((_words | test("^(lgtm|comments|changes requested)?$")) | not));

def _is_heading: test("^\\s*#{1,6}\\s");

def _is_bracketed_slot:
  test("^[\\s*-]*(<[^<>]*>|\\[[^\\[\\]]*\\]|\\{+[^{}]*\\}+)[\\s.]*$");

# The prompts under each heading of the template in claude-code-review.yml, as
# `_words` renders them. test_review_substance.py reads that template and fails
# if a prompt there is missing here.
def _is_template_prompt:
  _words as $words
  | [ "brief overview 2 3 sentences",
      "what s done well",
      "vulnerabilities blocking high low",
      "critical issues blocking merge mark",
      "non blocking improvements these are comments not blockers",
      "coverage linting types patterns commits",
      "test quality insufficient testing is blocking",
      "docs completeness"
    ]
  | index([$words]) != null;

# Every word on the line is filler: "test", "TODO", "N/A", "review goes here".
def _is_filler:
  _words
  | test("^((test|tests|testing|todo|tbd|tba|fixme|xxx+|placeholder|dummy|sample|example|stub|lorem|ipsum|dolor|sit|amet|foo|bar|baz|qux|asdf|hello|world|n a|na|none|null|nil|undefined|string|text|content|insert|goes|here|this|is|a|an|the|your|my|review|rationale|verdict|markdown|[0-9]+)( |$))+$");

def has_substance:
  _review_lines
  | any(.[]; (_is_heading or _is_bracketed_slot or _is_template_prompt or _is_filler) | not);

# A comment that consists of its verdict alone is a person signing off by hand,
# which stays valid. One that carries other text, none of it substance, is not
# a review.
def is_placeholder_review:
  (_review_lines | length > 0) and (has_substance | not);
