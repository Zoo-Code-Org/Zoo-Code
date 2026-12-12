---- MODULE CheckpointNestedGit ----
\* Models getNestedGitRepository and initShadowGit in src/services/checkpoints/ShadowCheckpointService.ts.
\* Source: the .git/HEAD paths under the workspace directory, plus a root .git check.
\* Sink: initShadowGit. A nested result stops the shadow git start. The exclude file is a second sink.
\* Failure 1 (issue 1422): a sibling repository under a non-git parent folder disables checkpoints.
\* Failure 2: a sibling repository stays in the shadow git set. A restore can then touch files in it.
\* Failure 3: a true nested repository passes the guard. The shadow git set then holds a gitlink.
\* Invariant NoFalseDisable: with no nested repository, checkpoints start.
\* Invariant NestedDisables: with a nested repository, checkpoints do not start.
\* Invariant SiblingsExcluded: a started shadow set excludes each sibling repository directory.
\* Kinds: root is a repository at the workspace root. Nested is a repository under a repository.
\* Sibling is a repository with no repository ancestor inside the workspace.
\* Modes: Fixed is the fix. Unfixed is the pre-fix rule: any non-root repository disables.
\* NoExclude removes the exclude step. NoGuard removes the nested guard.
\* Expected before the run: Fixed holds all invariants. Each other mode fails its named invariant.
\* Not modeled: path text, ripgrep, gitlink contents, and the shadow git file writes.
\* The model uses one token per kind. SiblingDirs in the code are real directory paths.
\* Cost: each run has under 20 states. Agent time is not measured.
\* Result: CheckpointNestedGit.cfg holds with 12 distinct states. .Unfixed fails
\* NoFalseDisable with 10 states. .NoGuard fails NestedDisables with 9 states.
\* .NoExclude fails SiblingsExcluded with 10 states.
\* Replay: Unfixed gives repos = {sibling}, settled, ready = FALSE. The unit tests replay the same layout on the real code.
\* Findings: covered 0, added 2, gap 0. The pre-ship review (zai54 cr-review)
\* predicted tests plus a name fix. Added: a root nested guard test and a Windows
\* backslash path test. The parameter name change is in the code only.

CONSTANT Mode

VARIABLES repos, ready, excluded, settled
vars == <<repos, ready, excluded, settled>>

Kinds == {"root", "nested", "sibling"}

HasNested == "nested" \in repos
HasSibling == "sibling" \in repos

\* The start decision per mode. Fixed and NoExclude start only without a nested repository.
\* NoGuard always starts. Unfixed starts only for the root kind alone or no repository.
IsReady ==
    CASE Mode = "Fixed"     -> ~HasNested
      [] Mode = "NoExclude" -> ~HasNested
      [] Mode = "NoGuard"   -> TRUE
      [] OTHER              -> repos \subseteq {"root"}

\* Sibling directories in the shadow exclude set. Modes Fixed and NoGuard write the pattern.
ExcludedDirs ==
    IF Mode \in {"Fixed", "NoGuard"}
    THEN IF HasSibling THEN {"sibling"} ELSE {}
    ELSE {}

\* A root repository and a sibling repository cannot exist in one layout.
\* With a root repository, each other repository has a repository ancestor.
Init ==
    /\ repos \in SUBSET Kinds
    /\ ~("root" \in repos /\ "sibling" \in repos)
    /\ ready = FALSE
    /\ excluded = {}
    /\ settled = FALSE

Classify ==
    /\ ready' = IsReady
    /\ excluded' = ExcludedDirs
    /\ settled' = TRUE
    /\ UNCHANGED repos

Next == Classify

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ repos \subseteq Kinds
    /\ ready \in BOOLEAN
    /\ excluded \subseteq Kinds
    /\ settled \in BOOLEAN

NoFalseDisable == settled => (~HasNested => ready)

NestedDisables == settled => (HasNested => ~ready)

SiblingsExcluded == settled => ((ready /\ HasSibling) => "sibling" \in excluded)

====
