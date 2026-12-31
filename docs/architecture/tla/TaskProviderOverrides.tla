---- MODULE TaskProviderOverrides ----
(* Source: splitTaskConfiguration. Sink: createTask.
   A partial endpoint or credential override must never use saved provider settings.
   Cost: four input kinds. Parser and selected-profile resolution are oracles. *)
(* Result: base passed in 8 states. MergeRouting failed SeparateRouting in 7 states. *)
CONSTANT MergeRouting
VARIABLES input, supplier
vars == <<input, supplier>>
Init == /\ input \in {"named", "tuning", "routing", "explicit"}
        /\ supplier = "pending"
Resolve == /\ supplier = "pending"
           /\ supplier' = CASE input = "named" -> "named"
                            [] input = "tuning" -> "selected"
                            [] input = "explicit" -> "inline"
                            [] OTHER -> IF MergeRouting THEN "selected" ELSE "unavailable"
           /\ UNCHANGED input
Spec == Init /\ [][Resolve]_vars
SeparateRouting == input = "routing" => supplier \in {"pending", "unavailable"}
====
