---- MODULE McpConnectionOwnership ----
EXTENDS Naturals
\* Source: McpHub.deleteConnection removes a connection and awaits SDK cleanup.
\* Sink: isCurrentOAuthConnection gates continuations; cleanup must preserve a replacement.
\* Failure: removing the closing set permits access while the old connection remains registered.
\* Failure: cleanup by server name removes a replacement published during the await.
\* Invariants: NoStaleAccess, ReplacementRetained, RecoveryVisible. McpSetupPermit holds NoLateSetup.
\* Expect: synchronous removal replaces the closing-set guard. No new defect is expected.
\* Cost: one agent; a two-connection model, property tests, and a runtime refactor.
\* Result: fixed holds in 28 states. LateDetach fails at 5, DeleteReplacement at 11, LateSetup at 9.
\* Finding: the refactor needs cancellation to invalidate its reconnect setup permit.
\* Replay: the held HTTP initialize case passes after cancelling the owned setup.
\* Runtime sabotage: late registry removal fails two tests; missing setup cancellation fails one.
\* Review ratchet: PR #2762, follow-up D in the supplied review. Added 1, covered 0, gap 0.
\* Expect: StopReconnect without KeepStoppedRow violates RecoveryVisible.
\* Cost: one agent; row visibility model and real HTTP regression cases.
\* Follow-up result: LostRecoveryRow fails at 10 states. Cancel and timeout fail before the fix.
\* Replay: both error rows are posted to the panel and can restart against a real HTTP server.
\* Runtime sabotage: removing recovery fails the cancel and timeout cases. A later delete still wins.
\* Gap: the model does not describe SDK resource cleanup or browser behavior.
\* Simplification: McpHub.stopOAuthReconnect performs StopReconnect as one synchronous operation.
\* Source: a cancel cleanup on the flow supplies the server name, source, revision, and config.
\* Sink: cleanup starts, and a cancel retains the error row before any await.
\* Expect: existing RecoveryVisible and ReplacementRetained still hold. No new defect is expected.
\* Cost: one agent; function extraction with no extra model state or dependencies.
\* Simplification result: fixed holds in 28 states and all four failure variants still fail.
\* Null result: all 17 HTTP cases pass after extraction. No new runtime defect was found.
\* Runtime sabotage: removing the extracted recovery step fails cancel and timeout cases.
\* The second PR #2762 review (#21, #52) removed the timeout reconnect path and the unused CheckClosing.
\* Simplification: stopOAuthReconnect runs only for a cancel, as a flow cleanup. Model unchanged.
\* Gap: the rediscovery reconnect has no flow. The integration spec covers its removal check.
\* Review #2762 finding #9: covered. connectionKey retains the name and source at every writer.
\* The helper extraction changes no ownership transition. This model does not parse string keys.
\* Null result: source isolation tests and the fixed and sabotage configurations still pass.
\* Simplification: setup permit state is disjoint, so McpSetupPermit checks it. ContinueOld changed only
\* its latch, so NoStaleAccess is a state invariant. ReplacementRetained is an action property.
\* Expect: fixed holds in fewer than 28 states. LateDetach, DeleteReplacement, LostRecoveryRow fail.
\* Result: fixed holds in 7 states (was 28). LateDetach fails NoStaleAccess at 2, DeleteReplacement
\* fails ReplacementRetained at 5, LostRecoveryRow fails RecoveryVisible at 5. Cost: one agent.
CONSTANTS DetachBeforeClose, PreserveReplacement, KeepStoppedRow
\* registered = 3 is a disconnected row with an error and an enabled retry action.
VARIABLES registered, closing, recoveryRequired
vars == <<registered, closing, recoveryRequired>>
Init == registered = 1 /\ closing = 0 /\ recoveryRequired = FALSE
BeginClose ==
    /\ closing = 0 /\ registered = 1
    /\ closing' = 1
    /\ registered' = IF DetachBeforeClose THEN 0 ELSE registered
    /\ UNCHANGED recoveryRequired
PublishReplacement ==
    /\ closing = 1 /\ registered # 2
    /\ registered' = 2 /\ recoveryRequired' = FALSE
    /\ UNCHANGED closing
CompleteClose ==
    /\ closing = 1
    /\ registered' = IF PreserveReplacement /\ registered \in {2, 3} THEN registered ELSE 0
    /\ closing' = 2
    /\ UNCHANGED recoveryRequired
\* A cancellation stops reconnect, but retains an error row. The timer cannot fire during a reconnect.
StopReconnect ==
    /\ registered = 2
    /\ registered' = IF KeepStoppedRow THEN 3 ELSE 0
    /\ recoveryRequired' = TRUE
    /\ UNCHANGED closing
Next == StopReconnect \/ BeginClose \/ PublishReplacement \/ CompleteClose
Spec == Init /\ [][Next]_vars
TypeOK == registered \in 0..3 /\ closing \in 0..2 /\ recoveryRequired \in BOOLEAN
\* An old continuation can run in any state. It must not find the closing connection registered.
NoStaleAccess == ~(registered = 1 /\ closing = 1)
ReplacementRetained == [][(closing = 1 /\ closing' = 2 /\ registered \in {2, 3}) => registered' = registered]_vars
RecoveryVisible == recoveryRequired => registered = 3
====
