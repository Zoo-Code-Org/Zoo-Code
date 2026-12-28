---- MODULE McpToolStatus ----
\* Source: buildNativeToolsArrayWithRestrictions reports to McpToolStatusTracker.begin for each build.
\* State source: ClineProvider.getStateToPostToWebview.
\* Sink: ExtensionState.mcpToolStatus in the webview, after mergeExtensionState.
\* Failure: the webview keeps an old status after the extension has none. Invariant: Fresh.
\* Failure: the webview shows the status of another task. Invariant: Fresh.
\* Failure: a status change does not reach the webview. Invariant: Fresh.
\* Failure: an older build replaces the result of a newer build. Invariant: LatestWins.
\* Failure: an older build writes its result while the newest build is pending. Property: ObsoleteIgnored.
\* PR 2763 r4836218187. Expect: StalePending passes LatestWins and fails ObsoleteIgnored.
\* Failure: a late post without messages brings the status of the previous task. Invariant: Fresh.
\* Failure: a post reads the status before an await and delivers an old value. Invariant: Fresh.
\* Failure: the chat shows "3 of 3" when the gate sends all allowed tools. Invariant: Partial.
\* PR 2763 r4834700393. Expect: the code before the fix (HideFull FALSE) fails Partial.
\* Oracles: ranking and the gate give any result. One snapshot can arrive after a task switch.
\* Expect (before the code): each removed guard fails its invariant.
\* Added after the first run: Snapshot and Deliver, after a read of mergeExtensionState and its tests.
\* Found: with those actions, the first design failed Fresh (old value after an await). Fixed by ReadLast.
\* Result: the fixed model passes. All seven sabotage configs fail. ShowFull fails Partial in one build.
\* StalePending passed Fresh, LatestWins, and Partial before ObsoleteIgnored. The production guard already holds.
\* Replay: DropStale, PostOnChange, SendNull, ReadLast, CheckTask, and HideFull each fail a test when removed.
\* ShowFull replay: 3 gated tools with initialK 3 reported 3 of 3 before the fix in build-tools.
\* Tests: mcpToolStatus.property.spec.ts, build-tools-dynamic-load, ClineProvider, and ExtensionStateContext.
\* Test gap found: the first property test passed without DropStale. It now checks each later step.
\* Test gap found: the property test passed a tracker that accepts stale results while the newest build is pending.
\* It now checks that each obsolete completion leaves the value unchanged.
\* Review counts: covered 0, added 2 (r4834700393, r4836218187), gap 1 (r4834700385: doc prose). Cost: each run takes less than 5 seconds.
EXTENDS Naturals

CONSTANTS SendNull, DropStale, PostOnChange, CheckTask, ReadLast, HideFull, StalePending
VARIABLES current, status, started, newest, pending, shown, late
vars == <<current, status, started, newest, pending, shown, late>>

Tasks == {1, 2}
\* Gate oracle: it did not run, it sent all allowed tools, or it sent one of two partial selections.
Gates == {"ungated", "full", "a", "b"}
\* The reported status. "none" is null, which hides the indicator.
Report(gate) == IF gate = "ungated" \/ (HideFull /\ gate = "full") THEN "none" ELSE gate
MaxBuilds == 2

Init ==
    /\ current = 1 /\ shown = "none" /\ pending = {} /\ late = <<>>
    /\ status = [t \in Tasks |-> "none"]
    /\ started = [t \in Tasks |-> 0]
    /\ newest = [t \in Tasks |-> [seq |-> 0, value |-> "none"]]

\* A state post. Without SendNull the key is absent, so the merge keeps the old value.
Post(value) == shown' = IF value = "none" /\ ~SendNull THEN shown ELSE value

Begin(t) ==
    /\ started[t] < MaxBuilds
    /\ started' = [started EXCEPT ![t] = @ + 1]
    /\ pending' = pending \cup {<<t, started[t] + 1>>}
    /\ UNCHANGED <<current, status, newest, shown, late>>

Finish(b, gate) ==
    LET result == Report(gate)
        t == b[1]
        seq == b[2]
        accept == ~DropStale \/ seq = started[t] \/ (StalePending /\ <<t, started[t]>> \in pending)
        next == IF accept THEN [status EXCEPT ![t] = result] ELSE status
    IN
    /\ b \in pending /\ pending' = pending \ {b}
    /\ status' = next
    /\ newest' = IF seq > newest[t].seq THEN [newest EXCEPT ![t] = [seq |-> seq, value |-> result]] ELSE newest
    /\ IF PostOnChange /\ next # status
       THEN Post(next[current])
       ELSE UNCHANGED shown
    /\ UNCHANGED <<current, started, late>>

\* A task switch always posts the state.
Switch(t) ==
    /\ t # current /\ current' = t /\ Post(status[t])
    /\ UNCHANGED <<status, started, newest, pending, late>>

\* A post without messages starts: the extension takes a snapshot of the current task.
Snapshot ==
    /\ late = <<>> /\ late' = <<current, status[current]>>
    /\ UNCHANGED <<current, status, started, newest, pending, shown>>

\* It arrives later. ReadLast reads the status after the last await of the snapshot.
Deliver ==
    /\ late # <<>> /\ late' = <<>>
    /\ IF CheckTask /\ late[1] # current
       THEN UNCHANGED shown
       ELSE Post(IF ReadLast THEN status[late[1]] ELSE late[2])
    /\ UNCHANGED <<current, status, started, newest, pending>>

Next ==
    \/ Snapshot \/ Deliver
    \/ \E t \in Tasks : Begin(t) \/ Switch(t)
    \/ \E b \in pending, gate \in Gates : Finish(b, gate)

Spec == Init /\ [][Next]_vars

Fresh == shown = status[current]
\* A newer build that is still pending makes an older result obsolete.
LatestWins ==
    \A t \in Tasks : newest[t].seq = started[t] => status[t] = newest[t].value
\* An obsolete completion leaves the status unchanged, also while the newest build is pending.
ObsoleteIgnored ==
    [][\A b \in pending \ pending' : b[2] # started[b[1]] => status'[b[1]] = status[b[1]]]_vars
\* The indicator shows only a partial selection.
Partial == shown # "full"
====
