---- MODULE ImageMentionRead ----
\* PR #3029. Source: resolveImageMentions; sink: outgoing image data URL.
\* Expected failures: ignored alias or target, swapped path, and growth past budget.
\* Cost: five configs, 64 safe states, 45-63 fault states. Four faults fail.
\* Finding: the handle guard selects the checked read identity after replacement.
\* Review ratchet: PR #3029, covered 0, added 1 read identity, gap 0.
\* Model gaps: file metadata, Windows dev values, and handle closure use code tests.
EXTENDS TLC

CONSTANTS CheckAlias, CheckCanonical, BindHandle, BoundBytes
VARIABLES phase, aliasAllowed, canonicalAllowed, canonicalInside, pathReplaced, fileGrows, attached, readFromChecked

vars == <<phase, aliasAllowed, canonicalAllowed, canonicalInside, pathReplaced, fileGrows, attached, readFromChecked>>

Init ==
    /\ phase = "select"
    /\ aliasAllowed \in BOOLEAN
    /\ canonicalAllowed \in BOOLEAN
    /\ canonicalInside \in BOOLEAN
    /\ pathReplaced \in BOOLEAN
    /\ fileGrows \in BOOLEAN
    /\ attached = FALSE
    /\ readFromChecked = FALSE

MayRead == ~((CheckAlias /\ ~aliasAllowed) \/ (CheckCanonical /\ ~canonicalAllowed) \/ ~canonicalInside)
ShouldAttach == MayRead /\ (~fileGrows \/ ~BoundBytes)

Publish ==
    /\ phase = "select"
    /\ phase' = "done"
    /\ attached' = ShouldAttach
    /\ readFromChecked' = (BindHandle \/ ~pathReplaced)
    /\ UNCHANGED <<aliasAllowed, canonicalAllowed, canonicalInside, pathReplaced, fileGrows>>

Next == Publish
Spec == Init /\ [][Next]_vars

NoIgnoredImage == ~(phase = "done" /\ attached /\ (~aliasAllowed \/ ~canonicalAllowed))
NoOutsideImage == ~(phase = "done" /\ attached /\ ~canonicalInside)
NoWrongBytes == ~(phase = "done" /\ attached /\ ~readFromChecked)
NoOversizedImage == ~(phase = "done" /\ attached /\ fileGrows /\ ~BoundBytes)
====
