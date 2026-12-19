---- MODULE ProviderProfileSwitch ----
(* PR #2990. Sources: complete profile replacements and local provider patches.
   Sinks: ContextProxy provider getters, refreshSecrets, and initialize.
   Authority: one SecretStorage active record. Local snapshots may be older
   than another window's record; each one must remain a complete pair.
   SecretStorage replacement is assumed to expose one complete string.
   Each window takes its local mutex, then the shared storage file lock.
   ProviderRevision refines fresh-record access with delayed SecretStorage
   visibility and one reserved file epoch. Its reset and provider stores share
   the same durable record and lock; it closes the old reset-coupling gap.
   Independent saved-profile list edits can lose updates; this is not modeled.
   Zoo auth maintenance saves only its targeted credential patch before an
   active-record attempt. It is outside StaleMutationHasNoWrites; a conflict
   preserves that saved update and reports a partial result.
   ProviderProfileSwitchMC checks the independent safety projections. The full
   product Init/Next remains here for future properties that span tuples.
   Loaded and ReadStatus share hydration expressions. The reset completion
   invariant reads the existing stage and writer flag instead of derived state.
   Code-index credentials are global and outside the active LLM snapshot.

   Failures: split cross-window writes persist endpoint B with key A; key-only
   refresh imports B's key into A's endpoint; invalid reads reuse credentials.
   Invariants: StoredPairSafe, CachedPairSafe, and FailedLoadUnconfigured.
   Expected: replay the two observed cross-window failures. The whole-record
   design should pass. Parsing and I/O results are class oracles, not parsers.
   Inputs use two windows and one key per endpoint. A missing canonical record
   can bootstrap only from a complete saved profile, never split legacy fields.
   This extends the earlier retrospective single-window ordering model.

   Replay: two real ContextProxy instances reproduce both failures before the
   snapshot change. A real VS Code profile E2E also rejects the original stale
   key on a keyless endpoint. The initial split-write fix was not cross-window safe.
   Cost: about 40 minutes for the first model, replays, and review ratchet;
   about 15 minutes for the shared-lock, revision, and reset extension.
   Historical snapshot-only result: base passes (56208 states). Sabotages fail: key refresh (67),
   split writes (302), reset deletion (9), stale patches (71), and ignoring
   revision (141). Early reset release fails (3545). Unloaded patch fails (47). Real three-host E2E
   checks stale rejection and passes.
   Ratchet: initial spec redundancy removed (1 gap); subtask fixture corruption
   was a saved-profile-list gap (1 gap). User multi-window review adds the shared
   durable record and key-only refresh failures (2 added). Reset must block legacy fallback (1 added).
   Reset history distinguishes a fresh missing record from a deleted record.
   Extended model result: no new failure beyond these known classes.
   Review: failed-write history contradicted UNCHANGED (1 added); old
   sabotage configs were not removed from the first commit (1 gap).
   Import name/content grouping is covered by whole-record commits (1 covered).
   CodeRabbit persistence review: a stale model patch can overwrite a rotated
   key or reset (1 added). Revision identity prevents ABA (1 added).
   Expected: stale patches fail without overwriting.
   Adversarial reset review: a rejected sibling releases the lock before a
   pending reset store settles (1 added). ResetProtocol models that lock
   ownership interval separately from the endpoint/key snapshot projection.
   CodeRabbit failed-load review: a patch over an unloaded record discards
   its fields (1 added). Expected: only an explicit replacement can repair it.
   Patch abstracts shared-lock read/compare/store as one step. Restore reuses
   the old values with a new identity to expose ABA comparisons. Record identity
   in code uses a fresh revision, so equal values after reset are still stale.
   Explicit endpoint edits can retain local keys. This model does not validate
   caller intent (1 gap). Both partial edits and full replacements reject a
   changed canonical record. A reload accepts the newer complete snapshot.
   Each window has one abstract field patch, commit, and restore. Bootstrap
   from missing storage is allowed; it is not an overwrite (one false alarm).
   Field-only patches abstract the unrelated field value; they cannot change
   the durable endpoint/key/record identity when their base record is stale.
   CodeRabbit coverage review adds reset rejection and mixed SettingsWriteError
   metadata tests. Caller error reporting is outside this record model (2 gaps).
   CodeRabbit import review (#2990): an active-record conflict occurs after
   saved profiles have overwritten the previous same-named credential (1 added).
   Expected: defer the saved-profile commit until active writes succeed. Metadata
   errors after that commit must be warnings rather than failed imports (1 added).
   ImportProtocol is an orthogonal ordering projection, not a whole-import transaction.
   Review ratchet: import now holds the active-writer fence across a fresh
   named-map merge and final import. The map contents remain a model gap.
   The internal read now keeps unbound recovery fields; external export
   filtering is unchanged. Unit replay uses the real manager, not an export
   double. The multi-entry recovery map remains a gap in this projection.
   Unrelated global or active writes can remain if the final saved write fails.
   Replay: four real-code tests fail before the ordering change. The failure
   cases preserve prior same-named credentials and unrelated edits. Metadata
   failure is a successful import with a warning. The extended base passes.
   Historical import ratchet: EarlyImport and MetadataFatal both fail.
   Cost: about 15 minutes for this extension, tests, and replay.
   This projection assumes a rejected saved write has no durable effect; ambiguous
   storage acknowledgement and concurrent named-list RMW remain outside its scope.
   CodeRabbit follow-up (#2990): partial active imports need explicit result
   details (1 added), reset cleanup must follow the tombstone acknowledgement
   (1 added), and the resetting window must publish the empty snapshot before
   fallible cleanup (1 added). Expected: an import error names its changed active
   profile and failed saved write; failed cleanup cannot leave old keys active.
   Storage acknowledgement failure can leave the prior complete active record;
   in that case no recovery copy is deleted. This is not a claim that unavailable
   storage can persist a reset. Replay: three real-code failure tests fail before
   the change. New sabotage checks target missing details and both reset guards.
   Cost: about ten minutes for this extension and replay. The base passes and
   the then-current twelve sabotage configurations fail. Focused failure tests pass.
   Input cloning and local reset ordering are checked by production unit tests;
   this model abstracts the local mutex rather than repeating its implementation.
*)
EXTENDS Naturals
CONSTANTS SaveProfilesEarly, MetadataFatal, ReportPartialImport, ResetStoreFirst, PublishReset
CONSTANTS FenceBeforeNamedWrite, RejectUnboundProfile, ValidateProfileWrites
CONSTANTS SplitWrites, KeyOnlyRefresh, ResetDeletes, RejectStalePatches, IgnoreRevision, ResetEarlyRelease, RejectUnloaded
Windows == {"a", "b"}
Pair(e,k) == [endpoint |-> e, key |-> k, status |-> "valid", revision |-> e]
Old == Pair("old","old")
Empty == Pair("old","none")
Intent(w) == Pair(w,w)
Errors == {[endpoint |-> "old", key |-> "none", status |-> s, revision |-> "missing"] : s \in {"missing","invalid","unreadable"}}
Missing == [endpoint |-> "old", key |-> "none", status |-> "missing", revision |-> "missing"]
SameValues(a,b) == a.endpoint = b.endpoint /\ a.key = b.key /\ a.status = b.status
ResetEmpty == [Empty EXCEPT !.revision = "reset"]
Safe(p) == p.key = "none" \/ p.key = p.endpoint
VARIABLES durable, cached, phase, lastRead, resetPending, lastPatchSafe, patchUsed, resetCleanupBeforeStore
providerVars == <<durable,cached,phase,lastRead,resetPending,lastPatchSafe,patchUsed,resetCleanupBeforeStore>>
VARIABLES resetStage, resetNewerWrite
resetVars == <<resetStage,resetNewerWrite>>
VARIABLES importPhase, savedKey, importOutcome, earlierRejected, metadataFailed, importDetailsShown
importVars == <<importPhase,savedKey,importOutcome,earlierRejected,metadataFailed,importDetailsShown>>
VARIABLES mutationStale, mutationFinished, namedMutation, unboundMutation, invalidMutation
mutationVars == <<mutationStale, mutationFinished, namedMutation, unboundMutation, invalidMutation>>
vars == <<providerVars,resetVars,importVars,mutationVars>>
SameRecord(w) == cached[w].revision = durable.revision
Loaded(d) == IF d \in Errors THEN [Empty EXCEPT !.revision = d.revision, !.status = d.status] ELSE d
ReadStatus(d) == IF d \in Errors THEN d.status ELSE "valid"
ProviderInit == /\ resetCleanupBeforeStore = FALSE
        /\ patchUsed = {}
        /\ lastPatchSafe = TRUE
        /\ resetPending = FALSE
        /\ durable \in {Old} \cup Errors
        /\ cached = [w \in Windows |-> Loaded(durable)]
        /\ phase = [w \in Windows |-> "ready"]
        /\ lastRead = [w \in Windows |-> ReadStatus(durable)]
Commit(w) == /\ ~SplitWrites /\ phase[w] = "ready" /\ SameRecord(w)
             /\ durable' = Intent(w)
             /\ resetPending' = FALSE
             /\ cached' = [cached EXCEPT ![w] = Intent(w)]
             /\ phase' = [phase EXCEPT ![w] = "done"]
             /\ lastRead' = [lastRead EXCEPT ![w] = "commit"]
CommitFails(w) == /\ ~SplitWrites /\ phase[w] = "ready" /\ SameRecord(w)
                  /\ durable' \in {durable,Intent(w)}
                  /\ resetPending' = IF durable' = durable THEN resetPending ELSE FALSE
                  /\ phase' = [phase EXCEPT ![w] = "done"]
                  /\ UNCHANGED <<cached,lastRead>>
Clear(w) == /\ SplitWrites /\ phase[w] = "ready" /\ durable \notin Errors
            /\ durable' = [durable EXCEPT !.key = "none"]
            /\ phase' = [phase EXCEPT ![w] = "endpoint"]
            /\ UNCHANGED <<cached,lastRead,resetPending>>
Endpoint(w) == /\ SplitWrites /\ phase[w] = "endpoint"
               /\ durable' = IF durable \in Errors THEN Pair(w,"none") ELSE [durable EXCEPT !.endpoint = w]
               /\ phase' = [phase EXCEPT ![w] = "key"]
               /\ UNCHANGED <<cached,lastRead,resetPending>>
Key(w) == /\ SplitWrites /\ phase[w] = "key"
          /\ durable' = IF durable \in Errors THEN Pair("old",w) ELSE [durable EXCEPT !.key = w]
          /\ cached' = [cached EXCEPT ![w] = Intent(w)]
          /\ phase' = [phase EXCEPT ![w] = "done"]
          /\ lastRead' = [lastRead EXCEPT ![w] = "commit"]
          /\ UNCHANGED resetPending
Refresh(w) == /\ cached' = [cached EXCEPT ![w] =
                  IF KeyOnlyRefresh /\ durable \notin Errors
                  THEN Pair(cached[w].endpoint,durable.key) ELSE cached[w]]
              /\ lastRead' = [lastRead EXCEPT ![w] = "refresh"]
              /\ UNCHANGED <<durable,phase,resetPending>>
Reload(w) == /\ cached' = [cached EXCEPT ![w] = Loaded(durable)]
             /\ lastRead' = [lastRead EXCEPT ![w] = ReadStatus(durable)]
             /\ UNCHANGED <<durable,phase,resetPending>>
Legacy(w) == /\ durable = Missing
             /\ \E picked \in {Old,Empty,Intent(w)}: cached' = [cached EXCEPT ![w] = [picked EXCEPT !.revision = durable.revision]]
             /\ lastRead' = [lastRead EXCEPT ![w] = "legacy"]
             /\ UNCHANGED <<durable,phase,resetPending>>
Reset(w) == /\ durable' = IF ResetDeletes THEN Missing ELSE ResetEmpty
            /\ resetPending' = TRUE
            /\ cached' = [cached EXCEPT ![w] = ResetEmpty]
            /\ lastRead' = [lastRead EXCEPT ![w] = "reset"]
            /\ UNCHANGED phase
Restore(w) == /\ cached[w] = Intent(w) /\ SameRecord(w)
              /\ durable' = [Old EXCEPT !.revision = IF w = "a" THEN "restore-a" ELSE "restore-b"]
              /\ cached' = [cached EXCEPT ![w] = durable']
              /\ resetPending' = FALSE
              /\ UNCHANGED <<phase,lastRead>>
