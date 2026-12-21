---- MODULE WorktreeCopyDestination ----
(* PR #2988. Source: existing destination entries. Sink: native copy or copyFile.
   WorktreeIncludeService checks the root and each selected destination subtree.
   Failure: a refused destination reaches the copy sink.
   Invariants: RejectedNeverCopied and OrdinaryAccepted.
   Expected: reproduce the known link bug, with no independent finding.
   Entry kinds and read failures are oracles. No concurrent local writer is assumed.
   The model does not prove containment against changes after the check.
   Missing destinations and ordinary files/directories must remain accepted.
   Fault configs omit link or read-error checks. Replay uses real filesystem links.
   Result: base passes 14 states; both fault checks fail as expected.
   Real replay: six destination-alias cases fail before the guard, then pass.
   The 28 focused tests pass, including ordinary copies. No new finding.
   Review ratchet: add undecodable names before editing the guard (1 added).
   Existing error and accept invariants cover the test gaps (covered).
   Workflow and historical document claims are outside this model (gap).
   Expect the name-check fault to fail; replay the real invalid-byte link.
   Ratchet result: 1 covered, 1 added, 2 gaps. Base passes 16 states.
   All three faults fail. The invalid-byte replay changes the outside sentinel
   before the fix; it passes afterward. All 31 copy and 3 workflow tests pass.
   Three real-code faults for accept and I/O error paths are killed by tests.
   Simplification: one copy implementation and one guard; remove the rejected
   candidate and its report machinery. Resolve the target root once per call.
   Derive the copy verdict from the entry; remove the redundant check stage.
   Expect eight input states and the same three faults; no new finding.
   This is a decision table. Real tests check invocation order before copy.
   Keep per-item root validation and all real security regressions.
   The existing platform matrix runs them; no separate measurement job remains.
   The completed measurement job is retired after both platform runs.
   Preserve results and exact reproduction instructions in the PR description.
   Its report and scheduling models no longer have a maintained source or sink.
   Simplification result: eight states pass and all three faults fail.
   All 83 core and 319 remaining workflow tests pass. No new security finding.
   Cost: about 10 minutes for deletion, model reduction, and local validation.
   Cost: about 15 minutes for model, replay, implementation, and checks.
*)
CONSTANTS CheckLinks, CheckErrors, CheckNames
VARIABLE entry
Kinds == {"missing", "file", "directory", "link", "hardlink", "special", "error", "undecodable"}
Ordinary == entry \in {"missing", "file", "directory"}
Allowed == Ordinary \/ (entry \in {"link", "hardlink"} /\ ~CheckLinks)
                    \/ (entry = "error" /\ ~CheckErrors)
                    \/ (entry = "undecodable" /\ ~CheckNames)
Init == entry \in Kinds
Next == UNCHANGED entry
Spec == Init /\ [][Next]_entry
RejectedNeverCopied == ~Ordinary => ~Allowed
OrdinaryAccepted == Ordinary => Allowed
====
