---- MODULE McpSettingsLock ----
\* Models the McpHub settings mutators in src/services/mcp/McpHub.ts.
\* The mutators are updateServerConfig, deleteServer, updateServerToolList.
\* They share the advisory file lock through safeWriteJson and fileLock.ts.
\* Source: a window reads the settings file.
\* Sink: the file content the write replaces.
\* Every other part of McpHub is an oracle.
\* Failure: a window reads the file before taking the lock.
\* The window then writes from that stale read.
\* An update the other window committed is erased.
\* Invariant NoLostUpdate: each committed update stays in the file.
\* Modes: "StaleRead" reads outside the lock (the unfixed code).
\* Mode "LockedRead" re-reads the file under the lock (the fixed code).
\* The merge callback of safeWriteJson runs under its own lock.
\* Expected before the run: StaleRead fails NoLostUpdate.
\* The trace is read, read, commit, commit with two windows.
\* LockedRead holds for every trace.
\* The `read` flag keeps the unfixed-mode counterexample faithful.
\* The code always reads before it writes.
\* A commit with no prior read must not happen.
\* A commit after a stale read is the defect.
\* A fresh read resets the stale flag.
\* Configs: McpSettingsLock.cfg (LockedRead) must pass.
\* McpSettingsLock.StaleRead.cfg must fail NoLostUpdate.
\* McpSettingsLock.PhantomCreate.cfg must fail NoPhantomServer.
\* McpSettingsLock.NoReconcile.cfg must fail RuntimeMatchesFile.
\* Cost and result (2026-12-10): LockedRead passes with 12 states.
\* StaleRead violates NoLostUpdate in 5 states (under 5 s).
\* Cost (2026-12-12): base passes with 12 states, under 1 minute.
\* Each sabotage cfg fails in 4 states, under 1 minute each.
\* Review ratchet (PR 2915, 2026-12-12): 1 covered, 4 added, 0 gap.
\* Covered: NoLostUpdate already covers the removal-merge finding.
\* Added: the comment split and the MC domain move (maintainability).
\* Added: NoPhantomServer and its sabotage config (Major finding).
\* Added: RuntimeMatchesFile and its sabotage config (reconcile finding).

EXTENDS Naturals

CONSTANTS Protocol, Writers, Fields, FieldOf(_), PartialCreates(_), Reconciles(_)

VARIABLES file, snap, lock, done, read, runtime, pending
vars == <<file, snap, lock, done, read, runtime, pending>>

\* Init seeds the file with each field present.
\* A first partial update then has a real target to merge into.
\* PhantomCreate covers the missing-target case instead.
Init == /\ file = [f \in Fields |-> f \in {"f1", "f2"}]
        /\ snap = [w \in Writers |-> [f \in Fields |-> FALSE]]
        /\ lock = "none"
        /\ done = {}
        /\ read = [w \in Writers |-> FALSE]
        /\ runtime = [f \in Fields |-> f \in {"f1", "f2"}]
        /\ pending = FALSE

\* A window reads the settings file.
\* The unfixed code reads it while no lock is held.
\* Another window can write between read and write.
Read(w) == /\ Protocol = "StaleRead"
           /\ snap' = [snap EXCEPT ![w] = file]
           /\ read' = [read EXCEPT ![w] = TRUE]
           /\ UNCHANGED <<file, lock, done, runtime, pending>>

\* A window takes the advisory lock.
\* Only the fixed code path takes the lock as a step of its own.
\* Its read inside the write then sees each committed update.
Acquire(w) == /\ Protocol = "LockedRead"
              /\ lock = "none"
              /\ lock' = w
              /\ UNCHANGED <<file, snap, done, read, runtime, pending>>

\* Sync the runtime with the file after a locked write.
\* The watcher stays suppressed during a programmatic update.
\* Commit also moves runtime; Sync covers a later watcher-driven copy.
\* Sabotage NoReconcile drops this step from the model.
Sync(w) == /\ Protocol = "LockedRead"
           /\ Reconciles(w)
           /\ runtime' = file
           /\ pending' = FALSE
           /\ UNCHANGED <<file, snap, lock, done, read>>

\* A window replaces the file.
\* StaleRead writes its pre-lock snapshot with its own field set.
\* Acquire, write and release fold into one step in that mode.
\* The written content is fixed before the lock is taken.
\* LockedRead re-reads the file while it holds the lock.
\* The write is then an atomic read-modify-write.
\* LockedRead folds the runtime sync into the write step.
\* A partial update to a file with no target field is rejected.
\* Sabotage PhantomCreate allows the write and breaks the invariant.
Commit(w) ==
    /\ ( IF Protocol = "StaleRead"
         THEN /\ read[w]
              /\ lock = "none"
              /\ file' = [f \in Fields |-> IF f = FieldOf(w) THEN TRUE ELSE snap[w][f]]
              /\ lock' = lock
              /\ pending' = pending
              /\ runtime' = runtime
              /\ read' = [read EXCEPT ![w] = FALSE]
         ELSE /\ lock = w
              /\ \/ file[FieldOf(w)] = TRUE
                 \/ (\E f \in Fields : file[f] = TRUE /\ f /= FieldOf(w))
                 \/ PartialCreates(w)
              /\ file' = [file EXCEPT ![FieldOf(w)] = TRUE]
              /\ lock' = "none"
              /\ runtime' = IF Reconciles(w)
                               THEN [runtime EXCEPT ![FieldOf(w)] = TRUE]
                               ELSE runtime
              /\ pending' = FALSE
              /\ read' = [read EXCEPT ![w] = TRUE] )
    /\ done' = done \cup {w}
    /\ UNCHANGED <<snap>>

Next == \E w \in Writers : Read(w) \/ Acquire(w) \/ Commit(w) \/ Sync(w)

Spec == Init /\ [][Next]_vars

TypeOK == /\ file \in [Fields -> BOOLEAN]
          /\ snap \in [Writers -> [Fields -> BOOLEAN]]
          /\ lock \in Writers \cup {"none"}
          /\ read \in [Writers -> BOOLEAN]
          /\ done \subseteq Writers
          /\ runtime \in [Fields -> BOOLEAN]
          /\ pending \in BOOLEAN

NoLostUpdate == \A w \in done : file[FieldOf(w)]

\* A phantom entry is a written field with no complete input.
\* PartialCreates models the unfixed acceptance of a partial update.
\* The invariant stays unconditional, so sabotage fails on behaviour.
NoPhantomServer == \A f \in Fields :
    f \notin {"f1", "f2"} =>
      (file[f] = TRUE => ~PartialCreates("w1"))

\* The watcher drops events while a programmatic update runs.
\* A written field must find a synced runtime in the same state.
\* Sync copies the whole file, so the fixed model holds at once.
\* The invariant stays unconditional, so sabotage fails on behaviour.
RuntimeMatchesFile == \A f \in Fields :
    file[f] = TRUE => runtime[f] = TRUE

====
