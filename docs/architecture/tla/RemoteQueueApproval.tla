---- MODULE RemoteQueueApproval ----
\* Models Task.ask and MessageQueueService for a message that a remote session sends to a busy task.
\* Source: toRemoteHostTask.submitMessage queues text while no prompt waits. Sink: ask() settles an approval prompt.
\* Failure: a remote message approves an action that its sender did not see.
\* Invariant OnlyDecided: a remote message never settles an approval prompt.
\* Invariant InOrder: messages leave the queue in the order they arrived.
\* Property Delivered: a queued remote message reaches the agent after each prompt gets an answer.
\* Modes: Any (each queued message can approve), Hold (a remote message waits for the next question),
\* Attach (a remote message waits, then goes with the decision of the user or the settings).
\* Result: "Any" fails OnlyDecided. "Hold" fails Delivered when the task asks only for approvals. "Attach" holds.
\* A replay of the "Any" counterexample on the real Task approved the command. Task.remote-control.spec.ts keeps it.
\* Review: 0 covered, 1 added (PR 2014, CodeRabbit: dashboard chat can authorize a later action), 0 gap.
\* Not modeled: blanket deny and protected prompts. They refuse more messages, not fewer.
\* Configs: RemoteQueueApproval.cfg (Attach) must pass. Must fail: .Any (OnlyDecided) and .Hold (Delivered).
\* Cost: each run takes under 5 seconds. Agent time is not measured.

EXTENDS Naturals, Sequences

CONSTANTS Mode, MaxMessages

VARIABLES queue, sent, prompt, settledBy, delivered
vars == <<queue, sent, prompt, settledBy, delivered>>

Sources == {"local", "remote"}
Head1 == Head(queue)

Init == /\ queue = <<>> /\ sent = 0 /\ prompt = "none" /\ settledBy = "none" /\ delivered = <<>>

\* The IDE or a remote session queues message number sent + 1.
Queue(source) == /\ sent < MaxMessages
                 /\ sent' = sent + 1
                 /\ queue' = Append(queue, [id |-> sent + 1, source |-> source])
                 /\ UNCHANGED <<prompt, settledBy, delivered>>

\* The agent asks to approve an action.
Ask == /\ prompt = "none"
       /\ prompt' = "approval"
       /\ settledBy' = "none"
       /\ UNCHANGED <<queue, sent, delivered>>

MayAnswer == queue # <<>> /\ (Mode = "Any" \/ Head1.source = "local")

\* The first queued message settles the prompt as an approval.
Drain == /\ prompt = "approval" /\ MayAnswer
         /\ prompt' = "none"
         /\ settledBy' = Head1.source
         /\ delivered' = Append(delivered, Head1.id)
         /\ queue' = Tail(queue)
         /\ UNCHANGED sent

\* The user or the approval settings settle the prompt. "Attach" sends a waiting remote message with it.
Decide == /\ prompt = "approval"
          /\ prompt' = "none"
          /\ settledBy' = "decision"
          /\ IF Mode = "Attach" /\ queue # <<>> /\ Head1.source = "remote"
             THEN /\ delivered' = Append(delivered, Head1.id) /\ queue' = Tail(queue)
             ELSE UNCHANGED <<delivered, queue>>
          /\ UNCHANGED sent

Next == (\E source \in Sources : Queue(source)) \/ Ask \/ Drain \/ Decide

Spec == Init /\ [][Next]_vars /\ WF_vars(Ask) /\ SF_vars(Drain) /\ SF_vars(Decide)

TypeOK == /\ sent \in 0..MaxMessages /\ prompt \in {"none", "approval"}
          /\ settledBy \in Sources \cup {"none", "decision"} /\ Len(queue) + Len(delivered) = sent

OnlyDecided == settledBy # "remote"
InOrder == \A i \in 1..Len(delivered) : delivered[i] = i
Delivered == [](sent > 0 => <>(queue = <<>>))

====
