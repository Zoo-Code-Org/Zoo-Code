---- MODULE ProviderCatalogFence ----
(* Source: settings form revision and ProviderCatalogStore.reset and update. Sink: the encrypted write.
   Expect an old snapshot to lose write authority after reset reserves. *)
(* Cost: one reset and one stale writer. The lock and file durability are oracles.
   An uncertain write may persist or leave the previous secret. *)
(* A settings form keeps its original revision until it reads a new profile snapshot. *)
(* Result: base passed in 6 states. Both fault variants violated RejectStale in 5 states. *)
CONSTANTS SkipReservation, ReplaceFormRevision
VARIABLES reservation, secret, phase, peerWrote
vars == <<reservation, secret, phase, peerWrote>>
Init == /\ reservation = "old" /\ secret = "old"
        /\ phase = "ready" /\ peerWrote = FALSE
Reserve == /\ phase = "ready" /\ phase' = "pending"
           /\ reservation' = IF SkipReservation THEN "old" ELSE "reset"
           /\ UNCHANGED <<secret, peerWrote>>
Settle == /\ phase = "pending" /\ phase' = "settled"
          /\ secret' \in {"old", "reset"} /\ UNCHANGED <<reservation, peerWrote>>
TryStale == /\ phase = "settled" /\ phase' = "done"
            /\ peerWrote' = (ReplaceFormRevision \/ reservation = "old")
            /\ UNCHANGED <<reservation, secret>>
Next == Reserve \/ Settle \/ TryStale
Spec == Init /\ [][Next]_vars
RejectStale == ~peerWrote
====
