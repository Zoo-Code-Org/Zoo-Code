---- MODULE OpencodeGoQwenCompletionMC ----
EXTENDS OpencodeGoQwenCompletion
CONSTANT Fault
DefaultTokens(model) == CASE model = "qwen3.7-max" -> 65536
                          [] model = "qwen3.8-max" -> 131072
                          [] Fault = "unfixed" -> 8192
                          [] OTHER -> 200000
Requested(s) == IF s.slider = 0 THEN DefaultTokens(s.model) ELSE s.slider
RequestBoundary == [s \in Domain |->
    [offersReasoning |-> Fault = "unfixed" /\ s.model = "qwen4-max",
     tokens |-> IF (Fault = "none" \/ (Fault = "qwen4Only" /\ s.model = "qwen4-max"))
                   /\ Requested(s) > 16384 THEN 16384 ELSE Requested(s)]]
====
