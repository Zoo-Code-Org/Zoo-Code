---- MODULE AnthropicThinkingBoundaryMC ----
EXTENDS AnthropicThinkingBoundary
CONSTANT Fault
Boundary == [s \in Domain |->
    [bindingBeta |-> IF Fault = "header" THEN TRUE ELSE (s.model \in BoundModels /\ ~(Fault = "missingMythos" /\ s.model = "mythos52")),
     choice |-> IF s.model \in (BoundModels \cup {"fable51"}) /\ s.choice \in {"required", "named"}
                   /\ ~(Fault = "choice" /\ s.model = "fable52") THEN "auto" ELSE s.choice,
     disableParallel |-> s.parallel = "off"]]
====
