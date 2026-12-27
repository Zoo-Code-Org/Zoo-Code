---- MODULE RemoteQueueApproval ----
\* Models Task.ask and MessageQueueService for a message that a remote session sends to a busy task.
\* Source: toRemoteHostTask.submitMessage queues text while no prompt waits. Sink: ask() settles an approval prompt.
\* A reply settles the prompt in two steps: answerAsk stores it, and ask() reads it at its next poll.
\* Failure 1: a remote message approves an action that its sender did not see.
\* Failure 2: a reply to a prompt overtakes a message that the same person sent before it.
\* Invariant OnlyDecided: a remote message never settles an approval prompt as an approval.
\* Invariant NothingLost: each message is in the queue or reached the agent. Messages of one source keep their order.
\* Property Delivered: a queued message reaches the agent, if the user does not add feedback to every decision.
\* Rule: a remote message waits. A decision without text takes one along. An answer with text from the remote session
\* takes all that wait when it arrives, before its own text. An answer from the IDE stays as it is, because it can be
\* data, such as the permissions for a batch of files. An automatic denial keeps the message in the queue.
\* RemoteQueueApprovalMC.tla holds the model-checking settings. Each variant there breaks one part of the rule:
\* Any (each queued message can approve), Hold (a plain decision takes no message along),
\* Behind (a reply takes no message along), Late (ask() puts what waits in front of a reply when it reads the reply),
\* Drain (a file edit takes a remote message when no prompt waits).
\* Result: "Any" fails OnlyDecided. "Hold" fails Delivered when the task asks only for approvals.
\* "Behind", "Late" and "Drain" fail NothingLost. The rule holds.
\* Replays on the real Task: "Any" approved the command, "Drain" lost the message, and "Behind" gave the agent the
\* reply first. "Late" gave it a message that came after the reply first. Task.remote-control.spec.ts keeps all four.
\* Review: 0 covered, 4 added (PR 2014, CodeRabbit: dashboard chat can authorize a later action; the drain after
\* an edit loses a message that a decision with feedback kept; a reply overtakes a waiting message; a message that
\* comes after a reply overtakes it), 2 gap.
\* The gaps are a prompt that reads only the button, such as api_req_failed, and a message to a stopping task.
\* The model has one kind of prompt and no Stop. Task.remote-control.spec.ts and remoteHostTask.spec.ts test them.
\* Findings about this file: 3 (each decision took the message; the settings were in this file; a reply was one step,
\* which hid the time between its arrival and its reading).
\* Not modeled: blanket deny and protected prompts, which refuse more messages, and the drain of a local message.
\* Configs: RemoteQueueApproval.cfg must pass. Must fail: .Any, .Hold (Delivered),
\* .Behind, .Late and .Drain (NothingLost).
\* Cost: each run takes under 5 seconds. Agent time is not measured.

EXTENDS Naturals, Sequences

\* The number of messages that the user sends.
CONSTANT MaxMessages

\* answer: what a stored reply gives the agent once ask() reads it.
VARIABLES queue, sent, prompt, settledBy, answer, delivered
vars == <<queue, sent, prompt, settledBy, answer, delivered>>

Sources == {"local", "remote"}
Head1 == Head(queue)
RemoteWaits == queue # <<>> /\ Head1.source = "remote"

\* The rule. MayApprove: a queued message can approve. The others: the event takes waiting remote messages along.
\* SettleTakes is the reading of a stored reply.
MayApprove(source) == source = "local"
PlainTakes == TRUE
ReplyTakes == TRUE
SettleTakes == FALSE
EditTakes == FALSE

Init == /\ queue = <<>> /\ sent = 0 /\ prompt = "none" /\ settledBy = "none" /\ answer = <<>>
        /\ delivered = <<>>

\* The IDE or a remote session queues message number sent + 1.
Queue(source) == /\ sent < MaxMessages
                 /\ sent' = sent + 1
                 /\ queue' = Append(queue, [id |-> sent + 1, source |-> source])
                 /\ UNCHANGED <<prompt, settledBy, answer, delivered>>

