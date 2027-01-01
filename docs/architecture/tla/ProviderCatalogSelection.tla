---- MODULE ProviderCatalogSelection ----
EXTENDS Naturals
(* Source: selected profile ID. Sink: resolveProviderProfile.
   Expect missing, invalid and duplicate IDs to resolve to no credentials. *)
(* Cost: one resolution with bounded counts. Profile schema is an oracle.
   Source tests check the selected endpoint and key together. *)
(* Result: base passed in 18 distinct states. Fallback failed in 10 states. *)
(* Review ratchet: an unrelated save clearing an unavailable selected ID failed PreserveSelection in 16 states. *)
CONSTANTS Fallback, DropUnavailableSelection
VARIABLES matches, kind, result, selection
vars == <<matches, kind, result, selection>>
Init == /\ matches \in 0..2 /\ kind \in {"bound", "seed", "unbound"} /\ result = "pending" /\ selection = "selected"
Expected == CASE matches = 1 /\ kind = "bound" -> "selected"
              [] matches = 1 /\ kind = "seed" -> "keyless"
              [] OTHER -> "unavailable"
Resolve == /\ result = "pending"
           /\ result' = IF Fallback /\ Expected = "unavailable" THEN "previous" ELSE Expected
           /\ UNCHANGED <<matches, kind, selection>>
(* An unrelated save keeps a selected ID while its entry is present. *)
Save == /\ matches = 1 /\ kind = "unbound"
        /\ selection' = IF DropUnavailableSelection THEN "none" ELSE selection
        /\ UNCHANGED <<matches, kind, result>>
Spec == Init /\ [][Resolve \/ Save]_vars
PreserveSelection == selection = "selected"
BoundSelection == result = "pending" \/
                  result = Expected
====
