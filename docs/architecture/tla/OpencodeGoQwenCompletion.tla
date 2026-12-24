---- MODULE OpencodeGoQwenCompletion ----
EXTENDS Naturals
\* Sources: getOpencodeGoModelInfo and OpencodeGoHandler.resolveModel.
\* Sinks: the reasoning controls and the SDK request in completePrompt.
\* Expectation: removing the flags can expose the SDK limit. No other defect is expected.
\* Failures: the UI offers an unsupported control; the SDK rejects a token limit.
\* Invariants: ReasoningControls and AcceptedLimit.
\* PR 3133 review in chat, finding 1: 0 covered, 1 added, 0 gaps.
\* The review preceded the first invariant.
\* Cost: about six agent minutes for the model and both rounds of replay.
\* TLC: 15 states pass. Unfixed, FlagsOnly, and Qwen4Only fail their invariants.
\* Replay: four handler cases fail before the fix. The SDK rejects 200000
\* and 262144 before fetch. A stub fetch receives the 16384-token request.
\* Property gate: catalog and handler tests cover the two sinks.
\* Follow-up replay: nine handler cases fail with the Qwen4-only cap.
\* Result: no additional defect or false alarm.
\* Follow-up in chat: the model ID guard leaves older Qwen defaults above the SDK limit.
\* Expectation: the shared entry point must apply the limit to all three IDs.
CONSTANTS Boundary, SdkLimit
VARIABLE source
Domain == [model : {"qwen4-max", "qwen3.7-max", "qwen3.8-max"},
           slider : {0, 2048, 16384, 16385, 262144}]
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == Boundary[source]
ReasoningControls == source.model = "qwen4-max" => ~sink.offersReasoning
AcceptedLimit == /\ sink.tokens <= SdkLimit
                 /\ (source.slider = 0 => sink.tokens = 16384)
                 /\ (source.slider \in 1..16384 => sink.tokens = source.slider)
====
