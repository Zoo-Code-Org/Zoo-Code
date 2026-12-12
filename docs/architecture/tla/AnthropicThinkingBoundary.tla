---- MODULE AnthropicThinkingBoundary ----
\* Source: model and tool metadata in AnthropicHandler.createMessage. Sink: SDK request.
\* Expectation: no new runtime defect; missing tests permit header and tool-choice regressions.
\* Failures: another model receives the binding beta; Fable sends a forced tool choice.
\* Invariants: HeaderScope and ForcedChoice. The SDK is an oracle; no API call is modeled.
\* PR 2937 review supplied in chat, no thread URL: 0 covered, 2 added, 3 gap.
\* Gaps: finding 3 is a misleading test name; finding 4 is an aliased assertion;
\* finding 5 is a TypeScript boundary. These need code review and real-code tests.
\* The review was read before the first invariant; a blind first pass was not possible.
\* Property gate: model matrix in anthropic.spec.ts; clone check in truncation.spec.ts.
\* Cost: about 6 agent minutes; TLC gate takes about 1 second for three configs.
\* Results: 48 states pass; header and choice sabotage configs fail their invariants.
\* Replays: header leakage fails 3 cases; omitted 5.2 normalization fails 7 cases.
\* An in-place signature edit fails the cloned fixture assertion. All mutations were removed.
\* Real-code gate: 160 tests, src types, and test-file lint pass; suppression counts are unchanged.
\* Null result: no new runtime defect or false alarm. The model does not prove code correctness.
\* Simplification: one input variable; derive the sink from the boundary oracle.
CONSTANT RequestBoundary
VARIABLE source
Models == {"fable51", "fable52", "opus5", "sonnet45"}
Domain == [model : Models, choice : {"required", "named", "omitted", "none"},
           parallel : {"unset", "on", "off"}]
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == RequestBoundary[source]
HeaderScope == sink.bindingBeta = (source.model = "fable52")
ForcedChoice == source.model \in {"fable51", "fable52"} /\ source.choice \in {"required", "named"}
                => sink.choice = "auto" /\ sink.disableParallel = (source.parallel = "off")
====
