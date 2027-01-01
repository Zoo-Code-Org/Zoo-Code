---- MODULE GlobalRulesMC ----
\* Model-checking settings for GlobalRules.
EXTENDS GlobalRules

\* Sabotage: the home directory does not load.
SourceSeqNoHome == <<"project">>

\* Sabotage: the home directory loads even when cwd is the home directory.
LoadSeqNoDedupe == IF ~gateOn THEN <<>> ELSE FilterSeq(<<"home", "project">>, 1)

\* Sabotage: the skip decision is off. The enumerated home entry loads again.
\* SourceSeq still carries the enumerated entry. KeptSeq keeps every entry.
KeepAtNoSkip(seq, i) == TRUE
====
