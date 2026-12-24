---- MODULE KimiOAuthRefresh ----
EXTENDS Naturals
\* Models the shared refresh state in src/integrations/kimi-code/oauth.ts.
\* Source: the caller detach in awaitRefresh. Sink: the credential write in writeCredentials.
\* Failure 1: a waiter that detaches while the server is answering drops the pair the server issued.
\*   The provider rotated the refresh token, so that pair is the only copy of it.
\* Failure 2: a sign-out that lands during a refresh still lets that refresh write its pair.
\* Invariants: IssuedPairKept (failure 1), SignOutWins (failure 2).
\* Expected before any run: both invariants hold in the main model. The sabotage variant violates
\*   IssuedPairKept: a last-waiter detach during the answer ends the refresh with saved = "old".
\* Actual (TLC, on the tree that holds the ~signedOut guard in Join): the main config passes - 55
\*   states generated, 26 distinct states, search depth 6, exit 0. The sabotage variant still
\*   violates IssuedPairKept - 12 states generated, 10 distinct states, 4 left on the queue,
\*   counterexample depth 4, the trace ends at Detach with saved = "old", exit 12. SignOutWins holds
\*   in both runs. A variant that still fails is the proof the new guard did not empty the model.
\* Before the guard, the same command passed with 61 states generated and the same 26 distinct
\*   states. The guard removed repeated paths, not reachable states, which is what an over-permissive
\*   transition does.
\* Gate, run from this folder: TLA_JAR=<the jar below> ./check.sh KimiOAuthRefresh printed
\*   "ok KimiOAuthRefresh.cfg (pass, 26 distinct states found)" and "ok
\*   KimiOAuthRefresh.Variant.cfg (fail, 10 distinct states found)", exit 0.
\* Tools on this machine, both usable, so the old claim that this file cannot be checked here is
\*   withdrawn: the jar at C:/tools/tla2tools.jar with Windows java at
\*   C:/tools/jdk21/jdk-21.0.12.1+1/bin/java.exe (Temurin 21.0.12.1+1), which gave the two runs
\*   above; and bash with /usr/bin/java (openjdk 21.0.13.1) for ./check.sh, reading the same jar at
\*   /mnt/c/tools/tla2tools.jar. TLC reported "TLC2 Version 2.19 of 08 August 2024 (rev: 5a47802)".
\* One config, as ./check.sh runs it: java -XX:+UseParallelGC -cp <jar> tlc2.TLC -metadir <temp
\*   folder> -config <cfg> KimiOAuthRefresh.tla
\* The manual reading this file used to record (26 states, one violating state) is replaced, not
\*   kept. It described the machine that wrote the model, not this one.
\* Cost: 8 actions, 1 constant, 6 variables. The state space is small; expect under a second.
\* Not modeled: the device-flow polling, the request deadline, and the write chain ordering of two
\*   concurrent saves. Those are covered by the unit rows in __tests__/oauth.spec.ts.
\* Review: written after the change. It is not an independent first pass.
\* Review ratchet (PR #2803): 5 findings; 5 added, 0 covered, 0 gap. Invariants unchanged (2). The
\*   fifth finding is about this file, not about the code.
\*   4quv: the model let a caller join once a sign-out had started. Join gained ~signedOut, and the
\*   three active phases stay eligible before sign-out. Raised on this file in PR #2803.
\*   Qvbt: Start requires saved /= "absent" - no refresh starts after a sign-out removed the pair.
\*   Qxqg: Join fires in posted, answered and storing while waiters < 2 and before a sign-out - a
\*   caller joins after the last waiter left and while the body or the store is pending.
\*   Qvb3: Store split into StoreStart and StoreComplete; a sign-out can land between them and the
\*   post-store ownership check rolls the write back.
\*   Qxqj: the sabotage branch leaves saved unchanged; the variant still violates IssuedPairKept.

CONSTANT Sabotage   \* TRUE runs the sabotage variant: a detach during the answer drops the pair

VARIABLE phase      \* "idle", "posted", "answered", "storing", "done"
VARIABLE waiters    \* 0..2 callers enrolled in the one shared refresh
VARIABLE saved      \* "old", "new", or "absent": the persisted pair
VARIABLE signedOut  \* TRUE after a sign-out
VARIABLE gen        \* credentials generation, the token a write must still hold
VARIABLE captured   \* the generation the running refresh captured

vars == <<phase, waiters, saved, signedOut, gen, captured>>

TypeOK ==
    /\ phase \in {"idle", "posted", "answered", "storing", "done"}
    /\ waiters \in 0..2
    /\ saved \in {"old", "new", "absent"}
    /\ signedOut \in BOOLEAN
    /\ gen \in 0..2
    /\ captured \in 0..2

Init ==
    /\ phase = "idle"
    /\ waiters = 0
    /\ saved = "old"
    /\ signedOut = FALSE
    /\ gen = 0
    /\ captured = 0

\* A caller starts the shared refresh and captures the generation it will write under. A sign-out
\* removes the pair, so a refresh cannot start after it.
Start ==
    /\ phase = "idle"
    /\ saved /= "absent"
    /\ phase' = "posted"
    /\ captured' = gen
    /\ waiters' = 1
    /\ UNCHANGED <<saved, signedOut, gen>>

\* A caller joins the shared refresh while it is active, the last waiter left included. A sign-out
\* took the credentials, so no caller joins a refresh once sign-out started.
Join ==
    /\ ~signedOut
    /\ phase \in {"posted", "answered", "storing"}
    /\ waiters < 2
    /\ waiters' = waiters + 1
    /\ UNCHANGED <<phase, saved, signedOut, gen, captured>>

\* The server answers. The rotated pair now exists in the response body.
Answer ==
    /\ phase = "posted"
    /\ phase' = "answered"
    /\ UNCHANGED <<waiters, saved, signedOut, gen, captured>>

\* A caller detaches. Cancelling one wait is allowed, and so is cancelling the last one; dropping
\* the answered pair is not.
Detach ==
    /\ waiters > 0
    /\ waiters' = waiters - 1
    /\ IF Sabotage /\ waiters = 1 /\ phase = "answered"
       THEN /\ phase' = "done"
            /\ UNCHANGED <<saved, signedOut, gen, captured>>
       ELSE UNCHANGED <<phase, saved, signedOut, gen, captured>>

\* The write begins under the ownership check: the captured generation must still be current.
StoreStart ==
    /\ phase = "answered"
    /\ captured = gen
    /\ ~signedOut
    /\ phase' = "storing"
    /\ UNCHANGED <<waiters, saved, signedOut, gen, captured>>

\* The store completed. The post-store ownership check decides: a sign-out that landed while the
\* store was pending rolls the write back; a still-current write installs the pair.
StoreComplete ==
    /\ phase = "storing"
    /\ phase' = "done"
    /\ IF ~signedOut /\ captured = gen
       THEN saved' = "new"
       ELSE saved' = "absent"
    /\ UNCHANGED <<waiters, signedOut, gen, captured>>

\* A refresh can settle without a write only when a sign-out already took the credentials.
Settle ==
    /\ phase = "answered"
    /\ signedOut
    /\ phase' = "done"
    /\ UNCHANGED <<waiters, saved, signedOut, gen, captured>>

\* Sign-out advances the generation and deletes the pair, during a refresh or after it. The
\* post-delete state is "absent": keeping the old pair is not a completed sign-out.
SignOut ==
    /\ ~signedOut
    /\ signedOut' = TRUE
    /\ gen' = gen + 1
    /\ saved' = "absent"
    /\ UNCHANGED <<phase, waiters, captured>>

Next == Start \/ Join \/ Answer \/ Detach \/ StoreStart \/ StoreComplete \/ Settle \/ SignOut

Spec == Init /\ [][Next]_vars

\* Failure 1: the server answered and nobody signed out, so the persisted pair is the issued one.
IssuedPairKept == phase = "done" /\ ~signedOut => saved = "new"

\* Failure 2: a sign-out during a refresh keeps the store from landing after it.
SignOutWins == signedOut => saved = "absent"
====
