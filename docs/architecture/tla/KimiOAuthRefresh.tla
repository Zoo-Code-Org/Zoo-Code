---- MODULE KimiOAuthRefresh ----
EXTENDS Naturals
\* Models the shared refresh state in src/integrations/kimi-code/oauth.ts.
\* Source: the caller detach in awaitRefresh. Sink: the credential write in writeCredentials.
\* Failure 1: a waiter that detaches while the server is answering drops the pair the server issued.
\*   The provider rotated the refresh token, so that pair is the only copy of it.
\* Failure 2: a sign-out that lands during a refresh still lets that refresh write its pair.
\* Invariants: IssuedPairKept (failure 1, restated through the pair the next request reads),
\*   SignOutWins (failure 2), PersistedNeverLeadsMemory (storage may lag memory, never lead it).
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
\* Ratchet 2, PR 1311 thread 4773885953 (this file, old line 83): the finding says the stated
\*   contract permits storage to fail after the server rotates the pair, that memory must keep that
\*   pair for the next request, and that this model could not represent it, because Store modelled
\*   only a successful persist while IssuedPairKept demanded that the persisted value change
\*   whenever a refresh completed without a sign-out. Both halves check against the code: when
\*   secrets.store rejects the write, writeCredentials still assigns this.credentials, marks the
\*   manager authenticated and rethrows, and loadCredentials answers a later request from that
\*   in-memory pair whenever it holds one. The model now keeps the two apart: retained is the pair
\*   in memory, saved the pair on disk, Store and StoreFailed are the two outcomes of one try, and
\*   IssuedPairKept reads the pair the next request is served from - NextRequestPair, which is
\*   memory unless a config says otherwise - instead of the persisted one. Lag is allowed: a
\*   rejected store leaves the old value on disk. Running ahead is not, which is what
\*   PersistedNeverLeadsMemory forbids, and PersistsWithoutMemory is the shape it forbids.
\* Expected before the run on this shape: the plain config holds; MemoryDropsIssued.cfg (memory
\*   takes the pair only once storage has accepted it) fails IssuedPairKept on a rejected store;
\*   ReadBack.cfg (the next request is served from storage) fails the same invariant on the same
\*   interleaving; PersistFirst.cfg fails PersistedNeverLeadsMemory; StaleWrite.cfg and Variant.cfg
\*   keep failing for their own reasons; and a lagged state - memory holding the issued pair while
\*   storage still holds the old one - is reachable, or the two new configs would be failing on an
\*   artifact of the model rather than on a behaviour.
\* Expected before ratchet 1, kept for the record: the plain config holds, StaleWriteAllowed = TRUE
\*   fails IssuedPairKept along Start, Answer, InstallNewer, Store, and the newer branch of that
\*   invariant is reachable rather than a free win.
\* Findings by shape, so a reader can tell which run produced which count. Before both ratchets:
\*   plain holds after 52 states generated, 29 distinct, depth 6; the detach variant violates
\*   IssuedPairKept after 12 generated, 11 distinct. After ratchet 1: plain holds 134 generated, 65
\*   distinct, depth 8; StaleWrite violates it after 50 generated, 33 distinct; the detach variant
\*   after 14 generated, 13 distinct. After this ratchet, the file as committed: plain holds after
\*   142 states generated, 68 distinct, depth 8 - three more distinct states than ratchet 1. The
\*   lag is two of them. StaleWrite.cfg violates IssuedPairKept after 55 generated, 36 distinct,
\*   along Start, Answer, InstallNewer, Store. Variant.cfg (Sabotage = TRUE) violates it after 14
\*   generated, 13 distinct, along Start, Answer, Detach. MemoryDropsIssued.cfg violates it after
\*   16 generated, 15 distinct, along Start, Answer, StoreFailed: memory keeps the old pair while
\*   the issued one is thrown away. ReadBack.cfg violates it after 16 generated, 15 distinct on the
\*   same three steps - retained = "new", saved = "old", and the request after the refresh is
\*   served the old pair. PersistFirst.cfg violates PersistedNeverLeadsMemory after 15 generated,
\*   14 distinct, along Start, Answer, Store. Two scratch probes kept outside the repo report the
\*   shapes those configs lean on as reachable: the lagged store after 16 generated and 15 distinct
\*   (Start, Answer, StoreFailed), and the newer branch after 55 generated and 36 distinct (Start,
\*   Answer, InstallNewer, StoreRefused). Beyond the failures the invariants were written for, the
\*   plain run found nothing new: a null result, and a null result is data.
\* Checker status: TLA_JAR=<jar> ./check.sh KimiOAuthRefresh, run from this folder through WSL bash,
\*   exits 0 with ok for all six configs, each matching its own expectation: KimiOAuthRefresh.cfg
\*   passes with 68 distinct states found, while Variant.cfg, StaleWrite.cfg, MemoryDropsIssued.cfg,
\*   ReadBack.cfg and PersistFirst.cfg fail with 13, 36, 15, 15 and 14 distinct. No WRONG line.
\*   ./check.sh all was not run: this commit changes one spec and not the gate script.

