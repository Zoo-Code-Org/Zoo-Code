---- MODULE ViewStateDurability ----
\* Subsystem: durable per-view viewStates pipeline (webview state). Owner PR: #2227 (N2, family root); #2236 and #2416 extend it later.
\*
\* Source, branch-only (NOT on main): vps2/n2-viewstates-durability @ 2cebac51be8 -- ClineProvider savePersistedViewState write queue (fresh-read merge, temporary-id ownership,
\*   claim token, authorship after write), getPersistedViewStates (fresh and cached arms, whole-map shape guard, null-prototype copy), prunePersistedViewStates, rekeyPersistedViewStateEntry, ContextProxy updateGlobalState.
\*
\* Sink: the globalState viewStates map and the reads the pipeline serves back.
\*
\* F1: two concurrent per-view saves lose one update when a write merges against a stale map or the queue runs them at once.
\* F2: a prune drops an entry inside the newest Cap by write order, so a view still writing it finds an empty slot on its next save.
\*
\* F3: a corrupt entry passes the guard and poisons later reads, so a non-object map or an array is served as a persisted entry.
\* Invariants (opposite of the failures): F1 QueueMergeLosesNothing; F2 PruneKeepsNewestFifty; F3 CorruptEntryNeverServed.
\*
\* EXPECTED: base passes clean; NoFreshReadMerge and NoSerialize -> QueueMergeLosesNothing; PruneOldest -> PruneKeepsNewestFifty; CorruptPassesGuard -> CorruptEntryNeverServed.
\*
\* Configs (carrier pattern, operator Mode default, MC module): ViewStateDurability.cfg (Mode=Fixed, must pass) plus one variant per sabotage:
\*   .NoFreshReadMerge, .PruneOldest, .CorruptPassesGuard, .NoSerialize.
\*
\* Ratchet: 0 covered, 0 added, 0 gap; no review round has run on these spec files yet.
\*
\* Result: base cfg passed clean (3608 distinct states); each variant violated exactly its assigned invariant; no failure beyond the three sentences.
\*   Cost: 5 TLC runs (1 base + 4 variants), each under a minute, one worker.
\*
\* Adjacency: ViewStateRegistration.tla (PR 2959, open) models registration and re-key ownership; ViewStatePortability.tla (this branch) owns the export/import sanitization.
EXTENDS Integers, FiniteSets

CONSTANTS Cap, MaxWrites

Mode == "Fixed"

Views == {"A", "B", "C"}
Slots == {"p1", "none"}
Shapes == {"clean", "nonObject", "array", "protoKey"}

VARIABLES store, cache, lastOrd, clock, holder, base, mergeKeptAll, mIds,
          prunedSet, raw, served

vars == <<store, cache, lastOrd, clock, holder, base, mergeKeptAll, mIds,
         prunedSet, raw, served>>

Init ==
  /\ store = [v \in Views |-> "none"]
  /\ cache = [v \in Views |-> "none"]
  /\ lastOrd = [v \in Views |-> 0]
  /\ clock = 0
  /\ holder = "none"
  /\ base = store
  /\ mergeKeptAll = "none"
  /\ mIds = {}
  /\ prunedSet = {}
  /\ raw = "clean"
  /\ served = "none"

\* Newest keeps x when fewer than Cap ids carry a larger write order; Oldest keeps
\* x when fewer than Cap ids carry a smaller write order (the PruneOldest arm).
Newest(x, ids, ord) == Cardinality({y \in ids : ord[y] > ord[x]}) < Cap
Oldest(x, ids, ord) == Cardinality({y \in ids : ord[y] < ord[x]}) < Cap

\* The queue admits one writer at a time in every mode except NoSerialize, which
\* drops the queue chain and lets reads and writes interleave.
ReadStep(w) ==
  /\ (Mode = "NoSerialize" \/ holder = "none")
  /\ holder' = w
  /\ base' = IF Mode = "NoFreshReadMerge" THEN cache ELSE store
  /\ UNCHANGED <<store, cache, lastOrd, clock, mergeKeptAll, mIds, prunedSet,
                raw, served>>

\* One serialized write: record whether the merge base held every entry the fresh store held, then merge
\*   the payload over the base and prune to the newest Cap entries by write order.
WriteStep(w) ==
  /\ (Mode = "NoSerialize" \/ holder = w)
  /\ clock < MaxWrites
  /\ LET m == [x \in Views |-> IF x = w THEN "p1" ELSE base[x]]
         newOrd == clock + 1
         ord2 == [lastOrd EXCEPT ![w] = newOrd]
         ids == {x \in Views : base[x] # "none"} \cup {w}
         keep == {x \in ids : IF Mode = "PruneOldest"
                              THEN Oldest(x, ids, ord2) ELSE Newest(x, ids, ord2)}
     IN /\ mergeKeptAll' = IF \E x \in Views : store[x] # "none" /\ base[x] = "none"
                          THEN "no" ELSE "yes"
        /\ store' = [x \in Views |-> IF x \in keep THEN m[x] ELSE "none"]
        /\ mIds' = ids
        /\ prunedSet' = ids \ keep
        /\ lastOrd' = ord2
        /\ clock' = newOrd
        /\ holder' = "none"
        /\ UNCHANGED <<cache, base, raw, served>>

\* The corrupt guard: a malformed raw map (non-object, array, prototype key). The whole-map shape guard
\*   serves an empty map silently; CorruptPassesGuard removes the guard and serves the malformed map.
Corrupt(shape) ==
  /\ shape \in Shapes \ {"clean"}
  /\ raw' = shape
  /\ UNCHANGED <<store, cache, lastOrd, clock, holder, base, mergeKeptAll, mIds,
                prunedSet, served>>

Serve ==
  /\ served' = IF raw = "clean" THEN "entries"
               ELSE IF Mode = "CorruptPassesGuard" THEN "CORRUPT"
               ELSE "empty"
  /\ UNCHANGED <<store, cache, lastOrd, clock, holder, base, mergeKeptAll, mIds,
                prunedSet, raw>>

Next ==
  (\E w \in Views : ReadStep(w))
  \/ (\E w \in Views : WriteStep(w))
  \/ (\E shape \in Shapes \ {"clean"} : Corrupt(shape))
  \/ Serve

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ store \in [Views -> Slots]
  /\ cache \in [Views -> Slots]
  /\ lastOrd \in [Views -> 0 .. MaxWrites]
  /\ clock \in 0 .. MaxWrites
  /\ holder \in {"none"} \cup Views
  /\ base \in [Views -> Slots]
  /\ mergeKeptAll \in {"none", "yes", "no"}
  /\ mIds \subseteq Views
  /\ prunedSet \subseteq Views
  /\ raw \in Shapes
  /\ served \in {"none", "entries", "empty", "CORRUPT"}

\* F1: every merge base held every entry the fresh store held, so a stale base or
\* a parallel run never loses one update.
QueueMergeLosesNothing == mergeKeptAll \in {"none", "yes"}

\* F2: no entry inside the newest Cap by write order was dropped by the prune.
PruneKeepsNewestFifty ==
  \A x \in prunedSet : ~(Newest(x, mIds, lastOrd))

\* F3: a read never serves a corrupt map (the whole-map guard arm; the per-entry
\* layer and the prototype-key arm are header facts, C6).
CorruptEntryNeverServed == served # "CORRUPT"

====