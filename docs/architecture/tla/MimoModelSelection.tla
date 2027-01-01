\* Sources: saved apiModelId and LiteLLM model aliases or routed IDs.
\* Sinks: MimoHandler chat and completion requests, useSelectedModel, and getModelId.
\* Sink: isLiteLLMPreserveReasoningModel must retain reasoning for both MiMo generations.
\* Failure: a retired ID reaches a request or disagrees with the displayed model.
\* Failure: a V2.6 catalog entry restores tiered pricing or a gateway drops reasoning.
\* Expected: the reviewed code fails for legacy IDs and the V2.6 gateway routes.
\* Review: Zoo-Code #3219, summary findings #2, #5, #6, #7, and #8.
\* Ratchet: 1 covered (#3 by the request invariant), 5 added (#2, #5–#8), 3 gaps (#4, #9, #10).
\* Gaps: subscription terms, saved-profile wording, and PR references are editorial checks.
\* Replay: the handler and webview failed for both retired IDs. LiteLLM failed for all three V2.6 IDs.
\* Restoring longContextPricing on V2.6 Pro failed the catalog property test.
\* Result: 37 states pass. All four defect configs fail. No additional defect was found.
\* Cost: about six minutes for modeling, replay, and verification. Both spec gates take about five seconds.

---- MODULE MimoModelSelection ----
CONSTANT Defect
VARIABLE input

Current == {"pro", "flash", "ultraspeed"}
Legacy == {"oldPro", "oldStandard"}
Models == Current \cup Legacy \cup {"custom", "unset"}
Replacement == [m \in Legacy |-> IF m = "oldPro" THEN "pro" ELSE "flash"]
Expected(m, reader) ==
    IF m \in Legacy THEN Replacement[m]
    ELSE IF m = "unset" /\ reader # "settings" THEN "pro" ELSE m
Selected(m, reader) ==
    IF m \in Legacy /\ Defect \in {"Legacy", reader} THEN m ELSE Expected(m, reader)
Metadata(m) == IF m \in Current THEN m ELSE "pro"

Init ==
    \/ input \in [sink : {"chat", "completion", "webview", "settings"}, model : Models]
    \/ input \in [sink : {"gateway"}, model : Models \ {"unset"}]
    \/ input \in [sink : {"catalog"}, model : Current]

SelectionMatches ==
    input.sink \in {"chat", "completion", "webview", "settings"} =>
      /\ Selected(input.model, input.sink) = Expected(input.model, input.sink)
      /\ (input.sink # "settings" =>
             Metadata(Selected(input.model, input.sink)) = Metadata(Expected(input.model, input.sink)))

ReasoningSurvives ==
    input.sink = "gateway" =>
      (input.model \in (Legacy \cup (IF Defect = "Reasoning" THEN {} ELSE Current)))
      = (input.model \in Legacy \cup Current)

PriceFields == {"input", "output", "cacheRead", "cacheWrite"} \cup
               (IF Defect = "TieredPricing" THEN {"longContext"} ELSE {})
FlatPricing == input.sink = "catalog" => "longContext" \notin PriceFields

Next == UNCHANGED input
Spec == Init /\ [][Next]_input
====
