---- MODULE McpToolAbort ----
\* Source: Task.abort. UseMcpToolTool.handle passes a callback to McpHub.callTool.
\* Sink: the callback result after sign-in, before the retried tools/call.
\* Failure: a constant or inverted callback permits a stopped task, or blocks an active task.
\* Invariant: LiveAbort reads the current task flag for each callback invocation.
\* Scope: task status changes and callback reads. OAuth outcomes are separate model inputs.
\* Expect: the live callback holds; constant and inverted callbacks fail.
\* Order: PR #2762 finding #2 was read first. Review: added 1, covered 0, gap 0.
\* Property test: src/core/tools/__tests__/useMcpToolTool.spec.ts reads false, true, false.
\* Result: fixed holds in six states. Constant and Inverted each fail.
\* Replay: both callback tests fail for constant and inverted code mutations and pass after restore.
\* Cost: one agent, one boolean and one read result. No production defect was found.
\* Simplification: Change and Read changed no other state, so each read sees any flag value.
\* LiveAbort becomes an ASSUME over the flag. Expect: fixed passes, Constant and Inverted fail.
\* Result: fixed passes with 0 states. Constant and Inverted fail on LiveAbort. Cost: one agent.
CONSTANT Callback
Result(aborted) == CASE Callback = "live" -> aborted
                     [] Callback = "inverted" -> ~aborted
                     [] OTHER -> FALSE
ASSUME LiveAbort == \A aborted \in BOOLEAN : Result(aborted) = aborted
====
