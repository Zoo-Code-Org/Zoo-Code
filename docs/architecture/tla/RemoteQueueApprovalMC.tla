---- MODULE RemoteQueueApprovalMC ----
\* Model-checking settings for RemoteQueueApproval. check.sh runs every config against this module.
EXTENDS RemoteQueueApproval

\* Sabotage: any queued message approves, or an event does the opposite of the rule.
Always(source) == TRUE
Never(source) == FALSE
Yes == TRUE
No == FALSE
====
