------------------------------- MODULE ContentSearchExclusion -------------------------------
(***************************************************************************)
(* Content search default exclusion (`search_files` -> `regexSearchFiles`). *)
(*                                                                          *)
(* Source: `SearchFilesTool.execute` sends `file_pattern` (set or unset).   *)
(* Sink: `regexSearchFiles` builds the ripgrep argv. The glob list decides  *)
(* which files rg can search.                                              *)
(*                                                                          *)
(* Failure F1: a default search (no file_pattern) searched .jsonl dataset  *)
(* files and flooded the model context.                                    *)
(* Failure F2: the exclusion also applied to an explicit '*.jsonl' pattern *)
(* and killed the opt-in.                                                  *)
(* Failure F3: the default search carried an include glob, which switches  *)
(* off ignore rules, or carried extra filters that drop non-jsonl hits.    *)
(*                                                                          *)
(* Invariants (each is the opposite of one failure):                       *)
(*   DefaultExcludesJsonl - the default search carries '!*.jsonl'.         *)
(*   OptInSearchesJsonl   - an explicit '*.jsonl' pattern carries '*.jsonl'*)
(*                          and never the exclusion.                       *)
(*   OtherPatternExplicit - an explicit other pattern carries only its own *)
(*                          include glob, never the exclusion (its negative*)
(*                          control is OtherPatternKilled.cfg).            *)
(*   DefaultKeepsIgnore   - the default search carries exactly the one     *)
(*                          exclusion glob and no include glob.            *)
(*                                                                          *)
(* Oracle: ripgrep semantics stay outside this model. Probe with rg 15.1.0 *)
(* in a git repo: '-g "!*.jsonl"' excludes jsonl and keeps .gitignore      *)
(* rules (a path that misses the glob falls through to ignore rules);      *)
(* '-g "*"' un-ignores every path. A post-result filter cannot stop the    *)
(* flood: the rg output cap fills before the filter runs.                  *)
(*                                                                          *)
(* Cost: base cfg pass with 4 distinct states, under 1 s (TLC 1.7.4,       *)
(* 2026-12-18). Run record: NoDefaultExclusion fails with 'Invariant       *)
(* DefaultExcludesJsonl is violated'; OptInIgnored fails with 'Invariant   *)
(* OptInSearchesJsonl is violated'; StarGlob fails with 'Invariant         *)
(* DefaultKeepsIgnore is violated'; OtherPatternKilled fails with          *)
(* 'Invariant OtherPatternExplicit is violated'. Each run reports the      *)
(* first violated invariant in the cfg list order: DefaultKeepsIgnore      *)
(* implies DefaultExcludesJsonl on the default branch, so NoDefaultExclu-  *)
(* sion violates both and TLC reports the one listed first.                *)
(* Findings: no new code defect beyond the reported one; the three sabotage*)
(* runs reproduce the three failure sentences. Replay on real code: the    *)
(* tests in src/services/ripgrep/__tests__/index.spec.ts drive             *)
(* regexSearchFiles and check the spawn argv.                              *)
(* Ratchet: covered 0, added 0, gap 0 (first version).                     *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANT DefaultExclusionFixed, OptInFixed, IgnorePreserved, OtherExplicitFixed

\* The file_pattern a search can send. "none" is the state before a search.
\* An empty-string pattern behaves as "default": the caller sent no real
\* choice, so the default exclusion applies (pinned by an it.each case).
Patterns == {"none", "default", "jsonl", "other"}

\* Glob values the argv can carry. Two include values cover the opt-in path
\* and the ordinary include path. The argv can hold one glob or a small set;
\* order never decides these invariants, so the model stores a set.
JsonlExclusion == "!*.jsonl"
JsonlInclude == "*.jsonl"
OtherInclude == "*.ts"
AnyGlob == "*"

GlobValues == {JsonlExclusion, JsonlInclude, OtherInclude, AnyGlob}

VARIABLES pattern, globs

vars == <<pattern, globs>>

TypeOK ==
    /\ pattern \in Patterns
    /\ globs \subseteq GlobValues

Init ==
    /\ pattern = "none"
    /\ globs = {}

\* A default search. The fix carries the one exclusion glob and nothing
\* else: an include glob in this argv would switch off ignore rules.
DefaultSearch ==
    /\ pattern' = "default"
    /\ globs' = (CASE (/\ DefaultExclusionFixed
                       /\ IgnorePreserved) -> {JsonlExclusion}
                 [] (/\ DefaultExclusionFixed
                     /\ ~IgnorePreserved) -> {JsonlExclusion, AnyGlob}
                 [] OTHER -> {})

\* The opt-in: an explicit '*.jsonl' pattern passes the pattern itself and
\* never the default exclusion.
JsonlSearch ==
    /\ pattern' = "jsonl"
    /\ globs' = (IF OptInFixed THEN {JsonlInclude} ELSE {JsonlExclusion})

\* An explicit pattern that does not name jsonl. Its argv is unchanged by
\* the fix: the pattern is the only glob.
OtherSearch ==
    /\ pattern' = "other"
    /\ globs' = (IF OtherExplicitFixed THEN {OtherInclude}
                 ELSE {OtherInclude, JsonlExclusion})

Next ==
    \/ DefaultSearch
    \/ JsonlSearch
    \/ OtherSearch

Spec == Init /\ [][Next]_vars

DefaultExcludesJsonl ==
    (pattern = "default") => (/\ JsonlExclusion \in globs
                              /\ ~JsonlInclude \in globs)

OptInSearchesJsonl ==
    (pattern = "jsonl") => (/\ JsonlInclude \in globs
                            /\ ~JsonlExclusion \in globs)

OtherPatternExplicit ==
    (pattern = "other") => (/\ OtherInclude \in globs
                            /\ ~JsonlExclusion \in globs)

DefaultKeepsIgnore ==
    (pattern = "default") => (globs = {JsonlExclusion})

=============================================================================
