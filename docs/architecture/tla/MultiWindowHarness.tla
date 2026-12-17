---- MODULE MultiWindowHarness ----
(* Review #3095 interruption: SIGINT, SIGTERM and runner exit must trigger owned cleanup.
   Claude Medium ratchet: a second interrupt must still use the cleanup handler.
   Expected: the once-only fault fails with a live child.
   Expected: the skipped-signal fault leaves a child alive. Signal delivery is an oracle.
   Cost: one action and real runner-interruption tests; known review finding.
   This layer: base 25 states; owner-only and once-only faults 20; signal fault 12.
   Real repeated SIGINT and SIGTERM tests fail with once handlers and pass with on handlers.
   PR #2990. Source: coordinator-owned child processes. Sink: stopOwnedProcesses.
   Failure: teardown reports success while a child process remains alive.
   Expected: the owner-only fallback fails when another driver never starts.
   CodeRabbit lifecycle review adds this finding (1 added, 0 covered, 0 gap).
   Shutdown response is an oracle. The helper must wait for close or fail.
   This model checks successful teardown; OS refusal is an explicit error.
   Replay: real Electron Node children ignore SIGTERM. The E2E checks each
   process closes for child counts one, two, and three before cleanup returns.
   Authored after the first helper edit. Cost: about five minutes with replay.
   Historical results: base passed in 25 states; owner-only fault failed in 20.
   Current results: base passes in 49 states; owner-only fault fails in 36.
   Historical #2990: three-host E2E and Node process-count tests passed. Owner-only replay fails the
   real process assertion, with an independent test cleanup to prevent leaks.
   Review ratchet: process cleanup now runs as a Node test, without VS Code.
   The three-host test retains the storage boundary. The coordinator consumes
   every completed result after its wait, so a late file cannot be omitted.
   Expected: the ownership states remain the same. File publication is a gap
   in this model; the real three-host test checks all final results.
   Regular E2E runs now own fresh client user-data storage. Expected: files
   and encrypted client records start together, without residue from a prior
   run. Client storage initialization is a gap here; real-host tests replay it.
   VS Code 1.100 StorageMainService.getStorageOptions disables application
   storage when extensionTestsPath is set. Expected: an installed restart
   driver uses real storage, like the multi-window driver. The verify phase
   asserts the restored provider before configuring anything. This is a model
   gap; the real two-process restart test is the replay.
   Restart CI has no OS keyring. Expected: mock-only Linux launches select
   the basic test backend so the second process can read stored mock keys.
   Encryption-backend availability is a gap; the real restart E2E replays it.
   Claude adds a deadline for a driver that never activates or finishes.
   Process ownership is covered; timer expiry is an oracle in this model.
   A real Node child replays expiry and checks the process has closed.
   The installed driver always requests quit in finally.
   The model checks its abstraction.
   Claude crash diagnosis: Chromium ring-buffer allocation fails before host C
   starts in a container with 64 MB shared memory. Expected: use temporary
   files on Linux so all three hosts can start. Runtime allocation is outside
   this ownership model (1 gap); the real three-host E2E is the replay.
   Source: Chromium base/base_switches.cc, kDisableDevShmUsage.
   Failure: a renderer crash prevents the third credential probe from running.
   Required result: all three distinct hosts complete and cleanup closes them.
   Milestone: the three-host immediate-handoff and fresh-host workflow passed.
   The owned-process Node test passed. The four-host reset and fresh-host check passed.
   Cost: reused model, Node process tests and real VS Code replay.
   Review #3095: added explicit attribution of historical evidence.
   The ownership base and sabotage run again for this change.
   CI #3095 exposed in-memory secrets in the old restart launcher.
   RestartStorage models the installed driver and its assertion-before-setup rule.
   The two-host restart, four-host storage workflow and owned-process test passed.
*)
CONSTANTS OnlyOwner, SkipSignalCleanup, OnceSignalHandler
Children == {"a","b","c","d"}
VARIABLES live, phase
vars == <<live,phase>>
Init == /\ live \in SUBSET Children /\ phase = "shutdown"
Shutdown == /\ phase = "shutdown" /\ live' \in SUBSET live /\ phase' = "force"
Cleanup == /\ phase = "force" /\ phase' = "done"
           /\ live' = live \ (IF OnlyOwner THEN {"a"} ELSE Children)
StopFailed == /\ phase = "force" /\ phase' = "error" /\ UNCHANGED live
Interrupt == /\ phase = "shutdown" /\ phase' = "done"
             /\ live' = IF SkipSignalCleanup THEN live ELSE {}
InterruptAgain == /\ phase = "force" /\ phase' = "done"
                  /\ live' = IF OnceSignalHandler THEN live ELSE {}
Next == Shutdown \/ Cleanup \/ StopFailed \/ Interrupt \/ InterruptAgain
NoOwnedChildrenRemain == phase = "done" => live = {}
Spec == Init /\ [][Next]_vars
====