CONSTANT Sabotage           \* TRUE: a detach during the answer drops the pair the server issued
CONSTANT StaleWriteAllowed  \* TRUE: the write ignores the generation it captured
CONSTANT RetainsIssuedPair     \* FALSE: memory only takes the pair once storage has it
CONSTANT NextRequestReadsPersisted \* TRUE: the next request is served from storage, not from memory
CONSTANT PersistsWithoutMemory  \* TRUE: the store takes the pair without memory taking it,
                              \*   so storage runs ahead of what the next request reads

VARIABLE phase        \* "idle", "posted", "answered", "done"
VARIABLE waiters      \* 0..2 callers enrolled in the one shared refresh
VARIABLE saved        \* "old", "new", "newer" or "absent": the persisted pair
VARIABLE signedOut    \* TRUE after a sign-out
VARIABLE gen          \* credentials generation, the token a write must still hold
VARIABLE captured     \* the generation the running refresh captured
VARIABLE newerInstalled \* TRUE once a newer sign-in installed its own pair mid-refresh
VARIABLE retained       \* "old", "new", "newer" or "absent": the pair in memory, which is
                      \*   what loadCredentials answers with when it is set

vars == <<phase, waiters, saved, signedOut, gen, captured, newerInstalled, retained>>

TypeOK ==
    /\ phase \in {"idle", "posted", "answered", "done"}
    /\ waiters \in 0..2
    /\ saved \in {"old", "new", "newer", "absent"}
    /\ signedOut \in BOOLEAN
    /\ gen \in 0..3   \* two installs and a sign-out at most
    /\ captured \in 0..2
    /\ newerInstalled \in BOOLEAN
    /\ retained \in {"old", "new", "newer", "absent"}

Init ==
    /\ phase = "idle"
    /\ waiters = 0
    /\ saved = "old"
    /\ signedOut = FALSE
    /\ gen = 0
    /\ captured = 0
    /\ newerInstalled = FALSE
    /\ retained = "old"

\* A caller starts the shared refresh and captures the generation it will write under.
Start ==
    /\ phase = "idle"
    /\ phase' = "posted"
    /\ captured' = gen
    /\ waiters' = 1
    /\ UNCHANGED <<saved, retained, signedOut, gen, newerInstalled>>

\* A second caller joins the same shared POST while another is still enrolled.
Join ==
    /\ phase = "posted"
    /\ waiters >= 1
    /\ waiters < 2
    /\ waiters' = waiters + 1
    /\ UNCHANGED <<phase, saved, retained, signedOut, gen, captured, newerInstalled>>

\* The server answers. The rotated pair now exists in the response body.
Answer ==
    /\ phase = "posted"
    /\ phase' = "answered"
    /\ UNCHANGED <<waiters, saved, retained, signedOut, gen, captured, newerInstalled>>

