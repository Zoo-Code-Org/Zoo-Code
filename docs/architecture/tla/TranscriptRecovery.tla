\* Models ClineProvider.postClineMessagesSync and ClineMessageDelivery.prepareMessage.
\* Failure: recovery can advance the transcript before a pending settings post.
\* Invariants: the latest completed settings are delivered and recovery keeps
\* the renderer current. TLC explores 24 states at a bound of two settings
\* requests and finds the settings-drop fault. The model does not check IO or
\* React side effects; the provider and webview regression suites cover them.
\* PR #2749 review 6452906388. Delivery order is covered here. WebviewDeliverySafety checks post acknowledgements.
\* On renderer replacement a queued delta cannot hydrate an empty panel.
\* LaunchHasSettings requires a full state read on initial recovery.
\* Added: missing initial settings. Covered: recovery ordering. Gaps: DOM timers,
\* command ownership and event transport are exercised in runtime tests.
\* Cost: two concurrent settings reads, 51 generated states, 24 distinct.
\* TranscriptRecovery.cfg passes. The launch and settings controls fail
\* LaunchHasSettings and LatestSettingsDelivered, respectively.
---- MODULE TranscriptRecovery ----
EXTENDS Naturals, FiniteSets

CONSTANT DropSettingsAfterRecovery, SkipLaunchState

VARIABLES issued, pending, finished, recovered, settingsSeq, transcriptSeq, renderedSeq, hydrated
vars == <<issued, pending, finished, recovered, settingsSeq, transcriptSeq, renderedSeq, hydrated>>

\* The host sent a delta that the renderer could not apply. Full state reads
\* reserve a sequence before awaiting, while recovery reads and posts immediately.
Init ==
    /\ issued = 1
    /\ pending = {}
    /\ finished = {}
    /\ recovered = FALSE
    /\ settingsSeq = 1
    /\ hydrated = FALSE
    /\ transcriptSeq = 1
    /\ renderedSeq = 0

StartSettings ==
    /\ issued' = issued + 1
    /\ pending' = pending \cup {issued'}
    /\ UNCHANGED <<finished, recovered, settingsSeq, transcriptSeq, renderedSeq, hydrated>>

FinishSettings(seq) ==
    /\ seq \in pending
    /\ pending' = pending \ {seq}
    /\ hydrated' = TRUE
    /\ finished' = finished \cup {seq}
    /\ LET AcceptSettings == seq > settingsSeq
                             /\ (~DropSettingsAfterRecovery \/ seq > transcriptSeq)
           AcceptTranscript == seq > transcriptSeq
       IN /\ settingsSeq' = IF AcceptSettings THEN seq ELSE settingsSeq
          /\ transcriptSeq' = IF AcceptTranscript THEN seq ELSE transcriptSeq
          /\ renderedSeq' = IF AcceptTranscript THEN seq ELSE renderedSeq
    /\ UNCHANGED <<issued, recovered>>

Recover ==
    /\ ~recovered
    /\ recovered' = TRUE
    /\ issued' = issued + 1
    /\ transcriptSeq' = issued'
    /\ renderedSeq' = issued'
    /\ hydrated' = (~SkipLaunchState \/ hydrated)
    /\ UNCHANGED <<pending, finished, settingsSeq>>

Next == StartSettings \/ (\E seq \in pending : FinishSettings(seq)) \/ Recover
Spec == Init /\ [][Next]_vars

LatestSettingsDelivered ==
    /\ settingsSeq \in finished \cup {1}
    /\ \A seq \in finished : settingsSeq >= seq

RecoveryPreserved ==
    /\ renderedSeq <= transcriptSeq
    /\ (recovered => renderedSeq = transcriptSeq)
LaunchHasSettings == recovered => hydrated
====
