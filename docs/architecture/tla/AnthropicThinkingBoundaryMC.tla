---- MODULE AnthropicThinkingBoundaryMC ----
EXTENDS AnthropicThinkingBoundary
CONSTANT Fault
Boundary == [s \in Domain |->
    [bindingBeta |-> \/ Fault = "header"
                     \/ /\ s.model \in BoundModels
                        /\ ~(Fault = "missingMythos" /\ s.model = "mythos52")
                        /\ Fault # s.route,
     dropsBlock |-> s.route # "directStream" /\ s.model \in BoundModels /\ Fault # "dropBlock",
     choice |-> IF s.model \in (BoundModels \cup {"fable51"}) /\ s.choice \in {"required", "named"}
                   /\ ~(Fault = "choice" /\ s.model = "fable52") THEN "auto" ELSE s.choice,
     disableParallel |-> s.parallel = "off"]]
====
