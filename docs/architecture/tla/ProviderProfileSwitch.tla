---- MODULE ProviderProfileSwitch ----
(* PR #2990. Sources: complete profile replacements and local provider patches.
   Sinks: ContextProxy provider getters, refreshSecrets, and initialize.
   Authority: one SecretStorage active record. Local snapshots may be older
   than another window's record; each one must remain a complete pair.
   SecretStorage replacement is assumed to expose one complete string.
   Each window serializes its writes and reset through its local mutex.
   Independent saved-profile list edits can lose updates; this is not modeled.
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
   Cost: about 40 minutes for the first model, replays, and its review ratchet.
   Results: base passes (1306 states). Key refresh fails (57), split writes
   fail (280), and reset deletion fails (9). Real three-host E2E passes.
   Ratchet: initial spec redundancy removed (1 gap); subtask fixture corruption
   was a saved-profile-list gap (1 gap). User multi-window review adds the shared
   durable record and key-only refresh failures (2 added). Reset must block legacy fallback (1 added).
   Reset history distinguishes a fresh missing record from a deleted record.
   Extended model result: no new failure beyond these known classes.
   Review: failed-write history contradicted UNCHANGED (1 added); old
   sabotage configs were not removed from the first commit (1 gap).
   Import name/content grouping is covered by whole-record commits (1 covered).
   Explicit endpoint edits can retain local keys. This model does not validate
   caller intent or cover partial edits (1 gap); concurrent whole records use
   last-writer-wins, so it does not prove that stale edits cannot be lost.
   Input cloning and local reset ordering are checked by production unit tests;
   this model abstracts the local mutex rather than repeating its implementation.
*)
EXTENDS Naturals
CONSTANTS SplitWrites, KeyOnlyRefresh, ResetDeletes
Windows == {"a", "b"}
Pair(e,k) == [endpoint |-> e, key |-> k, status |-> "valid"]
Old == Pair("old","old")
Empty == Pair("old","none")
Intent(w) == Pair(w,w)
Errors == {[endpoint |-> "old", key |-> "none", status |-> s] : s \in {"missing","invalid","unreadable"}}
Missing == [endpoint |-> "old", key |-> "none", status |-> "missing"]
Safe(p) == p.key = "none" \/ p.key = p.endpoint
VARIABLES durable, cached, phase, lastRead, resetPending
vars == <<durable,cached,phase,lastRead,resetPending>>
Init == /\ resetPending = FALSE
        /\ durable \in {Old} \cup Errors
        /\ cached = [w \in Windows |-> IF durable \in Errors THEN Empty ELSE durable]
        /\ phase = [w \in Windows |-> "ready"]
        /\ lastRead = [w \in Windows |-> IF durable \in Errors THEN durable.status ELSE "valid"]
Commit(w) == /\ ~SplitWrites /\ phase[w] = "ready"
             /\ durable' = Intent(w)
             /\ resetPending' = FALSE
             /\ cached' = [cached EXCEPT ![w] = Intent(w)]
             /\ phase' = [phase EXCEPT ![w] = "done"]
             /\ lastRead' = [lastRead EXCEPT ![w] = "commit"]
CommitFails(w) == /\ ~SplitWrites /\ phase[w] = "ready"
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
Reload(w) == /\ cached' = [cached EXCEPT ![w] = IF durable \in Errors THEN Empty ELSE durable]
             /\ lastRead' = [lastRead EXCEPT ![w] = IF durable \in Errors THEN durable.status ELSE "valid"]
             /\ UNCHANGED <<durable,phase,resetPending>>
Legacy(w) == /\ durable = Missing
             /\ \E picked \in {Old,Empty,Intent(w)}: cached' = [cached EXCEPT ![w] = picked]
             /\ lastRead' = [lastRead EXCEPT ![w] = "legacy"]
             /\ UNCHANGED <<durable,phase,resetPending>>
Reset(w) == /\ durable' = IF ResetDeletes THEN Missing ELSE Empty
            /\ resetPending' = TRUE
            /\ cached' = [cached EXCEPT ![w] = Empty]
            /\ lastRead' = [lastRead EXCEPT ![w] = "reset"]
            /\ UNCHANGED phase
Next == \E w \in Windows: Commit(w) \/ CommitFails(w) \/ Clear(w) \/ Endpoint(w)
        \/ Key(w) \/ Refresh(w) \/ Reload(w) \/ Legacy(w) \/ Reset(w)
StoredPairSafe == IF durable \in Errors THEN TRUE ELSE Safe(durable)
CachedPairSafe == \A w \in Windows: Safe(cached[w])
FailedLoadUnconfigured == \A w \in Windows:
  lastRead[w] \in {"invalid","unreadable"} => cached[w].key = "none"
NoResetFallback == resetPending => durable # Missing
Spec == Init /\ [][Next]_vars
====
