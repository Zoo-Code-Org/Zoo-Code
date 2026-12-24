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
\* PR 3133 review in chat: 0 covered, 1 added, 3 gaps.
\* Expectation: no new runtime defect. The new ID must share the Fable 5.2 request rules.
\* Finding 5 adds Mythos to the header and tool-choice rules.
\* Gaps: findings 2 and 3 cover text. Finding 4 covers catalog assertions.
\* Cost: about two agent minutes for the extension and replay.
\* TLC: 60 states pass. The header, choice, and MissingMythos configs fail.
\* Replay: removing the Mythos beta header fails all three Mythos request cases.
\* Property gate: shared Fable and Mythos limits, pricing, and reasoning tests pass.
\* Result: no new runtime defect or false alarm.
\* The review preceded the extension of the invariants.
\* PR 3143 review in chat: 0 covered, 4 added (#1 through #4), 6 gaps.
\* BedrockClaude52 covers #3 and #4. Gaps #5 through #10 concern integration, docs, or duplicate tests.
\* Vertex sources: getModel and getAnthropicProviderReasoning.
\* Vertex sinks: SDK requests from createMessage and completePrompt.
\* Failure: Vertex omits the beta header or drop_block for a binding model.
\* Invariant: both Vertex paths send both fields for binding models.
\* Expectation: the old paths fail this rule. The review preceded the spec extension.
\* Cost: about two minutes to extend and replay. TLC checked 66 states.
\* The base passed and all six fault configs failed.
\* Vertex request tests failed on each missing header path and passed after the fix.
\* No new defect or false alarm was found. These checks use no live Vertex calls.
CONSTANT RequestBoundary
VARIABLE source
BoundModels == {"fable52", "mythos52"}
Models == BoundModels \cup {"fable51", "opus5", "sonnet45"}
DirectInputs == [route : {"directStream"}, model : Models, choice : {"required", "named", "omitted", "none"},
           parallel : {"unset", "on", "off"}]
VertexInputs == [route : {"vertexStream", "vertexCompletion"},
                 model : BoundModels \cup {"fable51"}, choice : {"omitted"}, parallel : {"unset"}]
Domain == DirectInputs \cup VertexInputs
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == RequestBoundary[source]
HeaderScope == sink.bindingBeta = (source.model \in BoundModels)
ForcedChoice == source.route = "directStream" /\ source.model \in (BoundModels \cup {"fable51"}) /\ source.choice \in {"required", "named"}
                => sink.choice = "auto" /\ sink.disableParallel = (source.parallel = "off")
VertexBindingBody == source.route # "directStream"
                     => sink.dropsBlock = (source.model \in BoundModels)
====
