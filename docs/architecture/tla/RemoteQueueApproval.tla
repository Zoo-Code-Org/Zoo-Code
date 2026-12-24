---- MODULE RemoteQueueApproval ----
\* Models Task.ask and MessageQueueService for a message that a remote session sends to a busy task.
\* Source: toRemoteHostTask.submitMessage queues text while no prompt waits. Sink: ask() settles an approval prompt.
\* Failure: a remote message approves an action that its sender did not see.
\* Invariant OnlyDecided: a remote message never settles an approval prompt.
\* Invariant NothingLost: each message is in the queue or reached the agent, in the order it arrived.
\* Property Delivered: a queued message reaches the agent, if the user does not add feedback to every decision.
\* Modes: Any (each queued message can approve), Hold (a remote message waits for the next question),
\* Attach (a remote message waits, then goes with the decision of the user or the settings),
\* Drain (Attach, but processQueuedMessages also takes a remote message after a file edit, when no prompt waits).
\* A decision with its own feedback, or an automatic denial, keeps the message in the queue.
\* Result: "Any" fails OnlyDecided. "Hold" fails Delivered when the task asks only for approvals.
\* "Drain" fails NothingLost. "Attach" holds.
\* A replay of the "Any" counterexample on the real Task approved the command. Task.remote-control.spec.ts keeps it.
\* A replay of the "Drain" counterexample lost the message. The same file keeps it.
\* Review: 0 covered, 2 added (PR 2014, CodeRabbit: dashboard chat can authorize a later action; the drain after
\* an edit loses a message that a decision with feedback kept), 2 gap.
\* The gaps are a prompt that reads only the button, such as api_req_failed, and a message to a stopping task.
\* The model has one kind of prompt and no Stop. Task.remote-control.spec.ts and remoteHostTask.spec.ts test them.
\* Findings about this file: 1 (each decision took the message).
\* Not modeled: blanket deny and protected prompts, which refuse more messages, and the drain of a local message.
\* Configs: RemoteQueueApproval.cfg (Attach) must pass. Must fail: .Any, .Hold (Delivered) and .Drain (NothingLost).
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

\* The user or the approval settings settle the prompt.
Decide == /\ prompt = "approval"
          /\ prompt' = "none"
          /\ settledBy' = "decision"
          /\ UNCHANGED sent

RemoteWaits == queue # <<>> /\ Head1.source = "remote"

\* A decision with no text of its own takes a waiting remote message along.
DecidePlain == /\ Decide
               /\ IF Mode \in {"Attach", "Drain"} /\ RemoteWaits
                  THEN /\ delivered' = Append(delivered, Head1.id) /\ queue' = Tail(queue)
                  ELSE UNCHANGED <<delivered, queue>>

\* A decision with feedback, or an automatic denial, leaves the queue as it is.
DecideOwn == Decide /\ UNCHANGED <<delivered, queue>>

\* A file edit ends while no prompt waits. The next prompt discards what the drain sends.
EditDone == /\ Mode = "Drain" /\ prompt = "none" /\ RemoteWaits
            /\ queue' = Tail(queue)
            /\ UNCHANGED <<sent, prompt, settledBy, delivered>>

Next == (\E source \in Sources : Queue(source)) \/ Ask \/ Drain \/ DecidePlain \/ DecideOwn \/ EditDone

\* SF on DecidePlain is the delivery opportunity: some decision always comes without its own feedback.
Spec == Init /\ [][Next]_vars /\ WF_vars(Ask) /\ SF_vars(Drain) /\ SF_vars(DecidePlain)

TypeOK == /\ sent \in 0..MaxMessages /\ prompt \in {"none", "approval"}
          /\ settledBy \in Sources \cup {"none", "decision"} /\ Len(queue) + Len(delivered) <= sent

OnlyDecided == settledBy # "remote"
NothingLost == Len(queue) + Len(delivered) = sent /\ \A i \in 1..Len(delivered) : delivered[i] = i
Delivered == [](sent > 0 => <>(queue = <<>>))

====
