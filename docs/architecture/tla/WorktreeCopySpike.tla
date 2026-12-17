---- MODULE WorktreeCopySpike ----
(* PR #2988 spike: filesystem outcomes enter the comparison report.
   Expect unsupported, failed and outside-write cases to stay distinct. *)
(* Source: real copy fixtures. Sink: copy-engine-spike integration outcomes.
   Filesystem behavior is an oracle; this model cannot prove containment. *)
(* Cost: about 10 minutes. Base: 8 states pass; two faults fail.
   Linux tests: 16 pass. No production engine choice is part of this model.
   Windows links and module resolution require real runner evidence.
   Ratchet: covered=0, added=1 (outside-tree comparison), gap=0.
   A sentinel-only metric missed new outside files; manifests now detect them. *)
CONSTANTS Outcomes, IgnoreOutside, IgnoreUnsupported
VARIABLE observation
Init == observation \in Outcomes
Next == UNCHANGED observation
Reported == IF ~observation.supported /\ ~IgnoreUnsupported THEN "unsupported"
            ELSE IF observation.outside /\ ~IgnoreOutside THEN "unsafe"
            ELSE IF observation.error THEN "error" ELSE "copied"
UnsupportedIsNotPass == ~observation.supported => Reported # "copied"
OutsideIsNotPass == observation.outside => Reported # "copied"
====
