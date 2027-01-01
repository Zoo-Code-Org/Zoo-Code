---- MODULE TaskLineage ----
\* Task lineage through delegation (issue 2031).
\* Source: ClineProvider.createTask reads taskRegistry for rootTask and taskNumber.
\* DelegateParentAndOpenChildUnlocked removes the parent before it calls createTask.
\* Sink: Task constructor assigns rootTask and rootTaskId, and the task number.
\* Failures: a child gets no root pointer; a grandchild gets the wrong root;
\* a child gets the same task number as its parent.
\* Invariants: NoUnlinkedChild, RootIsChainRoot, TaskNumbersUnique,
\* NumbersFollowDepth. The model has one open task at a time.
\* Expected before the run: PreFix and RootFromRegistry fail the root invariants,
\* ParentOnly fails RootIsChainRoot at the grandchild, NumberFromRegistry fails
\* TaskNumbersUnique, and Guarded passes. Result: all five expectations held.
\* Gate result: TaskLineage.cfg pass (7 distinct states). PreFix fail (4) on
\* NoUnlinkedChild. RootFromRegistry fail (4) on NoUnlinkedChild. ParentOnly
\* fail (6) on RootIsChainRoot. NumberFromRegistry fail (4) on TaskNumbersUnique.
\* Cost: five configs, under one minute on Java 21.
\* Review ratchet: 0 covered, 0 added, 0 gap. No review round yet.
\* Replay: on the pre-fix code three createTask tests failed (rootTask undefined,
\* taskNumber 1, options override) and three Task constructor tests failed (rootTask
\* undefined, grandchild rootTaskId undefined, mismatched root task kept).
\* Stance: the model does not prove the code. Tests and replay do.
EXTENDS Naturals, FiniteSets

CONSTANTS Mode

Nodes == {"root", "child", "grandchild"}

VARIABLES registry, created, rootOf, numOf
vars == <<registry, created, rootOf, numOf>>

\* The rooted chain that the model delegates through.
RootFor(p) == IF Mode \in {"RootFromRegistry", "PreFix"}
                 THEN IF p \in registry THEN p ELSE "none"
             ELSE IF Mode = "ParentOnly"
                 THEN p
             ELSE IF rootOf[p] # "none" THEN rootOf[p] ELSE p

\* The unfixed code reads the registry length after the parent is removed.
NumberFor(p) == IF Mode \in {"NumberFromRegistry", "PreFix"}
                   THEN Cardinality(registry) + 1
               ELSE numOf[p] + 1

Init == /\ registry = {}
        /\ created = {}
        /\ rootOf = [n \in Nodes |-> "none"]
        /\ numOf = [n \in Nodes |-> 0]

\* A user starts a task. The provider evicts the open task first.
OpenRoot == /\ "root" \notin created
            /\ registry' = {"root"}
            /\ created' = created \cup {"root"}
            /\ rootOf' = [rootOf EXCEPT !["root"] = "none"]
            /\ numOf' = [numOf EXCEPT !["root"] = 1]

\* Delegation removes the parent from the registry before child creation.
CloseTask == /\ \E p \in Nodes :
                 /\ p \in registry
                 /\ registry' = registry \ {p}
                 /\ UNCHANGED <<created, rootOf, numOf>>

\* Create a child after its parent close. The registry is empty at this point.
Create(p, c) == /\ p \in created
                /\ c \notin created
                /\ registry = {}
                /\ registry' = {c}
                /\ created' = created \cup {c}
                /\ rootOf' = [rootOf EXCEPT ![c] = RootFor(p)]
                /\ numOf' = [numOf EXCEPT ![c] = NumberFor(p)]

CreateChild == Create("root", "child")
CreateGrandchild == Create("child", "grandchild")

Next == OpenRoot \/ CloseTask \/ CreateChild \/ CreateGrandchild

Spec == Init /\ [][Next]_vars

TypeOK == /\ registry \subseteq Nodes
          /\ created \subseteq Nodes
          /\ Cardinality(registry) <= 1
          /\ \A n \in Nodes : rootOf[n] \in Nodes \cup {"none"}
          /\ \A n \in Nodes : numOf[n] \in 0..3

\* A child of any created task has a root pointer.
NoUnlinkedChild == \A n \in created : n # "root" => rootOf[n] # "none"

\* The root pointer names the chain root, also for a grandchild.
RootIsChainRoot == \A n \in created : n # "root" => rootOf[n] = "root"

\* No two created tasks in the hierarchy share a task number.
TaskNumbersUnique == \A a, b \in created : a # b => numOf[a] # numOf[b]

\* A child number is one above its parent number.
NumbersFollowDepth == \A n \in created :
    /\ (n = "root" => numOf[n] = 1)
    /\ (n = "child" => numOf[n] = 2)
    /\ (n = "grandchild" => numOf[n] = 3)

====
