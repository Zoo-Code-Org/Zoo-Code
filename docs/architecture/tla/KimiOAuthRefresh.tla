---- MODULE KimiOAuthRefresh ----
EXTENDS Naturals
\* Models the shared refresh state in src/integrations/kimi-code/oauth.ts.
\* Source: the caller detach in awaitRefresh. Sink: the credential write in writeCredentials.
\* Failure 1: a waiter that detaches while the server is answering drops the pair the server issued.
\*   The provider rotated the refresh token, so that pair is the only copy of it.
\* Failure 2: a sign-out that lands during a refresh still lets that refresh write its pair.
\* Invariants: IssuedPairKept (failure 1), SignOutWins (failure 2).
\* Expected before any run: both invariants hold in the model; the sabotage variant fails on the
\*   answered pair being dropped. Measured on the version before this ratchet: the plain config
\*   holds after 52 states generated, 29 distinct, depth 6; the sabotage variant reports the
\*   violation after 12 states generated and 11 distinct states. This header had claimed the
\*   variant fails in 2 states while TLC had never run. The correction is booked, not hidden.
\* Review ratchet, PR 1311 thread 4773885929 (this file, old line 80): the finding says only
\*   SignOut changes gen, so removing the ownership check captured = gen does not change the
\*   normal model. Measured rather than granted: with that line deleted the file is byte
\*   different - 110 lines, sha256 1202c700c91698c2..., against 111 lines, 58e5acf38339462a...
\*   - and TLC still generates 52 states, 29 distinct, depth 6, and the sabotage variant still
\*   fails after 12 generated and 11 distinct states on the same invariant. The check was inert.
\*   The finding is right about the implementation, which is what the model is for: writeCredentials
\*   advances credentialsGeneration right before it assigns this.credentials, so installing a pair
\*   is a generation change the model did not carry. InstallNewer adds it. StoreRefused models the
\*   older refresh settling without writing, which is what writeCredentials does once the captured
\*   generation is no longer current.
\* Expected before the run on the new shape: the plain config must hold, and the ownership check is
\*   now load bearing, so the sabotage config StaleWriteAllowed = TRUE must fail IssuedPairKept
\*   along Start, Answer, InstallNewer, Store. The newer branch of IssuedPairKept must be reachable
\*   rather than a free win, and the plain run must generate more states than the 29 the previous
\*   shape had, because a second install path now exists.
\* Actual findings after the run: the plain config holds after 134 states generated, 65 distinct,
\*   depth 8 - up from 52 generated and 29 distinct on the previous shape, because a second install
\*   path now exists, which is what the expectation above predicted. StaleWrite.cfg fails
\*   IssuedPairKept after 50 states generated, 33 distinct, along Start, Answer, InstallNewer, Store:
\*   the install leaves gen = 1 and the newer pair in storage, and the old refresh writes "new" over
\*   it anyway, so the ownership check is what the invariant depends on. Sabotage = TRUE still fails
\*   the same invariant, after 14 generated and 13 distinct. A scratch probe module -
\*   KimiOAuthRefreshProbe.tla, kept outside the repo - reports the newer branch of IssuedPairKept
\*   reachable (done, not signed out, newerInstalled = TRUE) after 50 generated and 33 distinct, so
\*   the newer half of the invariant is a check and not a free win. Beyond the two failures the
\*   invariants were written for, the plain run found nothing new: a null result, and a null result
\*   is data.
\* Checker status: TLA_JAR=<jar> ./check.sh KimiOAuthRefresh, run from this folder through WSL bash,
\*   exits 0: ok KimiOAuthRefresh.cfg (pass, 65 distinct states found), ok
\*   KimiOAuthRefresh.Variant.cfg (fail, 13 distinct), ok KimiOAuthRefresh.StaleWrite.cfg (fail, 33
\*   distinct). Each config matched its expectation, so no WRONG line was printed. ./check.sh all was
\*   not run: this commit changes one spec and not the gate script.
\* Toolchain: this Windows install has no java; the runs went through WSL bash against tla2tools.jar
\*   2.19 of 08 August 2024, sha256 936a262061c914694dfd669a543be245..., kept outside the repo. Reproduce with
\*   TLA_JAR=<jar> ./check.sh KimiOAuthRefresh in any shell that has a JVM. No CI step runs it yet.
\* Cost: 9 actions, 2 constants, 7 variables. Each of the four runs above finished in well under two
\*   seconds, and java start-up is most of that wall clock; the model itself is a 65-state graph.
\*   Agent time for this ratchet, including measuring the inertness claim before touching the model:
\*   about fifteen agent minutes for this ratchet (wall-clock estimate: control run first, then the
\*   model change, then the four configs). The measurement came first; the model changed after it.
\* Review counts for this spec: 0 covered, 1 added, 0 gap. The added row is thread 4773885929:
\*   the first version had no second generation change, so it could not have expressed the failure.
\*   Stance caveat, stated plainly: this ratchet follows the review rather than preceding it, so it
\*   counts as added. The inertness measurement above does not depend on the fix - it ran against
\*   the previous file, before any new action existed.
\* Not modeled: the device-flow polling, the request deadline, the write chain ordering of two
\*   concurrent saves, the commit phase that keeps a refresh whose store is in flight owning its
\*   write through a cancellation, and a second refresh cycle after an install. The rows in
\*   __tests__/oauth.spec.ts cover those. InstallNewer is offered only inside the refresh window:
\*   an install that lands before the refresh captures its generation is the same world as Init.
\* Replay on the code: the sequence the sabotage config produces - an old refresh answers, a newer
\*   sign-in installs, the old refresh then writes anyway - is the sequence ownsThisRefresh exists
\*   to stop; its generation half is the captured = gen check modelled here, and the rows in
\*   __tests__/oauth.spec.ts that pin stale-save behaviour fail when it is removed.

