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
   Cost: about 15 minutes for model, replay, implementation, and checks.
*)
CONSTANTS CheckLinks, CheckErrors
VARIABLES entry, stage
Kinds == {"missing", "file", "directory", "link", "hardlink", "special", "error"}
Ordinary == entry \in {"missing", "file", "directory"}
Allowed == Ordinary \/ (entry \in {"link", "hardlink"} /\ ~CheckLinks)
                    \/ (entry = "error" /\ ~CheckErrors)
Init == /\ entry \in Kinds /\ stage = "check"
Next == /\ (IF stage = "check" THEN stage' = IF Allowed THEN "copy" ELSE "reject"
             ELSE UNCHANGED stage)
        /\ UNCHANGED entry
Spec == Init /\ [][Next]_<<entry, stage>>
RejectedNeverCopied == ~Ordinary => stage # "copy"
OrdinaryAccepted == Ordinary => stage # "reject"
====
