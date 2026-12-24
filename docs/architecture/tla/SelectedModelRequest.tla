---- MODULE SelectedModelRequest ----
\* Source: saved model selections. Sinks: createMessage, completePrompt, and Task.attemptApiRequestWithActiveApi.
\* Failures: dispatch a default for an explicit selection, reject a valid wire route, or auto-retry a selection error.
\* Invariants: ExplicitSelection and SelectionErrorPauses. Catalog and route resolution are input oracles.
\* Expected: the rebased PR loses valid Bedrock routes, substitutes defaults, and retries selection errors.
\* PR #2834 review summary preceded this spec. Covered: 0; added: 5 (#1-5); gaps: 10 (#6-15).
\* Gaps cover routing details, test assertions and structure, code cleanup, error text, and documentation.
\* BedrockErgo models routing validity. This spec checks dispatch after the route has been resolved.
\* Gate: the fixed config passes with 28 states. All four fault configs fail.
\* Replays: both request paths fail on the rebased PR. Removing the retry exclusion reaches backoff.
\* Property tests: provider request matrices and the Task manual retry matrix.
\* Findings: the known review failures recur. No additional model defect was found.
\* Cost: about six minutes for the spec, replays, and focused checks.
\* Follow-up on PR #2834: inherited properties must fail the same check as other unknown IDs.
\* Expected: a lookup that includes inherited properties accepts an ID such as toString.
\* Follow-up adds one modeled finding and two gaps. Both request paths rejected inherited IDs after the fix.
\* The catalog lookup is still an oracle. The Gemini fixture and error wording need code tests or review.
CONSTANT Fault
VARIABLE input

\* The wire route can differ from the selection when the provider applies routing or a deployment override.
Kinds == {"unset", "registered", "bedrockCatalog", "bedrockTyped", "custom", "unknown", "inherited"}
Init ==
    input \in [kind: Kinds, entry: {"stream", "completion"}, auto: BOOLEAN]

Next == UNCHANGED input

Dispatch ==
    CASE input.kind = "unset" -> "default"
      [] input.kind = "inherited" /\ Fault = "inheritedLookup" -> "route"
      [] input.kind \in {"unknown", "inherited"} -> IF Fault = "substitute" THEN "default" ELSE "reject"
      [] input.kind \in {"bedrockCatalog", "bedrockTyped"} /\ Fault = "bedrockGuard" -> "reject"
      [] OTHER -> "route"

ExplicitSelection ==
    CASE input.kind = "unset" -> Dispatch = "default"
      [] input.kind \in {"unknown", "inherited"} -> Dispatch = "reject"
      [] OTHER -> Dispatch = "route"

AutoRetry == input.entry = "stream" /\ input.auto /\ Dispatch = "reject" /\ Fault = "retry"
SelectionErrorPauses == Dispatch = "reject" => ~AutoRetry
====
