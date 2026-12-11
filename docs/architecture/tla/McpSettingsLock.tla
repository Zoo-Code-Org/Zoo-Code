---- MODULE McpSettingsLock ----
\* Models the McpHub settings mutators in src/services/mcp/McpHub.ts
\* (updateServerConfig, deleteServer, updateServerToolList) and the shared
\* advisory file lock they use through safeWriteJson and src/utils/fileLock.ts.
\* Source: a window reads the settings file. Sink: the file content the write
\* replaces. Every other part of McpHub is an oracle.
\* Failure: a window reads the file before taking the lock and writes from that
\* stale read, so an update the other window already committed is erased.
\* Invariant NoLostUpdate: every update a window has committed is still in the
\* file. Its opposite is the failure sentence above.
\* Modes: "StaleRead" reads outside the lock (the unfixed code). "LockedRead"
\* re-reads the file while holding the lock inside the write (the fixed code:
\* the merge callback safeWriteJson runs under its own lock).
\* Expected before the run: StaleRead fails NoLostUpdate with a two-window
\* trace (read, read, commit, commit). LockedRead holds.
\* The `read` flag keeps the unfixed-mode counterexample faithful: the code
\* always reads before it writes, so a commit with no prior read must not
\* happen. A commit after a stale read is the defect; a fresh read resets it.
\* Configs: McpSettingsLock.cfg (LockedRead) must pass.
\* McpSettingsLock.StaleRead.cfg must fail NoLostUpdate.
\* Cost and result (2026-12-10): LockedRead passes with 12 distinct states,
\* under 5 s. StaleRead violates NoLostUpdate in 5 states: Read(w1), Read(w2),
\* Commit(w1), Commit(w2) -- w2 commits from its pre-lock snapshot and erases
\* the update w1 already committed. That trace is the two-window clobber the
\* issue reports. Expected result confirmed; no false alarm found.

EXTENDS Naturals

CONSTANTS Protocol

Writers == {"w1", "w2"}
Fields == {"f1", "f2"}
FieldOf(w) == IF w = "w1" THEN "f1" ELSE "f2"

VARIABLES file, snap, lock, done, read
vars == <<file, snap, lock, done, read>>

Init == /\ file = [f \in Fields |-> FALSE]
        /\ snap = [w \in Writers |-> [f \in Fields |-> FALSE]]
        /\ lock = "none"
        /\ done = {}
        /\ read = [w \in Writers |-> FALSE]

\* A window reads the settings file. The unfixed code reads it while no lock
\* is held, so another window can write between this read and the write.
Read(w) == /\ Protocol = "StaleRead"
           /\ snap' = [snap EXCEPT ![w] = file]
           /\ read' = [read EXCEPT ![w] = TRUE]
           /\ UNCHANGED <<file, lock, done>>

\* A window takes the advisory lock. Only the fixed code path takes the lock
\* as a step of its own: its read inside the write must then see every
\* committed update.
Acquire(w) == /\ Protocol = "LockedRead"
              /\ lock = "none"
              /\ lock' = w
              /\ UNCHANGED <<file, snap, done, read>>

\* A window replaces the file. StaleRead writes its pre-lock snapshot with its
\* own field set, then drops the lock (acquire, write and release fold into
\* one step because the written content is fixed before the lock is taken).
\* LockedRead re-reads the file while it holds the lock, so the write is an
\* atomic read-modify-write.
Commit(w) ==
    /\ ( IF Protocol = "StaleRead"
         THEN /\ read[w]
              /\ lock = "none"
              /\ file' = [f \in Fields |-> IF f = FieldOf(w) THEN TRUE ELSE snap[w][f]]
              /\ lock' = lock
              /\ read' = [read EXCEPT ![w] = FALSE]
         ELSE /\ lock = w
              /\ file' = [file EXCEPT ![FieldOf(w)] = TRUE]
              /\ lock' = "none"
              /\ read' = [read EXCEPT ![w] = TRUE] )
    /\ done' = done \cup {w}
    /\ UNCHANGED <<snap>>

Next == \E w \in Writers : Read(w) \/ Acquire(w) \/ Commit(w)

Spec == Init /\ [][Next]_vars

TypeOK == /\ file \in [Fields -> BOOLEAN]
          /\ snap \in [Writers -> [Fields -> BOOLEAN]]
          /\ lock \in Writers \cup {"none"}
          /\ read \in [Writers -> BOOLEAN]
          /\ done \subseteq Writers

NoLostUpdate == \A w \in done : file[FieldOf(w)]

====