CONSTANT Sabotage           \* TRUE: a detach during the answer drops the pair the server issued
CONSTANT StaleWriteAllowed  \* TRUE: the write ignores the generation it captured

VARIABLE phase        \* "idle", "posted", "answered", "done"
VARIABLE waiters      \* 0..2 callers enrolled in the one shared refresh
VARIABLE saved        \* "old", "new", "newer" or "absent": the persisted pair
VARIABLE signedOut    \* TRUE after a sign-out
VARIABLE gen          \* credentials generation, the token a write must still hold
VARIABLE captured     \* the generation the running refresh captured
VARIABLE newerInstalled \* TRUE once a newer sign-in installed its own pair mid-refresh

vars == <<phase, waiters, saved, signedOut, gen, captured, newerInstalled>>

TypeOK ==
    /\ phase \in {"idle", "posted", "answered", "done"}
    /\ waiters \in 0..2
    /\ saved \in {"old", "new", "newer", "absent"}
    /\ signedOut \in BOOLEAN
    /\ gen \in 0..3   \* two installs and a sign-out at most
    /\ captured \in 0..2
    /\ newerInstalled \in BOOLEAN

Init ==
    /\ phase = "idle"
    /\ waiters = 0
    /\ saved = "old"
    /\ signedOut = FALSE
    /\ gen = 0
    /\ captured = 0
    /\ newerInstalled = FALSE

\* A caller starts the shared refresh and captures the generation it will write under.
Start ==
    /\ phase = "idle"
    /\ phase' = "posted"
    /\ captured' = gen
    /\ waiters' = 1
    /\ UNCHANGED <<saved, signedOut, gen, newerInstalled>>

\* A second caller joins the same shared POST while another is still enrolled.
Join ==
    /\ phase = "posted"
    /\ waiters >= 1
    /\ waiters < 2
    /\ waiters' = waiters + 1
    /\ UNCHANGED <<phase, saved, signedOut, gen, captured, newerInstalled>>

\* The server answers. The rotated pair now exists in the response body.
Answer ==
    /\ phase = "posted"
    /\ phase' = "answered"
    /\ UNCHANGED <<waiters, saved, signedOut, gen, captured, newerInstalled>>

\* A caller detaches. Cancelling one wait is allowed, and so is cancelling the last one; dropping
\* the answered pair is not.
Detach ==
    /\ waiters > 0
    /\ waiters' = waiters - 1
    /\ IF Sabotage /\ waiters = 1 /\ phase = "answered"
       THEN /\ phase' = "done"
            /\ saved' = "old"
            /\ UNCHANGED <<signedOut, gen, captured, newerInstalled>>
       ELSE UNCHANGED <<phase, saved, signedOut, gen, captured, newerInstalled>>

\* The write runs under the ownership check: the captured generation must still be current. The
\* sabotage config drops that condition, which is the shape the review thread is about.
Store ==
    /\ phase = "answered"
    /\ IF StaleWriteAllowed THEN TRUE ELSE captured = gen
    /\ ~signedOut
    /\ phase' = "done"
    /\ saved' = "new"
    /\ UNCHANGED <<waiters, signedOut, gen, captured, newerInstalled>>

\* The older refresh settles without writing: writeCredentials looks at the captured generation
\* first and returns false, so the pair a newer sign-in installed stays put. Its rollback is the
\* read-compare-delete on the losing path (thread 4771823190), which removes only the value that
\* write put there, so it cannot take the newer pair with it.
StoreRefused ==
    /\ phase = "answered"
    /\ captured # gen
    /\ ~signedOut
    /\ phase' = "done"
    /\ UNCHANGED <<waiters, saved, signedOut, gen, captured, newerInstalled>>

\* A refresh can settle without a write only when a sign-out already took the credentials.
Settle ==
    /\ phase = "answered"
    /\ signedOut
    /\ phase' = "done"
    /\ UNCHANGED <<waiters, saved, signedOut, gen, captured, newerInstalled>>

\* Sign-out advances the generation and deletes the pair, during a refresh or after it. The
\* post-delete state is "absent": keeping the old pair is not a completed sign-out.
SignOut ==
    /\ ~signedOut
    /\ signedOut' = TRUE
    /\ gen' = gen + 1
    /\ saved' = "absent"
    /\ UNCHANGED <<phase, waiters, captured, newerInstalled>>

\* A newer sign-in installs its own pair: writeCredentials advances the generation and then
\* assigns the credentials, so from this point the running refresh no longer owns the write.
\* Offered only while the refresh is in flight: an install before the capture is the Init world.
InstallNewer ==
    /\ phase \in {"posted", "answered"}
    /\ ~signedOut
    /\ gen < 2
    /\ gen' = gen + 1
    /\ saved' = "newer"
    /\ newerInstalled' = TRUE
    /\ UNCHANGED <<phase, waiters, signedOut, captured>>

Next == Start \/ Join \/ Answer \/ Detach \/ Store \/ StoreRefused \/ Settle \/ SignOut \/ InstallNewer

Spec == Init /\ [][Next]_vars

\* Failure 1: the server answered and nobody signed out, so the store holds the pair this refresh
\* issued - or, when a newer sign-in installed one mid-refresh, the pair that install put there.
\* Either way the issued pair is not dropped and the newer pair is not overwritten.
IssuedPairKept == phase = "done" /\ ~signedOut => saved = IF newerInstalled THEN "newer" ELSE "new"

\* Failure 2: a sign-out during a refresh keeps the store from landing after it.
SignOutWins == signedOut => saved = "absent"
====