\* The agent asks to approve an action.
Ask == /\ prompt = "none"
       /\ prompt' = "approval"
       /\ settledBy' = "none"
       /\ UNCHANGED <<queue, sent, answer, delivered>>

MayAnswer == queue # <<>> /\ MayApprove(Head1.source)

\* The first queued message settles the prompt as an approval.
Drain == /\ prompt = "approval" /\ MayAnswer
         /\ prompt' = "none"
         /\ settledBy' = Head1.source
         /\ delivered' = Append(delivered, Head1)
         /\ queue' = Tail(queue)
         /\ UNCHANGED <<sent, answer>>

\* The user or the approval settings decide the prompt.
Decide(next) == prompt = "approval" /\ prompt' = next /\ settledBy' = "decision"

\* The number of remote messages at the front of the queue.
Leading == CHOOSE n \in 0..Len(queue) :
             /\ \A i \in 1..n : queue[i].source = "remote"
             /\ n < Len(queue) => queue[n + 1].source # "remote"
Taken(takes) == IF takes THEN Leading ELSE 0
Front(n) == SubSeq(queue, 1, n)
Rest(n) == SubSeq(queue, n + 1, Len(queue))

\* A decision with no text of its own takes one message.
DecidePlain == LET n == IF PlainTakes /\ RemoteWaits THEN 1 ELSE 0 IN
               /\ Decide("none")
               /\ delivered' = delivered \o Front(n)
               /\ queue' = Rest(n)
               /\ UNCHANGED <<sent, answer>>

\* A decision with feedback, or a typed reply, is stored. A message that can answer the prompt does so first, and
\* the chat box queues its text behind a local message.
Reply(source) == LET n == Taken(ReplyTakes /\ source = "remote") IN
                 /\ Decide("answered") /\ sent < MaxMessages /\ ~MayAnswer
                 /\ source = "local" => \A i \in 1..Len(queue) : queue[i].source # "local"
                 /\ sent' = sent + 1
                 /\ answer' = Append(Front(n), [id |-> sent + 1, source |-> source])
                 /\ queue' = Rest(n)
                 /\ UNCHANGED delivered

\* ask() reads the stored reply. Messages can arrive before that.
Settle == LET n == Taken(SettleTakes) IN
          /\ prompt = "answered" /\ prompt' = "none"
          /\ delivered' = delivered \o Front(n) \o answer
          /\ answer' = <<>>
          /\ queue' = Rest(n)
          /\ UNCHANGED <<sent, settledBy>>

\* An automatic denial leaves the queue as it is.
DenyAutomatic == Decide("none") /\ UNCHANGED <<answer, delivered, queue, sent>>

\* A file edit ends while no prompt waits. The next prompt discards what the drain sends.
EditDone == /\ EditTakes /\ prompt = "none" /\ RemoteWaits
            /\ queue' = Tail(queue)
            /\ UNCHANGED <<sent, prompt, settledBy, answer, delivered>>

Next == \/ \E source \in Sources : Queue(source) \/ Reply(source)
        \/ Ask \/ Drain \/ DecidePlain \/ Settle \/ DenyAutomatic \/ EditDone

\* SF on DecidePlain is the delivery opportunity: some decision always comes without its own feedback.
Spec == Init /\ [][Next]_vars /\ WF_vars(Ask) /\ WF_vars(Settle) /\ SF_vars(Drain) /\ SF_vars(DecidePlain)

All == delivered \o answer \o queue

TypeOK == /\ sent \in 0..MaxMessages /\ prompt \in {"none", "approval", "answered"}
          /\ settledBy \in Sources \cup {"none", "decision"} /\ Len(All) <= sent

OnlyDecided == settledBy # "remote"
NothingLost == /\ Len(All) = sent
               /\ \A i, j \in 1..Len(All) : i < j /\ All[i].source = All[j].source => All[i].id < All[j].id
Delivered == [](sent > 0 => <>(queue = <<>>))

====
