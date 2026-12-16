---- MODULE NonInteractiveAsk ----
\* Models AskDispatcher.handleMcpApproval in apps/cli/src/agent/ask-dispatcher.ts.
\* Source: the nonInteractive branch of handleMcpApproval.
\* Sink: sendApprovalResponse, which sends the askResponse message the extension waits for.
\* Failure: YOLO mode claims the use_mcp_server ask handled and sends no approval response.
\* The extension waits, and the MCP tool call is interrupted before it runs (issue 2835).
\* Invariant: HandledImpliesAnswered. A handled ask has an approval response sent.
\* Not modeled: the interactive prompt path. Every branch there sends a response.
\* Not modeled: the payload parse. JSON.parse is an oracle; it shapes the display only.
\* Not modeled: the duplicate-ts guard. The first entry of the ask sends the response.
\* Expected before the fix: Silent fails HandledImpliesAnswered. Fixed passes.
\* Result: Fixed holds in 2 distinct states. Silent fails HandledImpliesAnswered in 2 states.
\* Cost: TLC runs in under 1 second per config. Agent time is not measured.

CONSTANT SilentApproval   \* TRUE models the pre-fix branch: claim handled, send nothing

VARIABLES handled, answered   \* handled: what the dispatcher claims. answered: a response was sent

vars == <<handled, answered>>

Init == handled = FALSE /\ answered = FALSE

\* One event: the use_mcp_server ask reaches the dispatcher in YOLO mode.
\* Both code versions claim the ask. Only the fixed code sends the response.
McpAskHandled ==
    /\ handled' = TRUE
    /\ answered' = ~SilentApproval

Next == McpAskHandled

Spec == Init /\ [][Next]_vars

TypeOK == handled \in BOOLEAN /\ answered \in BOOLEAN

\* Safety: a handled ask has an approval response sent.
HandledImpliesAnswered == ~handled \/ answered
====
