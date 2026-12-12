---- MODULE OpenAiChatTemperatureMC ----
\* Sabotage switches alter one value rule per run.
\* HonorNonStreamMirror = FALSE models the pre-fix code of issue 454:
\* the non-streaming branch omits temperature on every request.
EXTENDS OpenAiChatTemperature
CONSTANTS HonorNonStreamMirror, HonorSupportsGuard, HonorUnsetOmit, HonorR1Default
ParameterOracle == [s \in Domain |->
    [temperature |-> IF ~HonorNonStreamMirror /\ s.streaming = "off" THEN "unset"
                     ELSE IF s.supportsTemperature = "off" /\ HonorSupportsGuard THEN "unset"
                     ELSE IF s.temperature # "unset" THEN s.temperature
                     ELSE IF s.r1 /\ HonorR1Default THEN "deepseek"
                     ELSE IF HonorUnsetOmit THEN "unset"
                     ELSE "zero"]]
====
