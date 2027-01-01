---- MODULE OpenAiChatLatestMC ----
EXTENDS OpenAiChatLatest
CONSTANT Fault
RequestBoundary == [s \in Domain |->
    [temperature |-> Fault = "temperature",
     tokens |-> IF Fault = "clamped" THEN 80000 ELSE 128000,
     reserved |-> IF Fault \in {"clamped", "formatGuard"} THEN 80000 ELSE 128000]]
====
