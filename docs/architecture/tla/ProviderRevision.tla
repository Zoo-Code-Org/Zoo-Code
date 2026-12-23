---- MODULE ProviderRevision ----
(* Windows can rename a directory out of the target path during replacement.
   The failure replay injects the writer rejection, not a directory fixture. *)
(* Namespace recovery ratchet: gap 1 for an established host with no reservation for this client.
   The epoch model has no separate host-binding presence. Real owner callback and direct-save regressions cover that input.
   Historical adaptation returned the observed reservation to its callers.
   The current freshness guard closes ordinary permission itself when the host has no client reservation.
   Both direct and callback regression cases cover this shared guard. No protocol transition changed.
   Reset retains the recovered identity and rejects damaged immutable bindings before clearing recovery data.
   Expected: existing epoch invariants and faults are unchanged. No new model state or runtime retry path.
   Result: base stays at 1011 states; faults fail at 177, 180 and 86. All 123 real fencing/reset/domain tests pass.
   Claude #3095 direct-path test gap: covered by the existing availability oracle, replay added.
   A direct-guard source fault must fail before the callback can close permission.
   The reservation-failure fixture targets the revision file after the namespace binding, rather than the first JSON write. *)
(* PR #2990 ratchet: SecretStorage can lag after an acknowledged store.
   Source: ContextProxy full replacement, patch, and reset. Sink: encrypted
   active record and named writes inside withProviderSettingsMutation.
   Failure: a stale window writes after a newer acknowledged write.
   Failure: reset releases its lock while its store can still complete.
   Failure: a stale matching cache record deletes the last recovery source.
   Expected: the old cache comparison admits stale writes. A file epoch
   reserved before every encrypted store must reject them without a delay.
   One reservation replaces pending/committed metadata and its heal action.
   Crash after reservation leaves patches unavailable; explicit replacement
   or reset can repair. A corrupt file requires reset. Neither path uses
   unloaded credentials.
   Epochs are distinct action names. Store outcome and propagation are oracles.
   The held lock covers the actual encrypted store, including reset.
   This extends the complete-snapshot write contract with revision authority.
   It couples reset and ordinary writes to the same durable record and lock.
   Historical #2990 replay accepted a stale patch before its fix.
   Invariant NoStaleWrite is the opposite of that observed failure.
   Results: base passes in 1011 states. All three fault configs fail.
   Milestone: real three-host handoff and fresh-host workflow passed.
   Review #3095: added stale-cache cleanup authority after a real-file failure.
   The same regression passes after revision validation.
   Cost: reused model plus cleanup action, real-file regression and rerun.
   Review ratchet: covered 0, added 1, gap 0 for the cleanup finding.
   The model is an abstraction, not a proof of the code.
*)
(* Caller ratchet result: base1740 passes; all5 faults fail. No new stored variable.
   Real mode and startup regressions distinguish fresh admission from stale rejection.
   Error presentation and OAuth/import preflight remain source-test boundaries, not a network transaction model. *)
(* Claude follow-up: gap1 for notification dismissal outside the storage protocol.
   The caller regression keeps the notification pending and requires failed upserts to return. *)
CONSTANTS UseFileEpoch, HoldResetLock, CheckCleanupEpoch, HandleAutomaticConflict, FenceStartupSeed
Windows == {"a", "b"}
VARIABLES epoch, secret, visible, accepted, loaded, phase, owner, kind,
          safeWrite, safeReset, safeRecovery
vars == <<epoch,secret,visible,accepted,loaded,phase,owner,kind,
          safeWrite,safeReset,safeRecovery>>
Init == /\ epoch = "initial" /\ secret = "initial"
        /\ visible = [w \in Windows |-> "initial"]
        /\ accepted = [w \in Windows |-> "initial"]
        /\ loaded = [w \in Windows |-> TRUE]
        /\ phase = [w \in Windows |-> "ready"] /\ owner = "none"
        /\ kind \in [Windows -> {"patch","replace","reset"}]
        /\ safeWrite = TRUE /\ safeReset = TRUE /\ safeRecovery = TRUE
Fresh(w) == IF UseFileEpoch THEN accepted[w] = epoch ELSE visible[w] = accepted[w]
Begin(w) == /\ phase[w] = "ready" /\ owner = "none"
            /\ (kind[w] = "reset" \/ (Fresh(w) /\ (kind[w] = "replace" \/ loaded[w])))
            /\ safeWrite' = (safeWrite /\ (kind[w] = "reset" \/ accepted[w] = epoch))
            /\ epoch' = w /\ phase' = [phase EXCEPT ![w] = "reserved"]
            /\ owner' = IF kind[w] = "reset" /\ ~HoldResetLock THEN "none" ELSE w
            /\ UNCHANGED <<secret,visible,accepted,loaded,kind,safeReset,safeRecovery>>
