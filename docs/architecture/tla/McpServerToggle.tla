---- MODULE McpServerToggle ----
EXTENDS Naturals, Sequences
\* Source: McpHub.toggleServerDisabled requests a value. McpHub.restartConnection waits, then connects.
\* Sink: the settings file, the connection row, and its disabled flag.
\* Failure: two writes commit out of order, or two failed writes keep an unsaved value.
\* Failure: a failed disable stops a connect attempt and leaves the row "connecting".
\* Failure: a restart connects a server that was disabled during its delay.
\* Invariants: Consistent, DisabledStays, NotStuck. Each applies when no work is pending.
\* Scope: one server, two toggle requests, and one restart. The write result is an oracle.
\* Gap: another window or editor writes the settings file during a toggle or restart.
\* Gap: a disable during the restart cleanup finds no row. It fails with a visible error.
\* Review #2762 finding #5: sibling writers now merge under the lock.
\* McpSettingsWriters and its property tests cover this former gap. No toggle action changed.
\* Expect: Fixed holds. Unordered, NoResume, and UnguardedRestart each fail.
\* Order: the PR #2762 review came before these invariants. Review ratchet: added 4, gap 0.
\* Property test: src/services/mcp/__tests__/mcp-server-toggle.integration.spec.ts.
\* Result: Fixed holds in 114 states. Unordered, NoResume, and UnguardedRestart fail.
\* The first model failed: an older write did not apply its row. The queue now holds each full toggle.
\* Replay: all six toggle tests fail on the old code and pass on the fix.
\* Cost: one agent; one corrected model, three sabotage configurations.
\* Simplification: move the restart identity check to McpRestartIdentity. No toggle action reads it.
\* Expect: fixed passes in 114 states. Unordered, NoResume, and UnguardedRestart fail as before.
\* Result: fixed passes in 114 states. NoResume fails NotStuck. Unordered and UnguardedRestart fail Consistent.
\* This model does not prove the code.
CONSTANTS Serialize, Resume, GuardRestart
VARIABLES disk, flag, queue, sent, row, restart, removed
vars == <<disk, flag, queue, sent, row, restart, removed>>

Init ==
    /\ disk = FALSE /\ flag = FALSE /\ queue = <<>> /\ sent = 0
    /\ row = "connecting" /\ restart = "none" /\ removed = FALSE

\* A serialized request blocks continuations only when it is first. Without the queue, each blocks at once.
Blocked == flag \/ (Serialize /\ queue # <<>> /\ Head(queue).value)

Request(value) ==
    /\ sent < 2 /\ sent' = sent + 1
    /\ queue' = Append(queue, [value |-> value, before |-> flag])
    /\ flag' = IF Serialize THEN flag ELSE (flag \/ value)
    /\ UNCHANGED <<disk, row, restart, removed>>

Without(i) == [j \in 1..(Len(queue) - 1) |-> IF j < i THEN queue[j] ELSE queue[j + 1]]

\* A failed write restores the flag. The queue makes the restored value equal to the saved value.
Commit(i, ok) ==
    LET request == queue[i]
    IN /\ queue' = Without(i)
       /\ disk' = IF ok THEN request.value ELSE disk
       /\ flag' = IF ok THEN request.value ELSE IF Serialize THEN flag ELSE request.before
       /\ removed' = (removed \/ (ok /\ request.value))
       /\ row' = IF ok /\ request.value THEN "disconnected"
                 ELSE IF ok /\ row = "disconnected" THEN "connecting"
                 ELSE IF ~ok /\ Resume /\ row = "abandoned" THEN "disconnected"
                 ELSE row
       /\ UNCHANGED <<sent, restart>>

Write == \E ok \in BOOLEAN :
    \E i \in 1..Len(queue) : (i = 1 \/ ~Serialize) /\ Commit(i, ok)

\* A connect attempt stops at its next check when the server is blocked.
Setup ==
    /\ row = "connecting"
    /\ row' = IF Blocked THEN "abandoned" ELSE "connected"
    /\ UNCHANGED <<disk, flag, queue, sent, restart, removed>>

RestartBegin ==
    /\ restart = "none" /\ ~Blocked
    /\ restart' = "delay" /\ removed' = FALSE /\ row' = "connecting"
    /\ UNCHANGED <<disk, flag, queue, sent>>

\* The unguarded restart connects with the config that it read before the delay.
RestartResume ==
    /\ restart = "delay" /\ restart' = "done"
    /\ IF GuardRestart /\ (removed \/ Blocked)
       THEN UNCHANGED <<flag, row>>
       ELSE flag' = FALSE /\ row' = "connecting"
    /\ UNCHANGED <<disk, queue, sent, removed>>

Next == (\E value \in BOOLEAN : Request(value)) \/ Write \/ Setup \/ RestartBegin \/ RestartResume
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ disk \in BOOLEAN /\ flag \in BOOLEAN /\ removed \in BOOLEAN
    /\ sent \in 0..2 /\ Len(queue) <= 2
    /\ row \in {"connecting", "connected", "disconnected", "abandoned"}
    /\ restart \in {"none", "delay", "done"}
Idle == queue = <<>> /\ restart # "delay"
Consistent == Idle => flag = disk
DisabledStays == (Idle /\ disk) => row \in {"disconnected", "abandoned"}
NotStuck == (Idle /\ ~disk) => row # "abandoned"
====
