#!/usr/bin/env bash
set -euo pipefail

: "${CANDIDATE_SHA:?}"
: "${EVAL_OUT:?}"
: "${GITHUB_STEP_SUMMARY:?}"

# A side publishes this completion marker only after its full run finishes.
# Do not turn partial traces into a valid report.
# Source and sink model: docs/architecture/tla/EvalWorkflow.tla, SummaryBound.
report="$EVAL_OUT/side-results.json"
if ! test -f "$report"; then
    echo 'Evaluation failed before it published complete results. Check the logs and available traces.' >> "$GITHUB_STEP_SUMMARY"
    exit 1
fi

test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"
jq -e --arg sha "$CANDIDATE_SHA" '
    .pins.commit == $sha and .pins.side == "candidate" and
    .pins.suiteId == "coding-basic-v1" and
    (.runs | length == 15) and
    ([.runs[].fixtureName] | unique | sort) ==
      ["clamp-range", "deep-get", "format-bytes", "parse-csv-line", "slugify-text"] and
    ([.runs | group_by(.fixtureName)[] | ([.[].repIndex] | sort) == [0, 1, 2]] | all) and
    ([.runs[].outcome.outcome |
      . == "correct" or . == "incorrect" or . == "timed-out" or
      . == "grading-failure" or . == "infrastructure-failure"] | all)
' "$report" > /dev/null

# Only fixed fixture names, numeric values, and known outcomes enter Markdown.
# Arbitrary model output and failure messages stay out of the workflow summary.
summary="$EVAL_OUT/candidate-report.md"
{
    printf '# Coding task evaluation\n\nCandidate commit: `%s`\n\n' "$CANDIDATE_SHA"
    printf 'Candidate results only. No approved baseline comparison is available.\n\n'
    printf 'Results are advisory. This workflow does not publish a release or promote a baseline.\n\n'
    printf '| Fixture | Correct | Incorrect | Timed out | Grading failure | Infrastructure failure |\n'
    printf '| --- | --- | --- | --- | --- | --- |\n'
    jq -r '
      .runs | group_by(.fixtureName)[] |
      [.[0].fixtureName,
       ([.[] | select(.outcome.outcome == "correct")] | length),
       ([.[] | select(.outcome.outcome == "incorrect")] | length),
       ([.[] | select(.outcome.outcome == "timed-out")] | length),
       ([.[] | select(.outcome.outcome == "grading-failure")] | length),
       ([.[] | select(.outcome.outcome == "infrastructure-failure")] | length)] |
      "| " + (map(tostring) | join(" | ")) + " |"
    ' "$report"
    printf '\nEach fixture has three attempts. Small samples do not establish statistical significance.\n'
    printf '\nToken use, tool calls, duration, accounting status, and cost availability are in side-results.json.\n'
    printf '\nCost estimates remain unavailable until the price table contains maintained rates.\n'
} > "$summary"
cat "$summary" >> "$GITHUB_STEP_SUMMARY"
