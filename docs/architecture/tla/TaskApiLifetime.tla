------------------------ MODULE TaskApiLifetime ------------------------
(* Source: Task.updateApiConfiguration. Sink: API handler creation and settings snapshot.
   Expected: a late profile update keeps its data but creates no handler after task disposal starts. *)
(* Builder success is an oracle for valid settings. This does not model leases or API disposal internals.
   Faults remove the closed-owner guard, reject a live build, or discard closed-task settings. *)
(* Result: base4 passes; all3 faults fail. A real Task regression detects rebuilding after disposal.
   Cost: one small input model plus four configs, bounded to90 seconds. Ratchet: added3, covered0, gap0. *)
(* CR6536937214: covered by the existing closed-handler and settings invariants.
   The real Task regression now lives in Task.spec.ts and checks pending and settled disposal. *)
CONSTANT Fault
VARIABLES closed, phase, created, settings
vars == <<closed, phase, created, settings>>
Init == /\ closed \in BOOLEAN /\ phase = "ready" /\ created = FALSE /\ settings = "old"
Update == /\ phase = "ready" /\ phase' = "done"
          /\ settings' = IF closed /\ Fault = "dropSettings" THEN settings ELSE "new"
          /\ created' = (Fault # "dropLive" /\ (~closed \/ Fault = "rebuildClosed"))
          /\ UNCHANGED closed
NoClosedHandler == ~closed \/ ~created
LiveBuilds == closed \/ phase # "done" \/ created
SettingsKept == phase # "done" \/ settings = "new"
Spec == Init /\ [][Update]_vars
=============================================================================
