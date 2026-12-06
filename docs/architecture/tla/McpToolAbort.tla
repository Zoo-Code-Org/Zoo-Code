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
CONSTANT Callback
VARIABLES aborted, read, value
vars == <<aborted, read, value>>
Init == aborted = FALSE /\ read = FALSE /\ value = FALSE
Change == /\ aborted' = ~aborted /\ read' = FALSE /\ UNCHANGED value
Read == /\ read' = TRUE
        /\ value' = CASE Callback = "live" -> aborted
                       [] Callback = "inverted" -> ~aborted
                       [] OTHER -> FALSE
        /\ UNCHANGED aborted
Next == Change \/ Read
Spec == Init /\ [][Next]_vars
LiveAbort == read => value = aborted
====
