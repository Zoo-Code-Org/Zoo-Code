---- MODULE TaskProviderRecovery ----
(* Source: an unavailable provider on a history item. Sink: task restoration.
   Until the user selects a replacement, recovery must not start the task.
   Cost: choice, cancellation and resume. Profile loading is an oracle. *)
(* Result: base passed in 4 states. Implicit selection failed ExplicitOnly in 4 states. *)
CONSTANT ImplicitSelection
VARIABLES selection, started
vars == <<selection, started>>
Init == /\ selection = "pending" /\ started = FALSE
Choose == /\ selection = "pending" /\ selection' \in {"approved", "cancelled"}
          /\ UNCHANGED started
Resume == /\ ~started /\ (selection = "approved" \/ ImplicitSelection)
          /\ started' = TRUE /\ UNCHANGED selection
Spec == Init /\ [][Choose \/ Resume]_vars
ExplicitOnly == started => selection = "approved"
====
