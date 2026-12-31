---- MODULE ProviderCatalogSelection ----
EXTENDS Naturals
(* Source: selected profile ID. Sink: resolveProviderProfile.
   Expect missing, invalid and duplicate IDs to resolve to no credentials. *)
(* Cost: one resolution with bounded counts. Profile schema is an oracle.
   Replacement must keep the selected endpoint and key together. *)
(* Result: base passed with 12 states. Fallback violated BoundSelection in 7 states. *)
CONSTANT Fallback
VARIABLES matches, valid, result
vars == <<matches, valid, result>>
Init == /\ matches \in 0..2 /\ valid \in BOOLEAN /\ result = "pending"
Resolve == /\ result = "pending"
           /\ result' = IF matches = 1 /\ valid THEN "selected"
                        ELSE IF Fallback THEN "previous" ELSE "unavailable"
           /\ UNCHANGED <<matches, valid>>
Spec == Init /\ [][Resolve]_vars
BoundSelection == result = "pending" \/
                  result = IF matches = 1 /\ valid THEN "selected" ELSE "unavailable"
====
