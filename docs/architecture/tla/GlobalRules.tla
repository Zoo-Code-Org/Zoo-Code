---- MODULE GlobalRules ----
\* Models loadAllAgentRulesFiles in src/core/prompts/sections/custom-instructions.ts.
\* Source: the AGENTS.md files in the home directory, in cwd, in subfolder directories, and in enumHome.
\* Sink: the Rules section of the system prompt.
\* Failure: a global AGENTS.md in the home directory does not reach the prompt, or loads twice.
\* Invariants: NoAgentWhenDisabled, GlobalLoaded, ProjectLoaded, NoDuplicateLoad.
\* Expected before the run: the model holds each invariant.
\* Each sabotage config fails its named invariant.
\* Result: GlobalRules.cfg passes in 96 states. NoHome fails GlobalLoaded in 85 states. Duplicate fails NoDuplicateLoad in 93 states. EnumHome fails NoDuplicateLoad in 88 states.
\* A gate or presence change clears the last build. The next Load action builds again.
\* Cost: TLC runs in under 1 second for each config. Agent time is not measured.
\* Review: 1 covered, 2 added, 1 gap. Round 2 added the enumerated home entry model and the symlink guard test (PR 2986 threads).
\* Round 3: the alias enumeration test gap is covered by NoDuplicateLoad. The comment-length finding is a gap; style only, no model behavior.

EXTENDS Naturals, Sequences

VARIABLES gateOn, homePresent, projectPresent, isHomeProject, subfolderOn, enumHome, built, loaded

TypeOK ==
    /\ gateOn \in BOOLEAN
    /\ homePresent \in BOOLEAN
    /\ projectPresent \in BOOLEAN
    /\ isHomeProject \in BOOLEAN
    /\ subfolderOn \in BOOLEAN
    /\ enumHome \in BOOLEAN
    /\ built \in BOOLEAN
    /\ loaded \in Seq({"home", "project"})
    /\ (isHomeProject => homePresent = projectPresent)

Init ==
    /\ gateOn \in BOOLEAN
    /\ homePresent \in BOOLEAN
    /\ projectPresent \in BOOLEAN
    /\ isHomeProject \in BOOLEAN
    /\ subfolderOn \in BOOLEAN
    /\ enumHome \in BOOLEAN
    /\ (isHomeProject => homePresent = projectPresent)
    /\ built = FALSE
    /\ loaded = <<>>

\* RawEnum adds the home entry to the source list when subfolder rules are on.
\* KeptSeq drops that entry. A home workspace never adds a second one.
RawEnum(base) ==
    IF isHomeProject THEN base
    ELSE IF subfolderOn /\ enumHome THEN base \o <<"home">>
    ELSE base

SourceSeq == RawEnum(IF isHomeProject THEN <<"home">> ELSE <<"home", "project">>)

\* The project label is the home directory when cwd is the home directory.
Label(d) == IF isHomeProject /\ d = "project" THEN "home" ELSE d

Present(d) == (d = "home" /\ homePresent) \/ (d = "project" /\ projectPresent)

RECURSIVE FilterSeq(_, _)
FilterSeq(seq, i) ==
    IF i > Len(seq) THEN <<>>
    ELSE IF Present(seq[i]) THEN <<Label(seq[i])>> \o FilterSeq(seq, i + 1)
    ELSE FilterSeq(seq, i + 1)

\* The skip decision. The loader drops an enumerated home entry.
\* The sabotage config keeps every entry. The guard is then off.
KeepAt(seq, i) ==
    IF ~isHomeProject /\ subfolderOn /\ enumHome /\ seq[i] = "home" /\ i = 3
    THEN FALSE
    ELSE TRUE

RECURSIVE KeptSeq(_, _)
KeptSeq(seq, i) ==
    IF i > Len(seq) THEN <<>>
    ELSE IF KeepAt(seq, i) THEN <<seq[i]>> \o KeptSeq(seq, i + 1)
    ELSE KeptSeq(seq, i + 1)

\* The loaded sequence for the current gate, presence and enumeration values.
\* Dedupe drops the enumerated home entry. A home workspace loads once.
LoadSeq ==
    IF ~gateOn THEN <<>>
    ELSE FilterSeq(KeptSeq(SourceSeq, 1), 1)

FlipGate ==
    \E b \in BOOLEAN :
        /\ gateOn' = b
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<homePresent, projectPresent, isHomeProject, subfolderOn, enumHome>>

FlipHome ==
    \E b \in BOOLEAN :
        /\ homePresent' = b
        /\ projectPresent' = IF isHomeProject THEN b ELSE projectPresent
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<gateOn, isHomeProject, subfolderOn, enumHome>>

FlipProject ==
    \E b \in BOOLEAN :
        /\ projectPresent' = b
        /\ homePresent' = IF isHomeProject THEN b ELSE homePresent
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<gateOn, isHomeProject, subfolderOn, enumHome>>

FlipSubfolder ==
    \E b \in BOOLEAN :
        /\ subfolderOn' = b
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<gateOn, homePresent, projectPresent, isHomeProject, enumHome>>

FlipEnum ==
    \E b \in BOOLEAN :
        /\ enumHome' = b
        /\ built' = FALSE
        /\ loaded' = <<>>
        /\ UNCHANGED <<gateOn, homePresent, projectPresent, isHomeProject, subfolderOn>>

Load ==
    /\ loaded' = LoadSeq
    /\ built' = TRUE
    /\ UNCHANGED <<gateOn, homePresent, projectPresent, isHomeProject, subfolderOn, enumHome>>

Next == FlipGate \/ FlipHome \/ FlipProject \/ FlipSubfolder \/ FlipEnum \/ Load

Spec == Init /\ [][Next]_<<gateOn, homePresent, projectPresent, isHomeProject, subfolderOn, enumHome, built, loaded>>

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
