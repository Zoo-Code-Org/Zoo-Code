---- MODULE RemoteQueueApproval ----
\* Models Task.ask and MessageQueueService for a message that a remote session sends to a busy task.
\* Source: toRemoteHostTask.submitMessage queues text while no prompt waits. Sink: ask() settles an approval prompt.
\* A reply settles the prompt in two steps: handleWebviewAskResponse stores it, and ask() reads it at its next poll.
\* Failure 1: a remote message approves an action that its sender did not see.
\* Failure 2: a reply to a prompt overtakes a message that the same person sent before it.
\* Invariant OnlyDecided: a remote message never settles an approval prompt as an approval.
\* Invariant NothingLost: each message is in the queue or reached the agent. Messages of one source keep their order.
\* Property Delivered: a queued message reaches the agent, if the user does not add feedback to every decision.
\* Rule: a remote message waits. The next answer, from the IDE or the remote session, takes along all that wait when
\* it arrives, before its own text. An automatic denial keeps them in the queue.
\* RemoteQueueApprovalMC.tla holds the model-checking settings. Each variant there breaks one part of the rule:
\* Any (each queued message can approve), Hold (a plain decision takes no message along),
\* Behind (a reply takes no message along), First (a reply takes only those in front of a local message),
\* Late (ask() puts what waits in front of a reply when it reads the reply),
\* Drain (a file edit takes a remote message when no prompt waits).
\* Result: "Any" fails OnlyDecided. "Hold" fails Delivered when the task asks only for approvals.
\* "Behind", "First", "Late" and "Drain" fail NothingLost. The rule holds. "First" needs three messages to fail.
\* Replays on the real Task: "Any" approved the command, "Drain" lost the message, and "Behind" gave the agent the
\* reply first. "Late" gave it a message that came after the reply first. "First" gave it the reply before a message
\* that waited behind a local one. Task.remote-control.spec.ts keeps all five.
\* Review: 0 covered, 5 added (PR 2014, CodeRabbit: dashboard chat can authorize a later action; the drain after
\* an edit loses a message that a decision with feedback kept; a reply overtakes a waiting message; a message that
\* comes after a reply overtakes it; a reply overtakes a message behind a local one), 5 gap.
\* The gaps are a prompt that reads only the button, such as api_req_failed, an answer that is data, such as the
\* permissions for a batch of files, a message to a stopping task, and a message that the user is editing in the queue.
\* Neither of the first two takes messages along. A message being edited waits, and those behind it go first: it
\* counts as sent when the edit is saved. The model has one kind of prompt, only text answers, no Stop and no edits.
\* The fifth gap is feedback typed with a button while a local message waits behind a remote one. It belongs to that
\* decision, so it reaches the agent before the local message, which was sent first and stays queued. Reply leaves this
\* out, because NothingLost would call it a wrong order.
\* Task.remote-control.spec.ts and remoteHostTask.spec.ts test them.
\* Findings about this file: 5 (each decision took the message; the settings were in this file; a reply was one step,
\* which hid the time between its arrival and its reading; three messages were too few to show "First" then; a remote
\* reply could not come before a local message that was still being checked, thread 5119717985).
\* Not modeled: blanket deny and protected prompts, which refuse more messages, and the drain of a local message.
\* Configs: RemoteQueueApproval.cfg must pass. Must fail: .Any, .Hold (Delivered),
\* .Behind, .First, .Late and .Drain (NothingLost).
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
Skips(source) == source = "local"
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

\* The waiting remote messages that an event takes along, in order. Skips: it passes over a local message.
IsTaken(m) == m.source = "remote" /\ (Skips("local") \/ \A i \in 1..Len(queue) :
                                         queue[i].source = "local" => queue[i].id > m.id)
IsKept(m) == ~IsTaken(m)
Taken(takes) == IF takes THEN SelectSeq(queue, IsTaken) ELSE <<>>
Kept(takes) == IF takes THEN SelectSeq(queue, IsKept) ELSE queue

\* A decision with no text of its own.
DecidePlain == /\ Decide("none")
               /\ delivered' = delivered \o Taken(PlainTakes)
               /\ queue' = Kept(PlainTakes)
               /\ UNCHANGED <<sent, answer>>

\* A decision with feedback, or a typed reply, is stored. The chat box queues a typed reply behind a local message.
\* Feedback does not wait there: see the fifth gap. A remote reply can come before Drain: while a local message is
\* checked against the command policy, the first answer wins.
Reply(source) == /\ Decide("answered") /\ sent < MaxMessages
                 /\ source = "local" => \A i \in 1..Len(queue) : queue[i].source # "local"
                 /\ sent' = sent + 1
                 /\ answer' = Append(Taken(ReplyTakes), [id |-> sent + 1, source |-> source])
                 /\ queue' = Kept(ReplyTakes)
                 /\ UNCHANGED delivered

\* ask() reads the stored reply. Messages can arrive before that.
Settle == /\ prompt = "answered" /\ prompt' = "none"
          /\ delivered' = delivered \o Taken(SettleTakes) \o answer
          /\ answer' = <<>>
          /\ queue' = Kept(SettleTakes)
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