Step == \E w \in Windows: Commit(w) \/ CommitFails(w) \/ Clear(w) \/ Endpoint(w)
        \/ Key(w) \/ Refresh(w) \/ Reload(w) \/ Legacy(w) \/ Reset(w) \/ Restore(w)
Unloaded(w) == cached[w].status \in {"invalid","unreadable"}
RejectPatch(w) == (RejectUnloaded /\ Unloaded(w)) \/ (RejectStalePatches /\
  (IF IgnoreRevision THEN ~SameValues(cached[w],durable) ELSE ~SameRecord(w)))
Patch(w) == /\ w \notin patchUsed
            /\ durable' = IF RejectPatch(w) THEN durable ELSE
                  [cached[w] EXCEPT !.revision = IF w = "a" THEN "patch-a" ELSE "patch-b"]
            /\ cached' = IF RejectPatch(w) THEN cached ELSE [cached EXCEPT ![w] = durable']
            /\ lastPatchSafe' = ((durable \in Errors \/
                  (SameValues(durable',durable) /\ (SameRecord(w) \/ durable' = durable)))
                  /\ (Unloaded(w) => durable' = durable))
            /\ patchUsed' = patchUsed \cup {w}
            /\ UNCHANGED <<phase,lastRead,resetPending>>
ResetCleanupFails(w) ==
    /\ durable' = ResetEmpty /\ resetPending' = TRUE
    /\ cached' = (IF PublishReset THEN [cached EXCEPT ![w] = ResetEmpty] ELSE cached)
    /\ lastRead' = [lastRead EXCEPT ![w] = "reset-partial"]
    /\ UNCHANGED <<phase,lastPatchSafe,patchUsed,resetCleanupBeforeStore>>
ResetStoreFails ==
    /\ resetCleanupBeforeStore' = ~ResetStoreFirst
    /\ UNCHANGED <<durable,cached,phase,lastRead,resetPending,lastPatchSafe,patchUsed>>
ProviderNext == (Step /\ UNCHANGED <<lastPatchSafe,patchUsed,resetCleanupBeforeStore>>)
    \/ ((\E w \in Windows: Patch(w)) /\ UNCHANGED resetCleanupBeforeStore)
    \/ (\E w \in Windows: ResetCleanupFails(w)) \/ ResetStoreFails
ResetStoreFailureKeepsRecovery == ~resetCleanupBeforeStore
PartialResetUnconfigured == \A w \in Windows: lastRead[w] = "reset-partial" => cached[w].key = "none"

PatchPreservesNewerProvider == lastPatchSafe

StoredPairSafe == IF durable \in Errors THEN TRUE ELSE Safe(durable)
CachedPairSafe == \A w \in Windows: Safe(cached[w])
FailedLoadUnconfigured == \A w \in Windows:
  lastRead[w] \in {"invalid","unreadable"} => cached[w].key = "none"
NoResetFallback == resetPending => durable # Missing
ResetStoreBegin == /\ resetStage = "idle" /\ resetStage' = "held"
                   /\ UNCHANGED resetNewerWrite
ResetReturnsEarly == /\ ResetEarlyRelease /\ resetStage = "held" /\ resetStage' = "released"
                     /\ UNCHANGED resetNewerWrite
OtherWindowWrites == /\ resetStage = "released" /\ resetNewerWrite' = TRUE
                     /\ UNCHANGED resetStage
ResetStoreSettles == /\ resetStage \in {"held","released"} /\ resetStage' = "done"
                     /\ UNCHANGED resetNewerWrite
ResetProtocol == ResetStoreBegin \/ ResetReturnsEarly \/ OtherWindowWrites \/ ResetStoreSettles
ImportInit == /\ importPhase = "start" /\ savedKey = "prior" /\ importOutcome = "pending"
              /\ earlierRejected = FALSE /\ metadataFailed = FALSE /\ importDetailsShown = TRUE
ImportPrepare == /\ importPhase = "start" /\ importPhase' = "prepared"
                 /\ savedKey' = IF SaveProfilesEarly THEN "new" ELSE savedKey
                 /\ UNCHANGED <<importOutcome,earlierRejected,metadataFailed,importDetailsShown>>
ActiveReject == /\ importPhase = "prepared" /\ importPhase' = "done"
                /\ earlierRejected' = TRUE /\ importOutcome' = "failed"
                /\ UNCHANGED <<savedKey,metadataFailed,importDetailsShown>>
ActiveAccept == /\ importPhase = "prepared" /\ importPhase' = "active"
                /\ UNCHANGED <<savedKey,importOutcome,earlierRejected,metadataFailed,importDetailsShown>>
SavedCommit == /\ importPhase = "active" /\ importPhase' = "profiles" /\ savedKey' = "new"
               /\ UNCHANGED <<importOutcome,earlierRejected,metadataFailed,importDetailsShown>>
SavedReject == /\ importPhase = "active" /\ importPhase' = "done" /\ importOutcome' = "failed"
               /\ importDetailsShown' = ReportPartialImport
               /\ UNCHANGED <<savedKey,earlierRejected,metadataFailed>>
MetadataFinish == /\ importPhase = "profiles" /\ importPhase' = "done"
                  /\ metadataFailed' \in BOOLEAN
                  /\ importOutcome' = IF metadataFailed' /\ MetadataFatal THEN "failed" ELSE "success"
                  /\ UNCHANGED <<savedKey,earlierRejected,importDetailsShown>>
ImportProtocol == ImportPrepare \/ ActiveReject \/ ActiveAccept \/ SavedCommit \/ SavedReject \/ MetadataFinish
PartialImportExplained == (importPhase = "done" /\ importOutcome = "failed" /\ ~earlierRejected) => importDetailsShown
ImportFailureKeepsSavedKey == earlierRejected => savedKey = "prior"
MetadataFailureIsWarning == metadataFailed => importOutcome = "success"
(* Claude final review #2990: stale operations must fail before named writes.
   Expected: the old save-before-CAS order fails StaleMutationHasNoWrites.
   This projection checks stale-at-entry behavior; the existing shared-lock
   projection bounds concurrent active commits. Named-only writers are excluded.
   Invalid legacy reads use the existing failed-load class (covered).
   Claude activation ratchet: refuse credentials without an explicit provider.
   Expected: bypassing the guard fails UnboundProfileNotActivated (1 added).
   CodeRabbit review at beabf06: rename needs its own public reject test.
   The guard is covered by UnboundProfileNotActivated (1 covered); add the replay.
   The fallback recheck uses the same unbound guard. Its unit test changes the
   named-only input between reads; that writer is outside the model (1 gap).
   CodeRabbit write-integrity review: invalid input can poison the strict active
   record and disappear from the active view after restart (1 added).
   Expected: validate before any store; UnvalidatedWrite fails ValidProfileStored.
   Schema validity is an oracle. The same production schema reads and writes.
   Public ContextProxy and API tests replay the failure before the fix.
   Independent global writes in setValues remain outside this projection (gap).
   Last-profile count and message-handler delegation are outside this projection
   (2 gaps). A unit test checks the last-profile refusal without a write.
   Schema reasons and metadata wording stay outside this model (gap).
   Real replay: stale activating save/activate/rename/delete/model tests.
   CodeRabbit ratchet: full replacements share the unbound-input guard
   (covered). Canonical hydration rejects the same unbound input (covered).
   Legacy selection now reads its old Memento name to choose one saved pair.
   The split legacy pointer is a migration gap; direct loader tests replay it.
   Expected: invalid replacements do not write, and selected legacy pairs stay
   intact. API and legacy fallback never join fields from different profiles.
   Cost: about 10 minutes. Base passes; all fifteen sabotage configs fail.
*)
MutationInit == /\ mutationStale \in BOOLEAN /\ unboundMutation \in BOOLEAN /\ invalidMutation \in BOOLEAN /\ mutationFinished = FALSE /\ namedMutation = FALSE
(* Rejected unbound or invalid inputs stutter; only admissible inputs finish.
   Keep guards separate from equality so operator precedence is explicit. *)
MutateProfile == /\ ~mutationFinished
                 /\ (~unboundMutation \/ ~RejectUnboundProfile)
                 /\ (~invalidMutation \/ ~ValidateProfileWrites)
                 /\ mutationFinished' = TRUE
                 /\ namedMutation' = (~mutationStale \/ ~FenceBeforeNamedWrite)
                 /\ UNCHANGED <<mutationStale, unboundMutation, invalidMutation>>
ValidProfileStored == namedMutation => ~invalidMutation
UnboundProfileNotActivated == namedMutation => ~unboundMutation
StaleMutationHasNoWrites == (mutationFinished /\ mutationStale) => ~namedMutation
Init == MutationInit /\ ProviderInit /\ resetStage = "idle" /\ resetNewerWrite = FALSE /\ ImportInit
Next == (ProviderNext /\ UNCHANGED <<resetVars,importVars,mutationVars>>)
        \/ (ResetProtocol /\ UNCHANGED <<providerVars,importVars,mutationVars>>)
        \/ (ImportProtocol /\ UNCHANGED <<providerVars,resetVars,mutationVars>>)
        \/ (MutateProfile /\ UNCHANGED <<providerVars,resetVars,importVars>>)
ResetDoesNotOverwriteLaterWrite == resetStage = "done" => ~resetNewerWrite

Spec == Init /\ [][Next]_vars
====
