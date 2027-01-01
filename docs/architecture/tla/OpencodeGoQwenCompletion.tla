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
\* PR 3220 review in chat, findings 1, 3, 4, and 7 through 12.
\* Expectation: Haiku omits summaries and sends a sampling parameter.
\* Sources: Go catalog and reasoning setting. Sinks: both Anthropic SDK calls.
\* Failures: Haiku hides requested summaries or sends a sampling parameter.
\* Invariants: HaikuSummary and HaikuSampling.
\* Findings 4 and 7: the catalog advertises controls the request does not use.
\* Invariants: AdvertisedCacheTtl and AdvertisedBinaryControl.
\* Ratchet: 0 covered, 4 added, 5 gaps. The review preceded these invariants.
\* Gaps 8 through 10: Beam's default is unknown and this model omits Responses pricing and sampling.
\* Gaps 11 and 12: a request model cannot check wording.
\* Property gate: Opencode Go handler and catalog tests.
\* Replay: Haiku request and catalog assertions fail at the PR head.
\* TLC: 22 states pass and all seven variants fail. No additional defect found.
\* Cost: about five minutes for both provider models and their replays.
\* PR 3229 review in chat after rebase onto PR 3220.
\* Expectation: standard Kimi can lose its rates and Haiku can miss its 5x tier.
\* Source: Kimi model ID. Sink: parseOpencodeGoModel.
\* Source: Haiku input and cache counts. Sink: calculateApiCostAnthropic.
\* Failures: Kimi resolves without its rate. Haiku uses the wrong tier.
\* Invariants: KimiInputPrice and HaikuUsageTier.
\* Ratchet for this stack: one finding added (#1). The base covers #2 and #3.
\* Request, metadata, and PR findings outside this stack stay with their review.
\* TLC: 44 states pass. All nine fault configs fail their invariants.
\* Replay: four Haiku price cases and the standard Kimi lookup fail on the base.
\* The base rate and the Fast Kimi lookup pass on the base.
\* Cost: about four agent minutes for the model and replay after the rebase.
\* Result: the model found no other defect. It checks the local contract.
\* PR 3229 publishing review in chat. Qwen can also miss its declared tier.
\* Expectation: the shared fix selects 3x for Qwen 3.7 Plus above 256K.
\* Source: Qwen input and cache counts. Sink: calculateApiCostAnthropic.
\* Invariant: QwenUsageTier. Ratchet: 0 covered, 1 added, 0 gaps.
\* Replay: the Qwen cost test fails when the shared tier calculation is removed.
\* TLC: 47 states pass and all ten fault configs fail.
\* Cost: about two agent minutes. The model found no other defect.
CONSTANTS Boundary, SdkLimit
VARIABLE source
Domain == [model : {"qwen4-max", "qwen3.7-max", "qwen3.8-max"},
           slider : {0, 2048, 16384, 16385, 262144}]
HaikuDomain == [model : {"claude-haiku-5-5"}, stream : BOOLEAN, reasoning : BOOLEAN]
CatalogDomain == [model : {"claude-haiku-5-5", "longcat-2.5", "iceman-contributor-free"}]
KimiDomain == [model : {"kimi-k3.1-pro", "kimi-k3.1-pro-fast"}]
HaikuUsage == [model : {"claude-haiku-5-5"}, input : {99997, 99998, 99999, 100000, 100001},
               write : {0, 1}, read : {0, 1}]
QwenUsage == [model : {"qwen3.7-plus"}, input : {255998, 255999, 256000},
              write : {1}, read : {1}]
Inputs == Domain \cup HaikuDomain \cup CatalogDomain \cup KimiDomain \cup HaikuUsage \cup QwenUsage
Init == source \in Inputs
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == Boundary[source]
ReasoningControls == (source \in Domain /\ source.model = "qwen4-max") => ~sink.offersReasoning
AcceptedLimit == source \in Domain => /\ sink.tokens <= SdkLimit
                 /\ (source.slider = 0 => sink.tokens = 16384)
                 /\ (source.slider \in 1..16384 => sink.tokens = source.slider)
HaikuSummary == source \in HaikuDomain =>
    sink.summary = (source.stream /\ source.reasoning)
HaikuSampling == source \in HaikuDomain => ~sink.temperature
AdvertisedCacheTtl == (source \in CatalogDomain /\ source.model = "claude-haiku-5-5") => ~sink.oneHour
AdvertisedBinaryControl == source \in CatalogDomain =>
    sink.offersBinary = (source.model = "claude-haiku-5-5")
KimiInputPrice == source \in KimiDomain =>
    sink.inputPrice = (IF source.model = "kimi-k3.1-pro" THEN 2 ELSE 4)
HaikuUsageTier == source \in HaikuUsage =>
    sink.multiplier = (IF source.input + source.write + source.read > 100000 THEN 5 ELSE 1)
QwenUsageTier == source \in QwenUsage =>
    sink.multiplier = (IF source.input + source.write + source.read > 256000 THEN 3 ELSE 1)
====
