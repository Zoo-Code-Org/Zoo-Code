---- MODULE ProviderCatalogSelection ----
EXTENDS Naturals
(* Source: selected profile ID. Sink: resolveProviderProfile.
   Expect missing, invalid and duplicate IDs to resolve to no credentials. *)
(* Cost: one resolution with bounded counts. Profile schema is an oracle.
   Source tests check the selected endpoint and key together. *)
(* Result: base passed with 12 states. Fallback violated BoundSelection in 7 states. *)
(* Review ratchet: an unrelated save clearing an unavailable selected ID failed PreserveSelection in 10 states. *)
CONSTANTS Fallback, DropUnavailableSelection
VARIABLES matches, valid, result, selection
vars == <<matches, valid, result, selection>>
Init == /\ matches \in 0..2 /\ valid \in BOOLEAN /\ result = "pending" /\ selection = "selected"
Resolve == /\ result = "pending"
           /\ result' = IF matches = 1 /\ valid THEN "selected"
                        ELSE IF Fallback THEN "previous" ELSE "unavailable"
           /\ UNCHANGED <<matches, valid, selection>>
(* An unrelated save keeps a selected ID while its entry is present. *)
Save == /\ matches = 1 /\ ~valid
        /\ selection' = IF DropUnavailableSelection THEN "none" ELSE selection
        /\ UNCHANGED <<matches, valid, result>>
Spec == Init /\ [][Resolve \/ Save]_vars
PreserveSelection == selection = "selected"
BoundSelection == result = "pending" \/
                  result = IF matches = 1 /\ valid THEN "selected" ELSE "unavailable"
====
