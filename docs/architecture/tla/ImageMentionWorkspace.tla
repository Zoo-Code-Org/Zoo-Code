--------------------------- MODULE ImageMentionWorkspace ---------------------------
\* Source: resolveImageMentions receives a workspace path and an image mention.
\* Sink: image validation and read can attach file bytes to an outgoing message.
\* Failure: an empty workspace, denied image, or failed policy load permits a read.
\* Invariants: each of these decisions prevents an image read.
\* Expected: all guards pass; removing each guard yields a counterexample.
\* Cost: 32 safe states; faults fail after 24, 31, and 30 states.
\* Review ratchet: covered 1, added 2, gap 2. Linked-root policy needs
\* filesystem resolution; image-link identity belongs to #3029.
\* #2999 Claude review added policy decisions. No new runtime bug found.

EXTENDS Naturals

CONSTANTS SkipCwdGuard, SkipPolicyLoadGuard, SkipIgnoreGuard
VARIABLES cwdPresent, mentionAccepted, policyLoaded, imageAllowed, phase, readCalled

vars == <<cwdPresent, mentionAccepted, policyLoaded, imageAllowed, phase, readCalled>>

Init ==
    /\ cwdPresent \in BOOLEAN
    /\ mentionAccepted \in BOOLEAN
    /\ policyLoaded \in BOOLEAN
    /\ imageAllowed \in BOOLEAN
    /\ phase = "start"
    /\ readCalled = FALSE

Resolve ==
    /\ phase = "start"
    /\ readCalled' = (mentionAccepted /\ (cwdPresent \/ SkipCwdGuard)
                     /\ (policyLoaded \/ SkipPolicyLoadGuard)
                     /\ (imageAllowed \/ SkipIgnoreGuard))
    /\ phase' = "done"
    /\ UNCHANGED <<cwdPresent, mentionAccepted, policyLoaded, imageAllowed>>

Next == Resolve
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ cwdPresent \in BOOLEAN
    /\ mentionAccepted \in BOOLEAN
    /\ policyLoaded \in BOOLEAN
    /\ imageAllowed \in BOOLEAN
    /\ phase \in {"start", "done"}
    /\ readCalled \in BOOLEAN

NoReadWithoutWorkspace == ~cwdPresent => ~readCalled
NoReadAfterPolicyFailure == ~policyLoaded => ~readCalled
NoIgnoredImageRead == ~imageAllowed => ~readCalled
AcceptedRead == (phase = "done" /\ cwdPresent /\ mentionAccepted
                 /\ policyLoaded /\ imageAllowed) => readCalled
=====================================================================================
