---- MODULE EvalWorkflowMC ----
\* One run covers trigger, approval, checkout changes, and result publication.
EXTENDS EvalWorkflow
Enabled == TRUE
Disabled == FALSE
MCInputs == [event : {"workflow_dispatch", "pull_request", "push"},
             ref : {"main", "tag", "other"},
             protected : BOOLEAN,
             review : {"head", "headThenComment", "earlier", "none"},
             approved : BOOLEAN,
             startMatches : BOOLEAN,
             clean : BOOLEAN,
             endMatches : BOOLEAN,
             healthy : BOOLEAN,
             \* validateSideResultFile is an oracle. Every rejected payload takes the same branch.
             payload : {"complete", "invalid"}]
====
