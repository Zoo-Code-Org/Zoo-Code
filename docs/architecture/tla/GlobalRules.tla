---- MODULE GlobalRules ----
\* Models loadAllAgentRulesFiles in src/core/prompts/sections/custom-instructions.ts.
\* Source: the AGENTS.md files in the home directory, in cwd, and in subfolder directories.
\* Sink: the Rules section of the system prompt.
\* Failure: a global AGENTS.md in the home directory does not reach the prompt.
\* Invariants: NoAgentWhenDisabled, GlobalLoaded, ProjectLoaded, NoDuplicateLoad.
\* Expected before the run: the model holds each invariant.
\* Each sabotage config fails its named invariant.
\* Result: GlobalRules.cfg passes in 24 states. NoHome fails GlobalLoaded in 22 states. Duplicate fails NoDuplicateLoad in 24 states.
\* A gate or presence change clears the last build. The next Load action builds again.
\* Cost: TLC runs in under 1 second for each config. Agent time is not measured.
\* Review: 0 covered, 0 added, 0 gap. The dry run predicted the dedupe compare, the win32 test paths, the closing keyword and the terminator. The first three were fixed before push. The terminator is present.

EXTENDS Naturals, Sequences

VARIABLES gateOn, homePresent, projectPresent, isHomeProject, built, loaded

TypeOK ==
    /\ gateOn \in BOOLEAN
    /\ homePresent \in BOOLEAN
    /\ projectPresent \in BOOLEAN
    /\ isHomeProject \in BOOLEAN
    /\ built \in BOOLEAN
    /\ loaded \in Seq({"home", "project"})
    /\ (isHomeProject => homePresent = projectPresent)

Init ==
    /\ gateOn \in BOOLEAN
    /\ homePresent \in BOOLEAN
    /\ projectPresent \in BOOLEAN
    /\ isHomeProject \in BOOLEAN
    /\ (isHomeProject => homePresent = projectPresent)
    /\ built = FALSE
    /\ loaded = <<>>

\* The directories in load order. The home directory is first.
\* One entry only when cwd is the home directory.
SourceSeq == IF isHomeProject THEN <<"home">> ELSE <<"home", "project">>

\* The project label is the home directory when cwd is the home directory.
Label(d) == IF isHomeProject /\ d = "project" THEN "home" ELSE d

Present(d) == (d = "home" /\ homePresent) \/ (d = "project" /\ projectPresent)

RECURSIVE FilterSeq(_, _)
FilterSeq(seq, i) ==
    IF i > Len(seq) THEN <<>>
    ELSE IF Present(seq[i]) THEN <<Label(seq[i])>> \o FilterSeq(seq, i + 1)
    ELSE FilterSeq(seq, i + 1)

\* The loaded sequence for the current gate and presence values.
LoadSeq == IF ~gateOn THEN <<>> ELSE FilterSeq(SourceSeq, 1)

FlipGate ==
    \E b \in BOOLEAN :
        /\ gateOn' = b
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<homePresent, projectPresent, isHomeProject>>

FlipHome ==
    \E b \in BOOLEAN :
        /\ homePresent' = b
        /\ projectPresent' = IF isHomeProject THEN b ELSE projectPresent
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<gateOn, isHomeProject>>

FlipProject ==
    \E b \in BOOLEAN :
        /\ projectPresent' = b
        /\ homePresent' = IF isHomeProject THEN b ELSE homePresent
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<gateOn, isHomeProject>>

Load ==
    /\ loaded' = LoadSeq
    /\ built' = TRUE
    /\ UNCHANGED <<gateOn, homePresent, projectPresent, isHomeProject>>

Next == FlipGate \/ FlipHome \/ FlipProject \/ Load

Spec == Init /\ [][Next]_<<gateOn, homePresent, projectPresent, isHomeProject, built, loaded>>

Has(d) == \E i \in 1..Len(loaded) : loaded[i] = d

\* No agent rules reach the prompt when the setting is off.
NoAgentWhenDisabled == (built /\ ~gateOn) => loaded = <<>>

\* A present global file reaches the prompt when the setting is on.
GlobalLoaded == (built /\ gateOn /\ homePresent) => Has(Label("home"))

\* A present project file reaches the prompt when the setting is on.
ProjectLoaded == (built /\ gateOn /\ projectPresent) => Has(Label("project"))

\* No directory loads twice in one build.
NoDuplicateLoad ==
    \A i, j \in 1..Len(loaded) : i < j => loaded[i] # loaded[j]
====
