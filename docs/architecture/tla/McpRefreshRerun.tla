---- MODULE McpRefreshRerun ----
EXTENDS Naturals
\* Source: handleMcpEnabledChange saves mcpEnabled, then calls McpHub.refreshAllConnections.
\* Sink: the server rows that refreshOnce builds from the enabled state it reads.
\* Failure: a call during a running refresh returns early, so the rows keep the old state (PR #2762 review #5).
\* Invariant: RowsMatchEnabled. When no refresh runs, the rows match the latest enabled state.
\* Fix rule: a call during a run asks for one more run. The run repeats until no call is pending.
\* Scope: two state changes. The refresh body is one read of the state and one write of the rows.
\* Review ratchet: added 1 for review #5. The review came before this spec.
\* Expect: Fixed holds. DropRequest fails RowsMatchEnabled.
\* Result: Fixed holds in 12 states. DropRequest fails RowsMatchEnabled at 9 states.
\* Replay: the McpHub.spec.ts re-enable test failed before the fix and passes after it.
\* Cost: one agent; one model and one regression test.
CONSTANT Rerun
VARIABLES enabled, changes, phase, readValue, rows, again
vars == <<enabled, changes, phase, readValue, rows, again>>

Init ==
    /\ enabled = FALSE /\ changes = 0
    /\ phase = "idle" /\ readValue = FALSE /\ rows = FALSE /\ again = FALSE

ChangeEnabled ==
    /\ changes < 2
    /\ enabled' = ~enabled /\ changes' = changes + 1
    /\ IF phase = "idle"
       THEN phase' = "read" /\ UNCHANGED again
       ELSE again' = (again \/ Rerun) /\ UNCHANGED phase
    /\ UNCHANGED <<readValue, rows>>

ReadState ==
    /\ phase = "read" /\ phase' = "write" /\ readValue' = enabled
    /\ UNCHANGED <<enabled, changes, rows, again>>

WriteRows ==
    /\ phase = "write" /\ rows' = readValue
    /\ phase' = IF again THEN "read" ELSE "idle"
    /\ again' = FALSE
    /\ UNCHANGED <<enabled, changes, readValue>>

Next == ChangeEnabled \/ ReadState \/ WriteRows
Spec == Init /\ [][Next]_vars

RowsMatchEnabled == phase = "idle" => rows = enabled
====
