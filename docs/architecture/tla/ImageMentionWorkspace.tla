--------------------------- MODULE ImageMentionWorkspace ---------------------------
\* Source: resolveImageMentions receives a workspace path and an image mention.
\* Sink: image validation and read can attach file bytes to an outgoing message.
\* Failure: an empty workspace path permits a read from the process folder.
\* Invariant: an empty workspace path never causes a file read.
\* Expected: the guard passes; removing it yields a counterexample.
\* Cost: 8 safe states; the missing-guard fault fails after 6 states.
\* Review ratchet: covered 1, added 0, gap 2. Linked-root policy needs
\* filesystem resolution (#2996); image-link identity belongs to #3029.

EXTENDS Naturals

CONSTANT SkipCwdGuard
VARIABLES cwdPresent, mentionAccepted, phase, readCalled

vars == <<cwdPresent, mentionAccepted, phase, readCalled>>

Init ==
    /\ cwdPresent \in BOOLEAN
    /\ mentionAccepted \in BOOLEAN
    /\ phase = "start"
    /\ readCalled = FALSE

Resolve ==
    /\ phase = "start"
    /\ readCalled' = (mentionAccepted /\ (cwdPresent \/ SkipCwdGuard))
    /\ phase' = "done"
    /\ UNCHANGED <<cwdPresent, mentionAccepted>>

Next == Resolve
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ cwdPresent \in BOOLEAN
    /\ mentionAccepted \in BOOLEAN
    /\ phase \in {"start", "done"}
    /\ readCalled \in BOOLEAN

NoReadWithoutWorkspace == ~cwdPresent => ~readCalled
AcceptedRead == (phase = "done" /\ cwdPresent /\ mentionAccepted) => readCalled
=====================================================================================