\* A caller detaches. Cancelling one wait is allowed, and so is cancelling the last one; dropping
\* the answered pair is not.
Detach ==
    /\ waiters > 0
    /\ waiters' = waiters - 1
    /\ IF Sabotage /\ waiters = 1 /\ phase = "answered"
       THEN /\ phase' = "done"
            /\ saved' = "old"
            /\ retained' = "old"
            /\ UNCHANGED <<signedOut, gen, captured, newerInstalled>>
       ELSE UNCHANGED <<phase, saved, retained, signedOut, gen, captured, newerInstalled>>

\* The write runs under the ownership check: the captured generation must still be current. The
\* sabotage config drops that condition, which is the shape the review thread is about. Memory
\* takes the issued pair whether or not the store accepts it, because the server has already
\* rotated the refresh token: writeCredentials keeps the pair and rethrows when secrets.store
\* rejects it, so the next request is answered from memory and a later save retries the store.
\* The two actions are the two outcomes of that one try.
Store ==
    /\ phase = "answered"
    /\ IF StaleWriteAllowed THEN TRUE ELSE captured = gen
    /\ ~signedOut
    /\ phase' = "done"
    /\ saved' = "new"
    /\ retained' = IF PersistsWithoutMemory THEN retained
                  ELSE IF RetainsIssuedPair THEN "new" ELSE saved'
    /\ UNCHANGED <<waiters, signedOut, gen, captured, newerInstalled>>

\* The store rejects the pair after the rotation. Memory keeps it, so the next request still
\* gets the refresh token the server issued once; the persisted value is the one that lags.
StoreFailed ==
    /\ phase = "answered"
    /\ IF StaleWriteAllowed THEN TRUE ELSE captured = gen
    /\ ~signedOut
    /\ phase' = "done"
    /\ UNCHANGED saved
    /\ retained' = IF PersistsWithoutMemory THEN retained
                  ELSE IF RetainsIssuedPair THEN "new" ELSE saved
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
    /\ UNCHANGED <<waiters, saved, retained, signedOut, gen, captured, newerInstalled>>

\* A refresh can settle without a write only when a sign-out already took the credentials.
Settle ==
    /\ phase = "answered"
    /\ signedOut
    /\ phase' = "done"
    /\ UNCHANGED <<waiters, saved, retained, signedOut, gen, captured, newerInstalled>>

\* Sign-out advances the generation and deletes the pair, during a refresh or after it. The
\* post-delete state is "absent": keeping the old pair is not a completed sign-out.
SignOut ==
    /\ ~signedOut
    /\ signedOut' = TRUE
    /\ gen' = gen + 1
    /\ saved' = "absent"
    /\ retained' = "absent"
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
    /\ retained' = "newer"
    /\ newerInstalled' = TRUE
    /\ UNCHANGED <<phase, waiters, signedOut, captured>>

Next == Start \/ Join \/ Answer \/ Detach \/ Store \/ StoreFailed \/ StoreRefused \/ Settle \/ SignOut
        \/ InstallNewer

Spec == Init /\ [][Next]_vars

\* The pair the next request is served from. loadCredentials answers with the in-memory pair when
\* it holds one, so memory is the answer; NextRequestReadsPersisted is the shape where storage is
\* read back instead, which is what the storage-failure half of the model is there to test.
NextRequestPair == IF NextRequestReadsPersisted THEN saved ELSE retained

\* Failure 1, restated through the pair that actually gets used: the server answered and nobody
\* signed out, so the request after this one is served with the pair this refresh issued - or with
\* the pair a newer sign-in put in mid-refresh. Whether the store accepted either value is a
\* separate question, because a rejected store must not throw the issued pair away.
IssuedPairKept == phase = "done" /\ ~signedOut =>
    NextRequestPair = IF newerInstalled THEN "newer" ELSE "new"

\* Failure 2: a sign-out during a refresh keeps the store from landing after it, and the pair it
\* deleted is gone from memory too - clearCredentials nulls the in-memory pair as well.
SignOutWins == signedOut => saved = "absent" /\ retained = "absent"

\* The lag rule: storage may trail memory after a rejected write, but it never runs ahead of it.
\* A persisted issued pair with no matching in-memory pair is the shape this forbids.
PersistedNeverLeadsMemory == saved = "new" => retained = "new"
====
