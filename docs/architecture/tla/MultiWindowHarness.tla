---- MODULE MultiWindowHarness ----
(* PR #2990. Source: coordinator-owned child processes. Sink: stopOwnedProcesses.
   Failure: teardown reports success while a child process remains alive.
   Expected: the owner-only fallback fails when another driver never starts.
   CodeRabbit lifecycle review adds this finding (1 added, 0 covered, 0 gap).
   Shutdown response is an oracle. The helper must wait for close or fail.
   This model checks successful teardown; OS refusal is an explicit error.
   Replay: real Electron Node children ignore SIGTERM. The E2E checks each
   process closes for child counts one, two, and three before cleanup returns.
   Authored after the first helper edit. Cost: about five minutes with replay.
   Results: base passes (25 states); owner-only sabotage fails (20 states).
   Real three-host and process-count E2E pass. Owner-only replay fails the
   real process assertion, with an independent test cleanup to prevent leaks.
   The model checks its abstraction.
   Claude crash diagnosis: Chromium ring-buffer allocation fails before host C
   starts in a container with 64 MB shared memory. Expected: use temporary
   files on Linux so all three hosts can start. Runtime allocation is outside
   this ownership model (1 gap); the real three-host E2E is the replay.
   Source: Chromium base/base_switches.cc, kDisableDevShmUsage.
   Failure: a renderer crash prevents the third credential probe from running.
   Required result: all three distinct hosts complete and cleanup closes them.
   Cost: about ten minutes for logs, review, source checks, and the replay.
   The ownership base and sabotage run again for this change.
*)
CONSTANT OnlyOwner
Children == {"a","b","c"}
VARIABLES live, phase
vars == <<live,phase>>
Init == /\ live \in SUBSET Children /\ phase = "shutdown"
Shutdown == /\ phase = "shutdown" /\ live' \in SUBSET live /\ phase' = "force"
Cleanup == /\ phase = "force" /\ phase' = "done"
           /\ live' = live \ (IF OnlyOwner THEN {"a"} ELSE Children)
StopFailed == /\ phase = "force" /\ phase' = "error" /\ UNCHANGED live
Next == Shutdown \/ Cleanup \/ StopFailed
NoOwnedChildrenRemain == phase = "done" => live = {}
Spec == Init /\ [][Next]_vars
====
