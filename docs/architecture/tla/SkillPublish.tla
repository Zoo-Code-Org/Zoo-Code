---- MODULE SkillPublish ----
\* Source: SkillsManager.createSkill and updateSkillModes resolve a SKILL.md path.
\* Sink: publication of the staged file. Descriptor route: /proc/self/fd publish.
\* Failure 1: a symlink swap between validation and publication sends the
\*   write outside the selected skills root.
\* Failure 2: a refusal leaves a staged sidecar file behind.
\* Invariant: PublishedInsideOnly and NoStagedLeftOnRefuse. See the .cfg files.
\* Expect: path publication fails after a late swap; descriptor holds. A broken
\*   cleanup fails NoStagedLeftOnRefuse. The refuse path runs in every config.
\* Result: gate green. Base passes in 11 states. Path fails in 8. NoCleanup
\*   fails in 10. Cost: one variable tuple, six booleans and phases. This
\*   model does not prove the code. The unit oracle decides code behavior.
\* Unit oracle: SkillsManager.publishSwap.spec.ts (real filesystem race).
\* Abstraction: the descriptor route never resolves outside the pinned parent.
\*   The code also refuses when the path identity changed. Both keep containment.

EXTENDS Naturals

CONSTANTS PublishMode, Fault

VARIABLES phase, swapped, inside, outside, refused, stage

TypeOK ==
    /\ phase \in {"init", "validated", "published", "cleaned", "done"}
    /\ swapped \in BOOLEAN
    /\ inside \in BOOLEAN
    /\ outside \in BOOLEAN
    /\ refused \in BOOLEAN
    /\ stage \in {"none", "staged", "cleaned"}

PublishedInsideOnly == ~outside

NoStagedLeftOnRefuse == (phase = "done" /\ refused) => stage = "cleaned"

Init ==
    /\ phase = "init"
    /\ swapped = FALSE
    /\ inside = FALSE
    /\ outside = FALSE
    /\ refused = FALSE
    /\ stage = "none"

PinnedPublish == PublishMode = "descriptor" /\ Fault /= "path"

\* Early swap: the attacker swaps the parent before validation pins it.
SwapEarly ==
    /\ phase = "init"
    /\ ~swapped
    /\ swapped' = TRUE
    /\ UNCHANGED <<phase, inside, outside, refused, stage>>

\* Validation pins the parent and stages the file. An early swap refuses.
Validate ==
    /\ phase = "init"
    /\ IF swapped
        THEN refused' = TRUE
        ELSE refused' = FALSE
    /\ stage' = "staged"
    /\ phase' = "validated"
    /\ UNCHANGED <<swapped, inside, outside>>

\* Late swap: the attacker swaps the parent after validation.
SwapLate ==
    /\ phase = "validated"
    /\ ~refused
    /\ ~swapped
    /\ swapped' = TRUE
    /\ UNCHANGED <<phase, inside, outside, refused, stage>>

\* Publication goes outside only on the path route after a swap.
Publish ==
    /\ phase = "validated"
    /\ ~refused
    /\ IF PinnedPublish \/ ~swapped
        THEN /\ inside' = TRUE
             /\ outside' = FALSE
        ELSE /\ outside' = TRUE
             /\ inside' = FALSE
    /\ phase' = "published"
    /\ UNCHANGED <<swapped, refused, stage>>

\* Cleanup removes the staged file. The sabotage fault breaks the removal.
Cleanup ==
    /\ phase = "validated"
    /\ refused
    /\ IF Fault = "noCleanup"
        THEN stage' = "staged"
        ELSE stage' = "cleaned"
    /\ phase' = "cleaned"
    /\ UNCHANGED <<swapped, inside, outside, refused>>

Finish ==
    /\ phase \in {"published", "cleaned"}
    /\ phase' = "done"
    /\ UNCHANGED <<swapped, inside, outside, refused, stage>>

Next ==
    \/ SwapEarly
    \/ Validate
    \/ SwapLate
    \/ Publish
    \/ Cleanup
    \/ Finish

Spec == Init /\ [][Next]_<<phase, swapped, inside, outside, refused, stage>>

====
