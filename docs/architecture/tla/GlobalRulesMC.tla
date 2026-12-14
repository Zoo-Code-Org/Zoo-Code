---- MODULE GlobalRulesMC ----
\* Model-checking settings for GlobalRules.
EXTENDS GlobalRules

\* Sabotage: the home directory does not load.
SourceSeqNoHome == <<"project">>

\* Sabotage: the home directory loads even when cwd is the home directory.
LoadSeqNoDedupe == IF ~gateOn THEN <<>> ELSE FilterSeq(<<"home", "project">>, 1)

\* Sabotage: subfolder enumeration loads the home directory a second time.
\* The guard that skips the enumerated home entry is removed.
LoadSeqEnumDup ==
    IF ~gateOn THEN <<>>
    ELSE IF isHomeProject THEN FilterSeq(<<"home">>, 1)
    ELSE IF subfolderOn /\ enumHome
        THEN FilterSeq(<<"home", "project", "home">>, 1)
        ELSE FilterSeq(<<"home", "project">>, 1)
====
