---- MODULE OpenAiChatLatest ----
\* PR 3220 review in chat, findings 2 and 5 and the temperature check.
\* Expectation: the current budget is 80000 and the request sends temperature.
\* Sources: model catalog and temperature setting.
\* Sinks: OpenAiNativeHandler.createMessage and completePrompt request bodies.
\* Failures: the request overrides vendor sampling or cuts the output budget.
\* Invariants: VendorSampling and FullOutputBudget.
\* Ratchet: 0 covered, 1 added, 1 gap for numbered findings.
\* Finding 2 is a test coverage gap. The review preceded the first invariant.
\* Property gate: native handler requests and OpenAI catalog tests.
\* Replay: the PR head sends 80000. The property checks both request paths.
\* TLC: four states pass and both variants fail. No additional defect found.
\* Cost: about five minutes for both provider models and their replays.
\* PR 3220 re-check in chat, 1 added. The earlier prose gap is recorded in the Go spec.
\* Expectation: the reservation is 80000 when the request asks for 128000.
\* Source: getModelMaxOutputTokens with format omitted by Task, TaskHeader,
\* and ThinkingBudget. Sink: the output reservation used by these readers.
\* Failure: context management reserves fewer output tokens than the request.
\* Replay: api.spec.ts returns 80000 before the fix and 128000 after it.
\* TLC: four states pass and all three variants fail. No additional defect found.
\* Cost: about two minutes for this ratchet and its checks.
CONSTANT Boundary
VARIABLE source
Domain == [stream : BOOLEAN, customTemperature : BOOLEAN]
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
VendorSampling == ~Boundary[source].temperature
FullOutputBudget == Boundary[source].tokens = 128000
ConsistentReservation == Boundary[source].reserved = Boundary[source].tokens
====
