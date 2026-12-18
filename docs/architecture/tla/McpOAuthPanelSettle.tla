---- MODULE McpOAuthPanelSettle ----
\* Source: a 401 reaches McpHub._initiateOAuthFlow. performOAuthFlow retries or gives up.
\* Sink: the server row and the last list that notifyWebviewOfServerChanges posts.
\* Failure: a failed reconnect posts nothing, so the panel stays "connecting".
\* Failure: a reconnect that throws before the push removes the row.
\* Failure: a second 401 joins a flow that already surfaced its error, so no writer remains.
\* Invariants: Settled, PanelMatches, RowKept.
\* Scope: one server. The reconnect result and the failure point are oracles.
\* Expect: Fixed holds. SilentFail, DropRow, and LateFinish each fail.
\* Order: the PR #2762 review came before these invariants. Review ratchet: added 3.
\* Property test: src/services/mcp/__tests__/mcp-oauth-ownership.integration.spec.ts.
\* Result: Fixed holds in 4 states. SilentFail fails at 4, DropRow at 4, LateFinish at 7.
\* Replay: both reconnect failures and the late second 401 fail on the old code and pass on the fix.
\* Cost: one agent; three variables, no new dependency.
\* Review #2762 finding #11: gap. Toast approval is outside this row model.
\* Real HTTP tests now cover Authenticate, dismiss with cancel, and approval timeout.
\* Cost: one agent; three table cases. The fixed and sabotage models remain unchanged.
\* PR #3041 CI: fixture lifetime is a gap (1); this model assumes a live panel owner.
\* Before the edit, expect GC to lose the test provider held only through WeakRef.
\* Replay: a 10 ms GC interval with --execArgv=--expose-gc reproduces the missing row.
\* Retaining the provider in the harness makes the same replay pass; runtime is unchanged.
\* Expect the existing model and faults to stay unchanged: no new model finding.
\* Result: unchanged base passes 4 states; all three fault checks fail. Null model result.
\* All 41 real HTTP tests pass after the fixture fix; the forced-GC replay also passes.
\* Main now includes the same fixture ownership fix in #2948; this branch uses that version.
\* Cost: about 5 minutes for ownership inspection, GC replay, and the two-line fix.
\* CI ratchet: the live HTTP fixture must own the WeakRef target until close.
\* Expect: collection fails the lifetime invariant without a fixture owner.
\* GC timing is an oracle. This models the open fixture, not production provider ownership.
\* Cost: one boolean and one collection action; existing HTTP regressions replay the failure.
\* Result: base stays at 4 states; weak-owner fault fails at 3. Full services coverage passes 6,175 tests.
CONSTANTS NotifyOnFail, KeepRow, FinishBeforeNotify, StrongFixtureOwner
VARIABLES row, panel, flow, providerAlive
vars == <<row, panel, flow, providerAlive>>

Init == providerAlive = TRUE /\ row = "connected" /\ panel = "connected" /\ flow = "none"

\* A 401 sets "connecting" and starts a flow, or joins the registered flow.
Reject ==
    /\ row # "none"
    /\ row' = "connecting"
    /\ flow' = IF flow = "none" THEN "running" ELSE flow
    /\ UNCHANGED <<panel, providerAlive>>

\* The retry limit surfaces an error. The old order ends the flow after the panel update.
Exhaust ==
    /\ flow = "running"
    /\ row' = "disconnected" /\ panel' = "disconnected"
    /\ flow' = IF FinishBeforeNotify THEN "none" ELSE "surfacing"
    /\ UNCHANGED providerAlive

FinishExhaust == flow = "surfacing" /\ flow' = "none" /\ UNCHANGED <<row, panel, providerAlive>>

ReconnectOk ==
    /\ flow = "running"
    /\ row' = "connected" /\ panel' = "connected" /\ flow' = "none"
    /\ UNCHANGED providerAlive

\* "pushed" is true when connectToServer added the new row before it failed.
ReconnectFail ==
    /\ flow = "running"
    /\ \E pushed \in BOOLEAN : row' = IF pushed \/ KeepRow THEN "disconnected" ELSE "none"
    /\ panel' = IF NotifyOnFail THEN row' ELSE "connecting"
    /\ flow' = "none"
    /\ UNCHANGED providerAlive

CollectProvider == /\ ~StrongFixtureOwner /\ providerAlive /\ providerAlive' = FALSE
                   /\ UNCHANGED <<row, panel, flow>>
FixtureProviderAlive == providerAlive
Next == Reject \/ Exhaust \/ FinishExhaust \/ ReconnectOk \/ ReconnectFail \/ CollectProvider
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ row \in {"connected", "connecting", "disconnected", "none"}
    /\ panel \in {"connected", "connecting", "disconnected", "none"}
    /\ flow \in {"none", "running", "surfacing"}
Settled == flow = "none" => row # "connecting"
PanelMatches == flow = "none" => panel = row
RowKept == row # "none"
====
