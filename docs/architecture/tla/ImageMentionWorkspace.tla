--------------------------- MODULE ImageMentionWorkspace ---------------------------
\* Source: resolveImageMentions receives a workspace path and an image mention.
\* Sink: image validation and read can attach file bytes to an outgoing message.
\* Failure: an empty workspace path permits a read from the process folder.
\* Invariant: an empty workspace path never causes a file read.
\* Expected: the guard passes; removing it yields a counterexample.
\* Cost: 16 safe states; the missing-guard fault fails after 12 states.
\* Finding: Claude #2999 empty-cwd test gap is covered. Path links are a gap.

EXTENDS Naturals

CONSTANT GuardMissingCwd
VARIABLES cwdPresent, supportsImage, acceptedImage, phase, readCalled

vars == <<cwdPresent, supportsImage, acceptedImage, phase, readCalled>>

Init ==
    /\ cwdPresent \in BOOLEAN
    /\ supportsImage \in BOOLEAN
    /\ acceptedImage \in BOOLEAN
    /\ phase = "start"
    /\ readCalled = FALSE

Resolve ==
    /\ phase = "start"
    /\ readCalled' = (supportsImage /\ acceptedImage /\ (cwdPresent \/ GuardMissingCwd))
    /\ phase' = "done"
    /\ UNCHANGED <<cwdPresent, supportsImage, acceptedImage>>

Next == Resolve
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ cwdPresent \in BOOLEAN
    /\ supportsImage \in BOOLEAN
    /\ acceptedImage \in BOOLEAN
    /\ phase \in {"start", "done"}
    /\ readCalled \in BOOLEAN

NoReadWithoutWorkspace == ~cwdPresent => ~readCalled
NoReadWithoutSupport == ~supportsImage => ~readCalled
NoReadWithoutAcceptance == ~acceptedImage => ~readCalled
AcceptedRead == (phase = "done" /\ cwdPresent /\ supportsImage /\ acceptedImage) => readCalled
=====================================================================================
