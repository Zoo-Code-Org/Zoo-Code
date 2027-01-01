---- MODULE OpencodeGoQwenCompletionMC ----
EXTENDS OpencodeGoQwenCompletion
CONSTANT Fault
DefaultTokens(model) == CASE model = "qwen3.7-max" -> 65536
                          [] model = "qwen3.8-max" -> 131072
                          [] Fault = "unfixed" -> 8192
                          [] OTHER -> 200000
Requested(s) == IF s.slider = 0 THEN DefaultTokens(s.model) ELSE s.slider
RequestBoundary == [s \in (Domain \cup HaikuDomain \cup CatalogDomain) |->
    IF s \in HaikuDomain THEN
        [summary |-> Fault # "haikuNoSummary" /\ s.stream /\ s.reasoning,
         temperature |-> Fault = "haikuTemperature"]
    ELSE IF s \in CatalogDomain THEN
        [oneHour |-> Fault = "haikuCache",
         offersBinary |-> s.model = "claude-haiku-5-5" \/ Fault = "inertControls"]
    ELSE
    [offersReasoning |-> Fault = "unfixed" /\ s.model = "qwen4-max",
     tokens |-> IF (Fault \notin {"unfixed", "flagsOnly", "qwen4Only"} \/ (Fault = "qwen4Only" /\ s.model = "qwen4-max"))
                   /\ Requested(s) > 16384 THEN 16384 ELSE Requested(s)]]
====
