---- MODULE AnthropicThinkingBoundaryMC ----
EXTENDS AnthropicThinkingBoundary
CONSTANT Fault
Boundary == [s \in Domain |->
    [bindingBeta |-> IF Fault = "header" THEN TRUE ELSE s.model = "fable52",
     choice |-> IF s.model \in {"fable51", "fable52"} /\ s.choice \in {"required", "named"}
                   /\ ~(Fault = "choice" /\ s.model = "fable52") THEN "auto" ELSE s.choice,
     disableParallel |-> s.parallel = "off"]]
====
