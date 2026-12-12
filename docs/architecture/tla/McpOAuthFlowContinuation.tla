---- MODULE McpOAuthFlowContinuation ----
\* Split from McpOAuthFlowEnd: no flow ownership or timer action reads these inputs.
\* Source: an await resumes, a token or toast callback claims work, or a tool call reads the flow outcome.
\* Sink: the connection row, the reconnect work, and the tool retry.
\* Failure: stale work changes a replacement connection. Two callbacks both claim one flow.
\* Failure: a tool call retries after a flow that did not connect.
\* Invariants: NoStaleWrite, OneContinuation, ToolRequiresSuccess. Ratchet counts stay in McpOAuthFlowEnd.
\* Simplification: each check had one step and no order, so each input is now any value.
\* Expect: fixed passes. StaleContinuation, DoubleClaim, and IgnoreOutcome each fail their own assumption.
\* Result: fixed passes with 0 states. Each variant fails only its own assumption. Cost: one agent.
CONSTANTS GuardContinuation, ClaimOnce, CheckOutcome

Results == {"connected", "cancelled", "failed", "removed", "timed-out"}
CanClaim(claimed) == ~claimed \/ ~ClaimOnce
Retries(result) == ~CheckOutcome \/ result = "connected"

ASSUME NoStaleWrite == \A current \in BOOLEAN : current \/ GuardContinuation
ASSUME OneContinuation == \A claimed \in BOOLEAN : CanClaim(claimed) => ~claimed
ASSUME ToolRequiresSuccess == \A result \in Results : Retries(result) => result = "connected"
====
