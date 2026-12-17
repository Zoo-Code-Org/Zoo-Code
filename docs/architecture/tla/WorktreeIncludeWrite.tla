---- MODULE WorktreeIncludeWrite ----
(* PR #2987: createWorktreeInclude writes a worktree directory entry.
   Before review: expect writes not to change a symlink target. *)
(* Review added atomic replace and failure cleanup checks.
   Fixed parent directory, rename, and successful rm are assumed contracts. *)
(* Ratchet: one covered (link targets), two added (late swap and cleanup),
   three gaps (permissions, native Windows links, generated property tests). *)
(* Hard links replay replace semantics. A failed write replays cleanup.
   Parent swaps, ACLs, and crashes are outside this bounded model. *)
(* Cost: about 20 minutes. Fixed config: 16 states pass. Three faults fail.
   Public tests: 26 pass. This model does not prove the code correct. *)
EXTENDS TLC
CONSTANTS RejectLinks, AtomicReplace, CleanTemp
VARIABLES originalKind, kind, phase, external, temporary
vars == <<originalKind, kind, phase, external, temporary>>
Init == /\ originalKind \in {"absent", "file", "link", "directory"}
        /\ kind = originalKind
        /\ phase = "check" /\ external = "old" /\ temporary = FALSE
Check == /\ phase = "check"
         /\ IF kind = "directory" \/ (kind = "link" /\ RejectLinks)
                THEN phase' = "rejected" /\ UNCHANGED temporary
                ELSE phase' = "prepared" /\ temporary' = TRUE
         /\ UNCHANGED <<originalKind, kind, external>>
Swap == /\ phase = "prepared" /\ kind # "link"
        /\ kind' = "link" /\ UNCHANGED <<originalKind, phase, external, temporary>>
Write == /\ phase = "prepared" /\ phase' = "done"
         /\ external' = IF ~AtomicReplace /\ kind = "link" THEN "new" ELSE external
         /\ kind' = "file" /\ temporary' = ~CleanTemp
         /\ UNCHANGED originalKind
Fail == /\ phase = "prepared" /\ phase' = "failed" /\ temporary' = ~CleanTemp
        /\ UNCHANGED <<originalKind, kind, external>>
Next == Check \/ Swap \/ Write \/ Fail
ExternalUnchanged == external = "old"
NoTemporaryOnReturn == phase \in {"done", "failed", "rejected"} => ~temporary
LinkRejectedAtCheck == originalKind = "link" => phase # "prepared"
====
