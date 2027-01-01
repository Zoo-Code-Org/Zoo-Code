---- MODULE OpencodeGoQwenCompletionMC ----
EXTENDS OpencodeGoQwenCompletion
CONSTANT Fault
DefaultTokens(model) == CASE model = "qwen3.7-max" -> 65536
                          [] model = "qwen3.8-max" -> 131072
                          [] Fault = "unfixed" -> 8192
                          [] OTHER -> 200000
Requested(s) == IF s.slider = 0 THEN DefaultTokens(s.model) ELSE s.slider
RequestBoundary == [s \in Inputs |->
    IF s \in HaikuDomain THEN
        [summary |-> Fault # "haikuNoSummary" /\ s.stream /\ s.reasoning,
         temperature |-> Fault = "haikuTemperature"]
    ELSE IF s \in CatalogDomain THEN
        [oneHour |-> Fault = "haikuCache",
         offersBinary |-> s.model = "claude-haiku-5-5" \/ Fault = "inertControls"]
    ELSE IF s \in KimiDomain THEN
        [inputPrice |-> IF s.model = "kimi-k3.1-pro-fast" THEN 4
                        ELSE IF Fault = "missingKimi" THEN 0 ELSE 2]
    ELSE IF s \in HaikuUsage THEN
        [multiplier |-> IF Fault # "haikuBaseRate" /\ s.input + s.write + s.read > 100000
                        THEN 5 ELSE 1]
    ELSE IF s \in QwenUsage THEN
        [multiplier |-> IF Fault # "qwenBaseRate" /\ s.input + s.write + s.read > 256000
                        THEN 3 ELSE 1]
    ELSE
    [offersReasoning |-> Fault = "unfixed" /\ s.model = "qwen4-max",
     tokens |-> IF (Fault \notin {"unfixed", "flagsOnly", "qwen4Only"} \/ (Fault = "qwen4Only" /\ s.model = "qwen4-max"))
                   /\ Requested(s) > 16384 THEN 16384 ELSE Requested(s)]]
====
