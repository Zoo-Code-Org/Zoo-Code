---- MODULE TaskProfileIdentity ----
(* Source: computeHistoryDelta after a profile switch. Sink: restored identity.
   Expect a name change to replace or clear the old profile ID.
   Cost: one switch, two choices for whether the new ID is known. *)
(* Result: base passed in 6 states. RetainOldId failed in 3 states, and RebindOnAuth failed in 4 states. *)
CONSTANTS RetainOldId, RebindOnAuth
VARIABLES name, id, target, model, authApplied
vars == <<name, id, target, model, authApplied>>
Init == /\ name = "a" /\ id = "a" /\ target \in {"b", ""} /\ model = "task-model" /\ authApplied = FALSE
Switch == /\ ~authApplied /\ name = "a" /\ name' = "b"
          /\ id' = IF RetainOldId THEN id ELSE target
          /\ UNCHANGED <<target, model, authApplied>>
(* Zoo token housekeeping may rebuild the client but keeps the task snapshot. *)
AuthMaintenance == /\ name = "a" /\ ~authApplied /\ authApplied' = TRUE
                   /\ id' = IF RebindOnAuth THEN "saved-profile" ELSE id
                   /\ model' = IF RebindOnAuth THEN "saved-model" ELSE model
                   /\ UNCHANGED <<name, target>>
Spec == Init /\ [][Switch \/ AuthMaintenance]_vars
AuthKeepsTask == authApplied => id = "a" /\ model = "task-model"
IdentityMatches == name = "b" => id = target
====
