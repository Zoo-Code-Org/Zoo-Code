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
   Cost: about 15 minutes for model, replay, implementation, and checks.
*)
CONSTANTS CheckLinks, CheckErrors, CheckNames
VARIABLES entry, stage
Kinds == {"missing", "file", "directory", "link", "hardlink", "special", "error", "undecodable"}
Ordinary == entry \in {"missing", "file", "directory"}
Allowed == Ordinary \/ (entry \in {"link", "hardlink"} /\ ~CheckLinks)
                    \/ (entry = "error" /\ ~CheckErrors)
                    \/ (entry = "undecodable" /\ ~CheckNames)
Init == /\ entry \in Kinds /\ stage = "check"
Next == /\ (IF stage = "check" THEN stage' = IF Allowed THEN "copy" ELSE "reject"
             ELSE UNCHANGED stage)
        /\ UNCHANGED entry
Spec == Init /\ [][Next]_<<entry, stage>>
RejectedNeverCopied == ~Ordinary => stage # "copy"
OrdinaryAccepted == Ordinary => stage # "reject"
====
