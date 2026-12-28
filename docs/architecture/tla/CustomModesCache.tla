------------------------ MODULE CustomModesCache ------------------------
EXTENDS Integers
(* Source: getCustomModes starts file I/O. Sink: globalState.update and cachedModes.
   Expected: a clear during read or acknowledgement rejects stale shared publication. *)
(* Invariants: no write admitted after invalidation, no stale cached value, fresh reads still cache.
   Memento changes local state at update call; acknowledgement is asynchronous. Microsoft/vscode issue137132. *)
(* File contents and Memento durability are oracles. One read and one clear cover both await boundaries.
   A read already in flight may return its old value. This is not linearizable read proof. *)
(* CR6533811396: added cache publication model; TaskAdmission cache payload gap stays separate.
   Expected faults: skip the pre-write guard, skip the post-ack guard, or reject fresh publication. *)
(* Result: base 11 passes. StaleGlobal, StaleCache and DropFresh fail. Gate cost: about 4 seconds.
   Source replay: old code fails both publication cases; fixed cases and unchanged-cache acceptance pass. *)
CONSTANT Fault
VARIABLES epoch, captured, phase, cache, staleWrite
vars == <<epoch, captured, phase, cache, staleWrite>>
Init == /\ epoch = 0 /\ captured = -1 /\ phase = "ready" /\ cache = -1 /\ staleWrite = FALSE
Begin == /\ phase = "ready" /\ captured' = epoch /\ phase' = "read"
         /\ UNCHANGED <<epoch, cache, staleWrite>>
Clear == /\ epoch = 0 /\ epoch' = 1 /\ cache' = -1
         /\ UNCHANGED <<captured, phase, staleWrite>>
Publish == /\ phase = "read"
           /\ phase' = IF (captured = epoch /\ Fault # "dropFresh") \/ Fault = "staleGlobal" THEN "ack" ELSE "done"
           /\ staleWrite' = (staleWrite \/ (phase' = "ack" /\ captured # epoch))
           /\ UNCHANGED <<epoch, captured, cache>>
Ack == /\ phase = "ack" /\ phase' = "done"
       /\ cache' = IF captured = epoch \/ Fault = "staleCache" THEN captured ELSE cache
       /\ UNCHANGED <<epoch, captured, staleWrite>>
Next == Begin \/ Clear \/ Publish \/ Ack
NoLateGlobal == ~staleWrite
NoStaleCache == cache = -1 \/ cache = epoch
FreshReadPublishes == phase # "done" \/ captured # epoch \/ cache = epoch
Spec == Init /\ [][Next]_vars
=============================================================================
