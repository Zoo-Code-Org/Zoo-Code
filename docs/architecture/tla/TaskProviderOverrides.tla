---- MODULE TaskProviderOverrides ----
(* Source: splitTaskConfiguration. Sink: createTask.
   A partial endpoint or credential override must never use saved provider settings.
   Cost: four input kinds. Parser and selected-profile resolution are oracles. *)
(* Result: base passed in 10 states. MergeRouting failed in 7 states, and DropTuning failed in 9 states. *)
CONSTANTS MergeRouting, DropTuning
VARIABLES input, supplier, tuning, reopened
vars == <<input, supplier, tuning, reopened>>
Init == /\ input \in {"named", "tuning", "routing", "explicit"}
        /\ supplier = "pending" /\ tuning = FALSE /\ reopened = FALSE
Resolve == /\ supplier = "pending"
           /\ supplier' = CASE input = "named" -> "named"
                            [] input = "tuning" -> "selected"
                            [] input = "explicit" -> "inline"
                            [] OTHER -> IF MergeRouting THEN "selected" ELSE "unavailable"
           /\ tuning' = (input \in {"named", "tuning"})
           /\ UNCHANGED <<input, reopened>>
Reopen == /\ supplier \in {"named", "selected"} /\ ~reopened
          /\ reopened' = TRUE /\ tuning' = (tuning /\ ~DropTuning)
          /\ UNCHANGED <<input, supplier>>
Spec == Init /\ [][Resolve \/ Reopen]_vars
RestoreTuning == reopened => tuning
SeparateRouting == input = "routing" => supplier \in {"pending", "unavailable"}
====
