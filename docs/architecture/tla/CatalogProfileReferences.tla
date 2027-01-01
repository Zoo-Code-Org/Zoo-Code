---- MODULE CatalogProfileReferences ----
(* Source: renameCatalogProfile and deleteCatalogProfile. Sink: the selected profile and mode mapping.
   Rename keeps references by identity. Delete clears references to the removed profile.
   Cost: one mutation with a matching or obsolete identity. *)
(* Result: base passed in 4 states. LeaveDeletedReferences failed ReferencesMatch in 4 states. *)
CONSTANT LeaveDeletedReferences
VARIABLES matches, profile, selected, mode, done
vars == <<matches, profile, selected, mode, done>>
Init == /\ matches \in BOOLEAN /\ profile = "original"
        /\ selected = TRUE /\ mode = TRUE /\ done = FALSE
Rename == /\ matches /\ ~done /\ profile' = "renamed" /\ done' = TRUE
          /\ UNCHANGED <<matches, selected, mode>>
Delete == /\ matches /\ ~done /\ profile' = "absent" /\ done' = TRUE
          /\ selected' = LeaveDeletedReferences /\ mode' = LeaveDeletedReferences
          /\ UNCHANGED matches
Spec == Init /\ [][Rename \/ Delete]_vars
ReferencesMatch == profile = "absent" => (~selected /\ ~mode)
StaleIdentityCannotMutate == ~matches => profile = "original"
====
