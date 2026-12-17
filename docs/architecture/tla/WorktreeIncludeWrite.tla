---- MODULE WorktreeIncludeWrite ----
(* PR #2987: createWorktreeInclude takes content to a new directory entry.
   Expect existing entries to stay unchanged and at most one creator to commit. *)
(* Review replaced overwrite and temporary staging with create-only behavior.
   Before this fix: expect existing entries to stay unchanged and one winner. *)
(* Ratchet: two added (existing entries and concurrent creation), three gaps
   (native Windows links, late link swaps, partial failed writes). No staging. *)
(* Fixed parent and local filesystem calls are contracts. A pessimistic Windows
   dangling-link outcome checks the entry guard. Late link swaps are a gap. *)
(* Cost: about 25 minutes. Fixed config: 44 states pass. Two faults fail.
   Tests: 26 pass. Both code-guard faults fail tests. No new defect found. *)
EXTENDS FiniteSets, Naturals
CONSTANTS Actors, Platforms, InitialKinds, Precheck, Exclusive
VARIABLES platform, originalKind, kind, phases, winners, external
vars == <<platform, originalKind, kind, phases, winners, external>>
Init == /\ platform \in Platforms /\ originalKind \in InitialKinds
        /\ kind = originalKind /\ phases = [w \in Actors |-> "check"]
        /\ winners = {} /\ external = "old"
Check(w) == /\ phases[w] = "check"
            /\ phases' = [phases EXCEPT ![w] = IF Precheck /\ kind # "absent"
                                              THEN "rejected" ELSE "write"]
            /\ UNCHANGED <<platform, originalKind, kind, winners, external>>
Write(w) == /\ phases[w] = "write"
            /\ IF kind = "directory" \/
                   (Exclusive /\ kind # "absent" /\
                    ~(platform = "windows" /\ kind = "dangling"))
                THEN /\ phases' = [phases EXCEPT ![w] = "rejected"]
                     /\ UNCHANGED <<kind, winners, external>>
                ELSE /\ phases' = [phases EXCEPT ![w] = "done"]
                     /\ winners' = winners \cup {w}
                     /\ kind' = "file"
                     /\ external' = IF kind = "dangling" THEN "new" ELSE external
            /\ UNCHANGED <<platform, originalKind>>
Next == \E w \in Actors : Check(w) \/ Write(w)
ExistingEntriesUnchanged == originalKind # "absent" => winners = {}
ExternalUnchanged == external = "old"
OneCreator == Cardinality(winners) <= 1
====
