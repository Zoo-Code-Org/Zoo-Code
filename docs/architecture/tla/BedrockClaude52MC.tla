---- MODULE BedrockClaude52MC ----
EXTENDS BedrockClaude52
CONSTANT Fault

Boundary == [s \in Domain |->
    [globalProfile |-> s.global /\ ~(Fault = "noGlobal" /\ s.model = "mythos52"),
     thinking |-> IF ~s.reasoning THEN "omitted"
                  ELSE IF Fault = "noReasoning" /\ s.model = "mythos52" THEN "omitted"
                  ELSE "adaptive",
     temperature |-> FALSE]]
====
