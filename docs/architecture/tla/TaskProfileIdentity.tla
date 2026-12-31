---- MODULE TaskProfileIdentity ----
(* Source: computeHistoryDelta after a profile switch. Sink: restored identity.
   Expect a name change to replace or clear the old profile ID.
   Cost: one switch, two choices for whether the new ID is known. *)
(* Result: base passed in 4 states. RetainOldId violated the invariant in 3 states. *)
CONSTANT RetainOldId
VARIABLES name, id, target
vars == <<name, id, target>>
Init == /\ name = "a" /\ id = "a" /\ target \in {"b", ""}
Switch == /\ name = "a" /\ name' = "b"
          /\ id' = IF RetainOldId THEN id ELSE target
          /\ UNCHANGED target
Spec == Init /\ [][Switch]_vars
IdentityMatches == name = "b" => id = target
====