Store(w) == /\ phase[w] = "reserved"
            /\ secret' = w /\ visible' = [visible EXCEPT ![w] = w]
            /\ phase' = [phase EXCEPT ![w] = "stored"]
            /\ safeReset' = (safeReset /\ (kind[w] # "reset" \/ epoch = w))
            /\ UNCHANGED <<epoch,accepted,loaded,owner,kind,safeWrite,safeRecovery>>
Finish(w) == /\ phase[w] = "stored"
             /\ phase' = [phase EXCEPT ![w] = "done"]
             /\ accepted' = [accepted EXCEPT ![w] = w]
             /\ loaded' = [loaded EXCEPT ![w] = TRUE]
             /\ owner' = IF owner = w THEN "none" ELSE owner
             /\ UNCHANGED <<epoch,secret,visible,kind,safeWrite,safeReset,safeRecovery>>
Crash(w) == /\ phase[w] \in {"reserved","stored"}
            /\ phase' = [phase EXCEPT ![w] = "done"]
            /\ owner' = IF owner = w THEN "none" ELSE owner
            /\ UNCHANGED <<epoch,secret,visible,accepted,loaded,kind,safeWrite,safeReset,safeRecovery>>
Propagate(w) == /\ visible' = [visible EXCEPT ![w] = secret]
                /\ UNCHANGED <<epoch,secret,accepted,loaded,phase,owner,kind,safeWrite,safeReset,safeRecovery>>
Hydrate(w) == /\ phase[w] = "ready"
              /\ accepted' = [accepted EXCEPT ![w] = epoch]
              /\ loaded' = [loaded EXCEPT ![w] = (visible[w] = epoch)]
              /\ UNCHANGED <<epoch,secret,visible,phase,owner,kind,safeWrite,safeReset,safeRecovery>>
Cleanup(w) == /\ owner = "none" /\ visible[w] = "initial"
              /\ (~CheckCleanupEpoch \/ visible[w] = epoch)
              /\ safeRecovery' = (safeRecovery /\ visible[w] = secret)
              /\ UNCHANGED <<epoch,secret,visible,accepted,loaded,phase,owner,kind,safeWrite,safeReset>>
(* Claude3095 H1/H2 ratchet: mode completion and stale startup admission.
   Reuse phase and safeRecovery; no new stored state variable.
   Admission is atomic in this abstraction. Later active commits retain their own fence.
   Preflight does not promise a network or cross-store transaction. *)
CommitMode(w) == /\ phase[w] = "ready" /\ loaded[w]
                 /\ phase' = [phase EXCEPT ![w] = "mode-saved"]
                 /\ UNCHANGED <<epoch,secret,visible,accepted,loaded,owner,kind,safeWrite,safeReset,safeRecovery>>
FinishMode(w) == /\ phase[w] = "mode-saved"
                 /\ phase' = [phase EXCEPT ![w] = IF Fresh(w) \/ HandleAutomaticConflict THEN "mode-done" ELSE "mode-failed"]
                 /\ UNCHANGED <<epoch,secret,visible,accepted,loaded,owner,kind,safeWrite,safeReset,safeRecovery>>
SeedProfile(w) == /\ phase[w] = "ready" /\ loaded[w]
                  /\ (~FenceStartupSeed \/ Fresh(w))
                  /\ safeRecovery' = (safeRecovery /\ accepted[w] = epoch)
                  /\ phase' = [phase EXCEPT ![w] = "seeded"]
                  /\ UNCHANGED <<epoch,secret,visible,accepted,loaded,owner,kind,safeWrite,safeReset>>
NoFalseModeFailure == \A w \in Windows : phase[w] # "mode-failed"
Next == \E w \in Windows : Begin(w) \/ Store(w) \/ Finish(w) \/ Crash(w) \/ Propagate(w) \/ Hydrate(w) \/ Cleanup(w) \/ CommitMode(w) \/ FinishMode(w) \/ SeedProfile(w)
RecoveryAuthority == safeRecovery
NoStaleWrite == safeWrite
ResetCannotOverwriteLaterReservation == safeReset
Spec == Init /\ [][Next]_vars
====
