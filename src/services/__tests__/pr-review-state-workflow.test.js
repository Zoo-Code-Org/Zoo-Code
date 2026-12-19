import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor;
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const workflow = parse(fs.readFileSync(path.join(repositoryRoot, ".github/workflows/label-pr-review-state.yml"), "utf8"));
const codeRabbitConfig = parse(fs.readFileSync(path.join(repositoryRoot, ".coderabbit.yaml"), "utf8"));
const workflowScript = workflow.jobs.reconcile.steps[0].with.script;
const resolveScript = workflow.jobs.resolve.steps[0].with.script;
const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const REVIEWED_AT = Date.parse("2026-08-29T15:02:00Z");
const WORKFLOW_RUN_URL = "https://github.com/Zoo-Code-Org/Zoo-Code/actions/runs/123456";
function buildHarnessPr(options) {
    const headRepository = options.fork ? "contributor/Zoo-Code" : "Zoo-Code-Org/Zoo-Code";
    const number = options.prNumber ?? 1437;
    return {
        number,
        state: options.prState ?? "open",
        draft: options.draft ?? false,
        html_url: `https://github.com/Zoo-Code-Org/Zoo-Code/pull/${number}`,
        user: options.prAuthor ?? { login: "contributor", type: "User" },
        head: { sha: SHA, repo: { full_name: headRepository } },
        base: { ref: "main", repo: { full_name: "Zoo-Code-Org/Zoo-Code" } },
        labels: (options.labels ?? []).map((name) => ({ name })),
        mergeable: options.mergeable !== undefined ? options.mergeable : options.conflict ? false : true,
        mergeable_state: options.mergeableState ?? (options.conflict ? "dirty" : "clean"),
    };
}
function createListPullRequests(options, eventName, pr) {
    return vi.fn(async ({ state }) => {
        if (state === "open" && options.prState === "closed")
            return [];
        if (eventName === "workflow_run" && options.workflowRunAssociated === false) {
            if (options.workflowRunFallback === "none" || options.workflowRunFallback === undefined)
                return [];
            if (options.workflowRunFallback === "sha-mismatch") {
                return [{ ...pr, head: { ...pr.head, sha: OLD_SHA } }];
            }
            if (options.workflowRunFallback === "base-mismatch") {
                return [{ ...pr, base: { ...pr.base, repo: { full_name: "another/repository" } } }];
            }
        }
        if (options.openPrNumbers) {
            return options.openPrNumbers.map((number) => ({ ...pr, number }));
        }
        return [pr];
    });
}
function buildEventPayload(eventName, options) {
    const headRepository = options.fork ? "contributor/Zoo-Code" : "Zoo-Code-Org/Zoo-Code";
    const pullRequestPayload = eventName === "push"
        ? undefined
        : {
            number: 1437,
            head: { repo: { full_name: headRepository } },
            base: { repo: { full_name: "Zoo-Code-Org/Zoo-Code" } },
        };
    return eventName === "schedule"
        ? {}
        : eventName === "issue_comment"
            ? {
                issue: { number: 1437, pull_request: {} },
                comment: { user: { login: options.issueCommentActor ?? "coderabbitai[bot]" } },
            }
            : eventName === "workflow_dispatch"
                ? { inputs: { pull_request_number: String(options.workflowDispatchPrNumber ?? 1437) } }
                : eventName === "workflow_run"
                    ? {
                        workflow_run: {
                            name: "Code QA Roo Code",
                            event: "pull_request",
                            pull_requests: options.workflowRunAssociated === false
                                ? []
                                : (options.workflowRunPrNumbers ?? [1437]).map((number) => ({ number })),
                            head_repository: options.workflowRunMissing === "repository"
                                ? null
                                : { owner: { login: options.fork ? "contributor" : "Zoo-Code-Org" } },
                            head_branch: options.workflowRunMissing === "branch"
                                ? null
                                : (options.workflowRunHeadBranch ?? "feature/test"),
                            head_sha: options.workflowRunMissing === "sha" ? null : SHA,
                            id: 123456,
                        },
                    }
                    : {
                        action: "ready_for_review",
                        pull_request: pullRequestPayload,
                    };
}
/** Runs pending microtask turns so a started script reaches its next await suspension point. */
async function flushMicrotasks(turns = 50) {
    for (let index = 0; index < turns; index++) {
        await Promise.resolve();
    }
}
/** Builds the reconcile job's GitHub API doubles without starting the embedded script. */
function buildReconcileHarness(options = {}) {
    const eventName = options.eventName ?? "pull_request_target";
    const pr = buildHarnessPr(options);
    const requiredContexts = options.requiredContexts ?? ["tests"];
    const requiredRuns = (options.omitRequiredRuns ? [] : requiredContexts)
        .filter((name) => name !== "Zoo Code / reconcile PR review state")
        .map((name, index) => ({
        id: index + 1,
        name,
        status: options.requiredStatus ?? "completed",
        conclusion: (options.requiredStatus ?? "completed") === "completed"
            ? (options.requiredConclusion ?? "success")
            : null,
        started_at: "2026-08-29T15:00:00Z",
        completed_at: (options.requiredStatus ?? "completed") === "completed" ? "2026-08-29T15:01:00Z" : null,
        app: { id: options.requiredRunAppId ?? 15368, slug: "github-actions" },
    }));
    const checkRuns = [
        ...requiredRuns,
        ...(options.additionalCheckRuns ?? []).map((run) => ({
            id: run.id,
            name: run.name,
            status: run.status,
            conclusion: run.conclusion,
            started_at: "2026-08-29T14:00:00Z",
            completed_at: run.status === "completed" ? "2026-08-29T14:01:00Z" : null,
            app: { id: run.appId, slug: "test-app" },
        })),
        ...(options.includeFailedCodecov
            ? [
                {
                    id: 100,
                    name: "codecov/patch",
                    status: "completed",
                    conclusion: "failure",
                    started_at: "2026-08-29T15:00:00Z",
                    completed_at: "2026-08-29T15:01:00Z",
                    app: { id: 254, slug: "codecov" },
                },
            ]
            : []),
    ];
    const reviews = (options.reviews ?? []).map((review, index) => ({
        id: review.id ?? index + 1,
        state: review.state,
        commit_id: review.commitId ?? SHA,
        submitted_at: new Date(review.submittedAt).toISOString(),
        user: review.ghost ? null : { login: review.login, type: review.type },
    }));
    const existingComments = [
        ...(options.existingGuide || options.existingGuideHead || options.existingGuidePendingHead
            ? [
                {
                    id: 10,
                    user: { login: "github-actions[bot]" },
                    body: "<!-- zoo-code-pr-review-process -->\n**Current step:** Waiting" +
                        (options.existingGuideHead
                            ? `\n<!-- coderabbit-review-label:${options.existingGuideHead} -->`
                            : options.existingGuidePendingHead
                                ? `\n<!-- coderabbit-review-label:${options.existingGuidePendingHead}:pending -->`
                                : ""),
                },
            ]
            : []),
    ];
    const remoteLabels = options.sharedState?.labels ?? new Set(pr.labels.map((label) => label.name));
    let addLabelsFailedOnce = false;
    const addLabels = vi.fn(async (args) => {
        if (options.addLabelsFailOnceName &&
            args.labels.includes(options.addLabelsFailOnceName) &&
            !addLabelsFailedOnce) {
            addLabelsFailedOnce = true;
            throw Object.assign(new Error("Add label failed once"), { status: 500 });
        }
        if (options.addLabelsStatus) {
            throw Object.assign(new Error("Add labels failed"), { status: options.addLabelsStatus });
        }
        for (const label of args.labels)
            remoteLabels.add(label);
    });
    let removeLabelFailedOnce = false;
    const removeLabel = vi.fn(async (args) => {
        if (options.removeLabelFailOnceName === args.name && !removeLabelFailedOnce) {
            removeLabelFailedOnce = true;
            throw Object.assign(new Error("Remove label failed once"), { status: 500 });
        }
        if (options.removeLabelStatus) {
            throw Object.assign(new Error("Remove label failed"), { status: options.removeLabelStatus });
        }
        remoteLabels.delete(args.name);
    });
    const createComment = vi.fn(async (args) => {
        if (options.createCommentErrorStatus) {
            throw Object.assign(new Error("Create comment failed"), { status: options.createCommentErrorStatus });
        }
        if (options.sharedState) {
            options.sharedState.guide.body = args.body;
        }
        return { data: { id: 11, user: { login: "github-actions[bot]" }, body: args.body } };
    });
    const updateComment = vi.fn(async (args) => {
        if (options.updateCommentErrorStatus) {
            throw Object.assign(new Error("Update comment failed"), { status: options.updateCommentErrorStatus });
        }
        if (options.sharedState) {
            options.sharedState.guide.body = args.body;
        }
        return { data: { id: args.comment_id, user: { login: "github-actions[bot]" }, body: args.body } };
    });
    const listComments = vi.fn(async () => {
        if (options.listCommentsErrorStatus) {
            throw Object.assign(new Error("List comments failed"), { status: options.listCommentsErrorStatus });
        }
        if (options.sharedState) {
            return options.sharedState.guide.body
                ? [{ id: 10, user: { login: "github-actions[bot]" }, body: options.sharedState.guide.body }]
                : [];
        }
        return existingComments;
    });
    const listEventsForTimeline = vi.fn(async () => {
        if (options.timelineErrorStatus) {
            throw Object.assign(new Error("List timeline events failed"), { status: options.timelineErrorStatus });
        }
        return (options.timelineEvents ?? []).map((event, index) => ({
            id: index + 1,
            event: event.event,
            created_at: new Date(event.createdAt ?? REVIEWED_AT).toISOString(),
            actor: event.actor ? { login: event.actor } : undefined,
            requested_reviewer: event.requestedReviewer ? { login: event.requestedReviewer } : undefined,
            requested_team: event.requestedTeam ? { slug: event.requestedTeam } : undefined,
        }));
    });
    const createCommitStatus = vi.fn(async (args) => {
        if (options.createCommitStatusErrorStatus) {
            throw Object.assign(new Error("Commit status failed"), {
                status: options.createCommitStatusErrorStatus,
            });
        }
        if (options.sharedState) {
            options.sharedState.gate.status = { state: args.state, description: args.description };
        }
        return { data: args };
    });
    const createLabel = vi.fn(async (_args) => {
        if (options.createLabelStatus) {
            throw Object.assign(new Error("Create label failed"), {
                status: options.createLabelStatus,
                response: { data: { errors: options.createLabelErrors ?? [] } },
            });
        }
    });
    const setFailed = vi.fn();
    const permissionFor = vi.fn(async ({ username }) => {
        const perUserStatus = options.permissionErrors?.[username] ?? options.permissionErrors?.[username.toLowerCase()];
        if (perUserStatus) {
            throw Object.assign(new Error("Permission lookup failed"), { status: perUserStatus });
        }
        if (options.permissionErrorStatus) {
            throw Object.assign(new Error("Permission lookup failed"), { status: options.permissionErrorStatus });
        }
        const permission = options.permissions?.[username];
        if (!permission)
            throw Object.assign(new Error("Not Found"), { status: 404 });
        return { data: { permission } };
    });
    const listPullRequests = createListPullRequests(options, eventName, pr);
    let pullRequestGetIndex = 0;
    const getPullRequest = vi.fn(async () => {
        const index = pullRequestGetIndex++;
        if (options.pullsGetError && index >= options.pullsGetError.fromCall) {
            throw Object.assign(new Error("Pull request read failed"), { status: options.pullsGetError.status });
        }
        const mergeability = options.mergeabilitySequence?.[index];
        const headSha = options.headShaSequence?.[index];
        let data = pr;
        if (mergeability) {
            data = { ...data, mergeable: mergeability.mergeable, mergeable_state: mergeability.mergeableState };
        }
        if (headSha) {
            data = { ...data, head: { ...data.head, sha: headSha } };
        }
        return { data };
    });
    const github = {
        paginate: vi.fn(async (target, args) => {
            if (typeof target === "string") {
                if (options.branchRulesFail)
                    throw new Error("rules unavailable");
                return [
                    {
                        type: "required_status_checks",
                        parameters: {
                            required_status_checks: requiredContexts.map((context) => ({
                                context,
                                integration_id: options.requiredIntegrationId === undefined ? 15368 : options.requiredIntegrationId,
                            })),
                        },
                    },
                ];
            }
            if (typeof target !== "function")
                throw new Error("Unexpected paginate target");
            return target(args);
        }),
        rest: {
            pulls: {
                get: getPullRequest,
                list: listPullRequests,
                listReviews: vi.fn(async () => reviews),
            },
            issues: {
                get: vi.fn(async () => ({ data: { labels: [...remoteLabels].map((name) => ({ name })) } })),
                listLabelsForRepo: vi.fn(async () => {
                    if (options.labelLookupStatus) {
                        throw Object.assign(new Error("List labels failed"), { status: options.labelLookupStatus });
                    }
                    // The four label definitions from the workflow script, present by default.
                    const defaultLabels = [
                        "awaiting-coderabbit",
                        "awaiting-ready",
                        "awaiting-maintainer",
                        "coderabbit-review-active",
                    ];
                    return (options.existingRepoLabels ?? defaultLabels).map((name) => ({ name }));
                }),
                createLabel,
                removeLabel,
                addLabels,
                listComments,
                listEventsForTimeline,
                createComment,
                updateComment,
            },
            checks: {
                listForRef: vi.fn(async () => checkRuns),
            },
            repos: {
                createCommitStatus,
                listCommitStatusesForRef: vi.fn(async () => (options.commitStatuses ?? []).map((status, index) => ({
                    id: status.id ?? index + 1,
                    context: status.context,
                    state: status.state,
                    created_at: "2026-08-29T15:00:00Z",
                    updated_at: "2026-08-29T15:01:00Z",
                }))),
                getCombinedStatusForRef: vi.fn(async () => {
                    if (options.gateStatusLookupErrorStatus) {
                        throw Object.assign(new Error("Gate status lookup failed"), {
                            status: options.gateStatusLookupErrorStatus,
                        });
                    }
                    return {
                        data: {
                            statuses: (options.gateStatuses ?? []).map((status, index) => ({
                                id: status.id ?? index + 1,
                                context: status.context,
                                state: status.state,
                                description: status.description,
                                target_url: status.targetUrl,
                            })),
                        },
                    };
                }),
                getCollaboratorPermissionLevel: permissionFor,
            },
        },
    };
    const payload = buildEventPayload(eventName, options);
    const context = {
        eventName,
        repo: { owner: "Zoo-Code-Org", repo: "Zoo-Code" },
        runId: 123456,
        serverUrl: "https://github.com",
        payload,
        runNumber: options.runNumber ?? 1,
    };
    const core = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed,
    };
    // The reconcile job runs one matrix shard per PR and receives the target
    // through the job's PR_NUMBER env mapping, plus the job's concurrency group
    // through CONCURRENCY_GROUP.
    const previousEnv = {
        prNumber: process.env.PR_NUMBER,
        group: process.env.CONCURRENCY_GROUP,
        mergeabilityRetryDelayMs: process.env.MERGEABILITY_RETRY_DELAY_MS,
    };
    process.env.PR_NUMBER = String(pr.number);
    process.env.CONCURRENCY_GROUP = `label-pr-review-state-reconcile-${pr.number}`;
    // The workflow waits 5s between mergeability retries in production; tests
    // override the delay so the retries run without real waits.
    if (options.productionMergeabilityDelay) {
        delete process.env.MERGEABILITY_RETRY_DELAY_MS;
    }
    else {
        process.env.MERGEABILITY_RETRY_DELAY_MS = String(options.mergeabilityRetryDelayMs ?? 0);
    }
    const execute = () => new AsyncFunction("github", "context", "core", workflowScript)(github, context, core);
    const restoreEnv = () => {
        for (const [key, value] of [
            ["PR_NUMBER", previousEnv.prNumber],
            ["CONCURRENCY_GROUP", previousEnv.group],
            ["MERGEABILITY_RETRY_DELAY_MS", previousEnv.mergeabilityRetryDelayMs],
        ]) {
            if (value === undefined) {
                delete process.env[key];
            }
            else {
                process.env[key] = value;
            }
        }
    };
    return {
        execute,
        restoreEnv,
        addLabels,
        removeLabel,
        createComment,
        updateComment,
        listComments,
        listEventsForTimeline,
        createCommitStatus,
        createLabel,
        listLabelsForRepo: github.rest.issues.listLabelsForRepo,
        setFailed,
        info: core.info,
        warning: core.warning,
        getPullRequest,
        listPullRequests: github.rest.pulls.list,
        listCommitStatusesForRef: github.rest.repos.listCommitStatusesForRef,
        permissionFor,
    };
}
/** Executes the reconcile job's embedded script against deterministic GitHub API doubles. */
async function runWorkflow(options = {}) {
    const { execute, restoreEnv, ...result } = buildReconcileHarness(options);
    try {
        await execute();
    }
    finally {
        restoreEnv();
    }
    return result;
}
/** Executes the resolve job's embedded script against deterministic GitHub API doubles. */
async function runResolve(options = {}) {
    const eventName = options.eventName ?? "pull_request_target";
    const pr = buildHarnessPr(options);
    const listPullRequests = createListPullRequests(options, eventName, pr);
    const getPullRequest = vi.fn(async () => ({ data: pr }));
    const github = {
        paginate: vi.fn(async (target, args) => {
            if (typeof target !== "function")
                throw new Error("Unexpected paginate target");
            return target(args);
        }),
        rest: {
            pulls: {
                get: getPullRequest,
                list: listPullRequests,
            },
        },
    };
    const payload = buildEventPayload(eventName, options);
    const context = {
        eventName,
        repo: { owner: "Zoo-Code-Org", repo: "Zoo-Code" },
        payload,
        runNumber: options.runNumber ?? 1,
    };
    const setOutput = vi.fn();
    const core = {
        info: vi.fn(),
        debug: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        setFailed: vi.fn(),
        setOutput,
    };
    const previousGroup = process.env.CONCURRENCY_GROUP;
    process.env.CONCURRENCY_GROUP = `label-pr-review-state-${pr.number}`;
    try {
        await new AsyncFunction("github", "context", "core", resolveScript)(github, context, core);
    }
    finally {
        if (previousGroup === undefined) {
            delete process.env.CONCURRENCY_GROUP;
        }
        else {
            process.env.CONCURRENCY_GROUP = previousGroup;
        }
    }
    const prNumbersOutput = setOutput.mock.calls.find(([name]) => name === "pr_numbers")?.[1];
    return {
        setOutput,
        listPullRequests,
        getPullRequest,
        info: core.info,
        prNumbers: () => (prNumbersOutput !== undefined ? JSON.parse(prNumbersOutput) : undefined),
    };
}
/** Returns the most recently created or updated managed guidance comment body. */
function latestGuide(result) {
    const created = result.createComment.mock.calls.at(-1)?.[0];
    const updated = result.updateComment.mock.calls.at(-1)?.[0];
    return updated?.body ?? created?.body ?? "";
}
/** Returns the latest advisory gate commit-status payload. */
function latestGateStatus(result) {
    return result.createCommitStatus.mock.calls.at(-1)?.[0];
}
describe("PR review-state workflow", () => {
    it("uses supported CodeRabbit access and review controls", () => {
        expect(codeRabbitConfig.chat.allow_non_org_members).toBe(true);
        expect(codeRabbitConfig.reviews.pre_merge_checks.override_requested_reviewers_only).toBe(true);
        expect(codeRabbitConfig.reviews.auto_review.auto_pause_after_reviewed_commits).toBe(0);
        expect(codeRabbitConfig.reviews.auto_review.labels).toEqual(["coderabbit-review-active"]);
    });
    it("keeps privileged event handling metadata-only and least-privilege", () => {
        expect(workflow.permissions).toEqual({
            "pull-requests": "write",
            issues: "write",
            checks: "read",
            statuses: "write",
        });
        expect(JSON.stringify(workflow.jobs.reconcile.steps)).not.toMatch(/actions\/checkout|\bpnpm\b|\bnpm\b/);
        expect(workflowScript).not.toContain("@coderabbitai");
    });
    it("ignores events for closed pull requests", async () => {
        const result = await runWorkflow({ prState: "closed" });
        expect(result.addLabels).not.toHaveBeenCalled();
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.createComment).not.toHaveBeenCalled();
        expect(result.updateComment).not.toHaveBeenCalled();
        expect(result.createCommitStatus).not.toHaveBeenCalled();
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    it("keeps fork review events read-only", async () => {
        const result = await runWorkflow({ eventName: "pull_request_review", fork: true });
        expect(result.addLabels).not.toHaveBeenCalled();
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.createComment).not.toHaveBeenCalled();
        expect(result.updateComment).not.toHaveBeenCalled();
        expect(result.createCommitStatus).not.toHaveBeenCalled();
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    it("reconciles same-repository review events", async () => {
        const result = await runWorkflow({ eventName: "pull_request_review" });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.createCommitStatus).toHaveBeenCalled();
    });
    it("reconciles CodeRabbit status comments with the canonical bot identity", async () => {
        expect(workflow.on.issue_comment.types).toEqual(["created", "edited"]);
        expect(workflow.jobs.reconcile.if).toContain("github.event.comment.user.login == 'coderabbitai[bot]'");
        const result = await runWorkflow({
            eventName: "issue_comment",
            fork: true,
            labels: ["awaiting-maintainer", "coderabbit-review-active"],
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "CHANGES_REQUESTED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.getPullRequest).toHaveBeenCalledTimes(1);
        expect(result.listPullRequests).not.toHaveBeenCalled();
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    it("ignores contributor comments before privileged reconciliation", async () => {
        const result = await runWorkflow({
            eventName: "issue_comment",
            issueCommentActor: "outside-contributor",
            fork: true,
            labels: ["awaiting-maintainer"],
        });
        expect(result.getPullRequest).not.toHaveBeenCalled();
        expect(result.listPullRequests).not.toHaveBeenCalled();
        expect(result.addLabels).not.toHaveBeenCalled();
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.createComment).not.toHaveBeenCalled();
        expect(result.createCommitStatus).not.toHaveBeenCalled();
    });
    it("reconciles fork PRs from pull_request_target", async () => {
        const result = await runWorkflow({ eventName: "pull_request_target", fork: true });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.createCommitStatus).toHaveBeenCalled();
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    it("adds the conflict flag for fork PRs from pull_request_target", async () => {
        const result = await runWorkflow({ eventName: "pull_request_target", fork: true, conflict: true });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    it("removes the conflict flag for fork PRs from pull_request_target", async () => {
        const result = await runWorkflow({
            eventName: "pull_request_target",
            fork: true,
            conflict: false,
            labels: ["has-conflicts"],
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "has-conflicts" }));
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    it("creates missing workflow labels", async () => {
        const result = await runWorkflow({ existingRepoLabels: [] });
        expect(result.listLabelsForRepo).toHaveBeenCalledTimes(1);
        expect(result.createLabel).toHaveBeenCalledTimes(5);
        const communityApproved = result.createLabel.mock.calls
            .map(([args]) => args)
            .find((label) => label.name === "community-approved");
        expect(communityApproved).toBeDefined();
        expect(communityApproved?.description.length).toBeLessThanOrEqual(100);
    });
    it("fails closed when a managed label cannot be created", async () => {
        await expect(runWorkflow({ existingRepoLabels: [], createLabelStatus: 500 })).rejects.toThrow("Create label failed");
    });
    it("propagates label listing failures", async () => {
        await expect(runWorkflow({ labelLookupStatus: 500 })).rejects.toThrow("List labels failed");
    });
    it("does not start automatic review for drafts", async () => {
        const result = await runWorkflow({ draft: true });
        expect(result.addLabels).not.toHaveBeenCalled();
        expect(latestGuide(result)).toContain("Mark the PR ready");
        expect(latestGuide(result)).toContain("Review-state labels are managed by this workflow");
    });
    it("routes zoomote-authored PRs directly to maintainer review", async () => {
        const result = await runWorkflow({
            prAuthor: { login: "zoomote[bot]", type: "Bot" },
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.state).toBe("success");
        expect(latestGateStatus(result)?.description).toContain("Awaiting fresh human maintainer");
        expect(result.info).toHaveBeenCalledWith(expect.stringContaining("coderabbit=optional"));
    });
    it("does not start CodeRabbit for draft zoomote-authored PRs", async () => {
        const result = await runWorkflow({
            draft: true,
            prAuthor: { login: "zoomote[bot]", type: "Bot" },
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGuide(result)).toContain("Mark the PR ready");
    });
    it("does not start CodeRabbit for zoomote-authored PRs while required CI fails", async () => {
        const result = await runWorkflow({
            prAuthor: { login: "zoomote[bot]", type: "Bot" },
            requiredConclusion: "failure",
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("Fix the failing required CI checks");
    });
    it("routes other bot-authored PRs directly to maintainer review", async () => {
        const result = await runWorkflow({
            prAuthor: { login: "dependabot[bot]", type: "Bot" },
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.state).toBe("success");
        expect(latestGateStatus(result)?.description).toContain("Awaiting fresh human maintainer");
        expect(result.info).toHaveBeenCalledWith(expect.stringContaining("coderabbit=optional"));
    });
    it("completes other bot-authored PR review after human maintainer approval", async () => {
        const result = await runWorkflow({
            prAuthor: { login: "dependabot[bot]", type: "Bot" },
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(latestGateStatus(result)?.state).toBe("success");
    });
    it("completes zoomote-authored release review after human maintainer approval", async () => {
        const result = await runWorkflow({
            prAuthor: { login: "zoomote[bot]", type: "Bot" },
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(latestGateStatus(result)?.state).toBe("success");
        expect(latestGateStatus(result)?.description).toContain("The required review sequence passed");
    });
    it("honors manually requested CodeRabbit changes on bot-authored PRs", async () => {
        const result = await runWorkflow({
            prAuthor: { login: "dependabot[bot]", type: "Bot" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "CHANGES_REQUESTED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        expect(latestGateStatus(result)?.state).toBe("pending");
    });
    it("removes the CodeRabbit label while required CI is pending", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            requiredStatus: "in_progress",
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("does not start CodeRabbit when required CI fails", async () => {
        const result = await runWorkflow({ requiredConclusion: "failure" });
        expect(result.addLabels).not.toHaveBeenCalled();
        expect(latestGateStatus(result)?.description).toContain("Fix the failing required CI checks");
    });
    it("starts CodeRabbit automatically after required CI passes", async () => {
        const result = await runWorkflow();
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
        expect(latestGuide(result)).toContain(`coderabbit-review-label:${SHA}`);
        expect(latestGuide(result)).toContain("a maintainer must restart it");
    });
    it("invalidates the gate before fallible metadata updates", async () => {
        const result = await runWorkflow({ addLabelsStatus: 500 });
        expect(result.setFailed).toHaveBeenCalled();
        expect(latestGateStatus(result)?.state).toBe("pending");
        expect(result.createCommitStatus.mock.invocationCallOrder[0]).toBeLessThan(result.addLabels.mock.invocationCallOrder[0]);
        expect(result.createComment.mock.invocationCallOrder[0]).toBeLessThan(result.addLabels.mock.invocationCallOrder[0]);
    });
    it("recycles a CodeRabbit label left over from an older head", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            existingGuideHead: OLD_SHA,
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it.each(["awaiting-ready", "awaiting-maintainer"])("removes stale %s state", async (staleLabel) => {
        const result = await runWorkflow({ labels: [staleLabel] });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: staleLabel }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
    });
    it("removes stale awaiting-coderabbit after CodeRabbit approval", async () => {
        const result = await runWorkflow({
            labels: ["awaiting-coderabbit"],
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-coderabbit" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
    });
    it("retries a CodeRabbit label recycle left in the pending state", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            existingGuidePendingHead: SHA,
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGuide(result)).toContain(`coderabbit-review-label:${SHA} -->`);
        expect(latestGuide(result)).not.toContain(":pending");
    });
    it("recovers a recycled CodeRabbit activation label after one failed add", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            existingGuideHead: OLD_SHA,
            addLabelsFailOnceName: "coderabbit-review-active",
        });
        expect(result.addLabels.mock.calls.filter(([args]) => args.labels.includes("coderabbit-review-active"))).toHaveLength(2);
        expect(result.setFailed).not.toHaveBeenCalled();
        expect(latestGuide(result)).toContain(`coderabbit-review-label:${SHA} -->`);
        expect(latestGuide(result)).not.toContain(":pending");
    });
    it("fails closed when a recycled CodeRabbit activation label cannot be restored", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            existingGuideHead: OLD_SHA,
            addLabelsStatus: 500,
        });
        expect(result.addLabels.mock.calls.filter(([args]) => args.labels.includes("coderabbit-review-active"))).toHaveLength(2);
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Add labels failed"));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(latestGuide(result)).toContain(`coderabbit-review-label:${SHA}:pending -->`);
    });
    it("tolerates an already-removed CodeRabbit label while recycling", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            existingGuideHead: OLD_SHA,
            removeLabelStatus: 404,
        });
        expect(result.setFailed).not.toHaveBeenCalled();
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("keeps a CodeRabbit label already bound to the current head", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            existingGuideHead: SHA,
        });
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("ignores a failed optional Codecov check", async () => {
        const result = await runWorkflow({ includeFailedCodecov: true });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("uses the latest run for the required integration", async () => {
        const result = await runWorkflow({
            additionalCheckRuns: [{ id: 0, name: "tests", status: "completed", conclusion: "failure", appId: 15368 }],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("ignores a newer same-name run from another integration", async () => {
        const result = await runWorkflow({
            additionalCheckRuns: [{ id: 100, name: "tests", status: "completed", conclusion: "failure", appId: 999 }],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("allows an empty required-check ruleset", async () => {
        const result = await runWorkflow({ requiredContexts: [] });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("does not treat unknown mergeability as a conflict", async () => {
        const result = await runWorkflow({ mergeable: null, mergeableState: "unknown" });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
    });
    // Regression: GitHub transiently reports mergeable: null / "unknown" after
    // each push while it recomputes mergeability. With CI passing, the final
    // reconcile must keep an existing has-conflicts label instead of stripping
    // it with the other state labels — the label previously flapped off until
    // a later run restored it. Each operand of the unknown check counts alone.
    it.each([
        { mergeable: null, mergeableState: "unknown" },
        { mergeable: null, mergeableState: "clean" },
        { mergeable: true, mergeableState: "unknown" },
    ])("keeps has-conflicts while mergeability is unknown ($mergeable, $mergeableState) and required CI passes (#2045)", async ({ mergeable, mergeableState }) => {
        const result = await runWorkflow({ mergeable, mergeableState, labels: ["has-conflicts"] });
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "has-conflicts" }));
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("strips has-conflicts when mergeability is known clean and required CI passes", async () => {
        const result = await runWorkflow({ labels: ["has-conflicts"] });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "has-conflicts" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("changes no state label while mergeability is unknown and required CI is missing (#2025, #2089)", async () => {
        // A conflicting PR gets no merge-ref CI run, so its required checks are
        // missing. Unknown mergeability must not read that as a reason to change
        // any state label: has-conflicts stays, and so does every other state
        // label until a later run reads a known mergeability value.
        const result = await runWorkflow({
            eventName: "push",
            mergeable: null,
            mergeableState: "unknown",
            labels: ["has-conflicts", "awaiting-author"],
            omitRequiredRuns: true,
        });
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("changes no state label while mergeability is unknown and required CI has failed (#2025, #2089)", async () => {
        const result = await runWorkflow({
            mergeable: null,
            mergeableState: "unknown",
            labels: ["has-conflicts", "awaiting-author"],
            requiredConclusion: "failure",
        });
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(latestGateStatus(result)?.description).toContain("failing required CI checks");
    });
    it("adds no state label while mergeability is unknown and required CI is missing (#2025, #2089)", async () => {
        const result = await runWorkflow({
            mergeable: null,
            mergeableState: "unknown",
            labels: ["awaiting-author"],
            omitRequiredRuns: true,
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("strips has-conflicts when mergeability is known clean and required CI is missing (#2025)", async () => {
        const result = await runWorkflow({
            labels: ["has-conflicts"],
            omitRequiredRuns: true,
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "has-conflicts" }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("labels has-conflicts when mergeability is known dirty even with required CI missing (#2025)", async () => {
        const result = await runWorkflow({
            conflict: true,
            omitRequiredRuns: true,
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        expect(latestGateStatus(result)?.description).toContain("merge conflicts");
    });
    it("uses a legacy commit status for an unpinned required context", async () => {
        const result = await runWorkflow({
            requiredIntegrationId: null,
            omitRequiredRuns: true,
            commitStatuses: [{ context: "tests", state: "success" }],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("uses only the latest legacy status for a required context", async () => {
        const result = await runWorkflow({
            requiredIntegrationId: null,
            omitRequiredRuns: true,
            commitStatuses: [
                { id: 1, context: "tests", state: "failure" },
                { id: 2, context: "tests", state: "success" },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("blocks an unpinned context when its check passes but its status fails", async () => {
        const result = await runWorkflow({
            requiredIntegrationId: null,
            commitStatuses: [{ context: "tests", state: "failure" }],
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("failing required CI checks");
    });
    it("keeps an unpinned context pending when its check passes but its status is pending", async () => {
        const result = await runWorkflow({
            requiredIntegrationId: null,
            commitStatuses: [{ context: "tests", state: "pending" }],
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("reports failure when an unpinned check is pending but its status failed", async () => {
        const result = await runWorkflow({
            requiredIntegrationId: null,
            requiredStatus: "in_progress",
            commitStatuses: [{ context: "tests", state: "failure" }],
        });
        expect(latestGateStatus(result)?.description).toContain("failing required CI checks");
    });
    it("reports failure when an unpinned check failed but its status is pending", async () => {
        const result = await runWorkflow({
            requiredIntegrationId: null,
            requiredConclusion: "failure",
            commitStatuses: [{ context: "tests", state: "pending" }],
        });
        expect(latestGateStatus(result)?.description).toContain("failing required CI checks");
    });
    it("does not use a legacy status for an integration-pinned check", async () => {
        const result = await runWorkflow({
            requiredRunAppId: 999,
            commitStatuses: [{ context: "tests", state: "success" }],
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.listCommitStatusesForRef).not.toHaveBeenCalled();
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("keeps an external same-name review gate pending when it has not reported", async () => {
        const result = await runWorkflow({
            requiredContexts: ["PR review gate"],
            requiredIntegrationId: 15368,
            omitRequiredRuns: true,
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("keeps an external same-name review gate blocked when it fails", async () => {
        const result = await runWorkflow({
            requiredContexts: ["PR review gate"],
            requiredIntegrationId: 15368,
            requiredRunAppId: 15368,
            requiredConclusion: "failure",
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("failing required CI checks");
    });
    it("keeps another workflow's reconcile check pending when it has not reported", async () => {
        const result = await runWorkflow({
            requiredContexts: ["reconcile"],
            requiredIntegrationId: 15368,
            omitRequiredRuns: true,
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("keeps another workflow's reconcile check blocked when it fails", async () => {
        const result = await runWorkflow({
            requiredContexts: ["reconcile"],
            requiredIntegrationId: 15368,
            requiredRunAppId: 15368,
            requiredConclusion: "failure",
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("failing required CI checks");
    });
    it("keeps the gate pending when a required check has not reported", async () => {
        const result = await runWorkflow({ omitRequiredRuns: true });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("removes CodeRabbit activation when the PR has conflicts", async () => {
        const result = await runWorkflow({
            conflict: true,
            labels: ["coderabbit-review-active"],
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
    });
    it("clears awaiting-maintainer when a main push introduces conflicts", async () => {
        const resolution = await runResolve({ eventName: "push" });
        const result = await runWorkflow({
            eventName: "push",
            conflict: true,
            labels: ["awaiting-maintainer"],
        });
        expect(workflow.on.push.branches).toContain("main");
        expect(resolution.listPullRequests).toHaveBeenCalledWith(expect.objectContaining({ state: "open" }));
        expect(resolution.prNumbers()).toEqual([1437]);
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        // A conflicted PR always owes the author action (issue #2089): the turn
        // label lands on awaiting-author, never back on the maintainer queue.
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
    });
    it("preserves awaiting-maintainer when adding the has-conflicts flag fails (#2089)", async () => {
        const result = await runWorkflow({
            conflict: true,
            labels: ["awaiting-maintainer"],
            addLabelsFailOnceName: "has-conflicts",
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Could not reconcile has-conflicts label"));
    });
    it("reports a 404 when adding the has-conflicts flag", async () => {
        const result = await runWorkflow({ conflict: true, addLabelsStatus: 404 });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Could not reconcile has-conflicts label"));
    });
    it("rechecks mergeability before tagging a PR awaiting maintainer", async () => {
        const result = await runWorkflow({
            eventName: "push",
            labels: ["awaiting-maintainer"],
            // The first read is known-clean, so no retry runs; the maintainer-handoff
            // recheck then catches the fresh dirty read before tagging.
            mergeabilitySequence: [
                { mergeable: true, mergeableState: "clean" },
                { mergeable: false, mergeableState: "dirty" },
            ],
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        // The recheck-routed conflict branch also forces awaiting-author (#2089).
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
    });
    // Issue #2089: the first read reports unknown, one retry reads dirty, and the
    // run must not change any state label because of the unknown read itself.
    it("retries an unknown mergeability read and handles the dirty retry normally (#2089)", async () => {
        const result = await runWorkflow({
            eventName: "push",
            labels: ["awaiting-maintainer"],
            mergeabilitySequence: [
                { mergeable: null, mergeableState: "unknown" },
                { mergeable: false, mergeableState: "dirty" },
            ],
        });
        expect(result.getPullRequest).toHaveBeenCalledTimes(2);
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
    });
    // Issue #2089: unknown on the first read and on every retry means the run
    // changes no state label at all.
    it("changes no state label when mergeability stays unknown across all retries (#2089)", async () => {
        const result = await runWorkflow({
            eventName: "push",
            labels: ["has-conflicts", "awaiting-author"],
            mergeable: null,
            mergeableState: "unknown",
        });
        expect(result.getPullRequest).toHaveBeenCalledTimes(4);
        expect(result.removeLabel).not.toHaveBeenCalled();
        for (const label of [
            "awaiting-author",
            "awaiting-coderabbit",
            "awaiting-ready",
            "awaiting-maintainer",
            "has-conflicts",
        ]) {
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: [label] }));
        }
    });
    // Issue #2089 steps 3-4: the conflict flag is independent of the turn
    // labels, and a conflicted PR always owes the author action. A known dirty
    // read therefore sets has-conflicts and awaiting-author together. The
    // shared-state harness carries run 1's actual writes into run 2, which
    // then rewrites neither label.
    it("carries awaiting-author and has-conflicts together, stable across consecutive runs (#2089)", async () => {
        const sharedState = {
            labels: new Set(["awaiting-maintainer"]),
            guide: { body: null },
            gate: { status: null },
        };
        const first = await runWorkflow({
            sharedState,
            conflict: true,
            labels: ["awaiting-maintainer"],
        });
        expect(first.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
        expect(first.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        expect(first.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        // Run 2 starts from run 1's real label state, not a hand-written copy.
        expect([...sharedState.labels].sort()).toEqual(["awaiting-author", "has-conflicts"]);
        const second = await runWorkflow({
            sharedState,
            conflict: true,
            labels: [...sharedState.labels],
        });
        expect(second.addLabels).not.toHaveBeenCalled();
        expect(second.removeLabel).not.toHaveBeenCalled();
        expect(second.setFailed).not.toHaveBeenCalled();
    });
    // Issue #2089: a 404 on the flag removal means the label vanished between
    // the read and the write. The removal goal is already met, so the run
    // tolerates the 404 and keeps reconciling instead of failing closed.
    it("tolerates a 404 when removing the has-conflicts flag on a known clean read (#2089)", async () => {
        const result = await runWorkflow({
            labels: ["has-conflicts"],
            removeLabelStatus: 404,
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "has-conflicts" }));
        expect(result.setFailed).not.toHaveBeenCalled();
        // The turn-label reconcile still runs after the tolerated removal.
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
    });
    // Issue #2089: the conflict-flag reconcile must honor the fork read-only
    // guard in both directions. A dirty read wants to add the flag. A clean
    // read with the flag present wants to remove it. The guard returns early;
    // it is not a failure, so the run writes nothing and still succeeds.
    it.each([
        { name: "known dirty read with the flag absent", options: { conflict: true } },
        { name: "known clean read with the flag present", options: { labels: ["has-conflicts"] } },
    ])("skips the has-conflicts reconcile for a fork PR on a read-only run: $name (#2089)", async ({ options }) => {
        const result = await runWorkflow({
            ...options,
            eventName: "pull_request_review",
            fork: true,
        });
        expect(result.addLabels).not.toHaveBeenCalled();
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    // Issue #2089 step 3: a known read that is not dirty removes the conflict
    // flag on its own; the turn label keeps reconciling independently of it.
    it("removes the has-conflicts flag on a known clean read without touching the turn label (#2089)", async () => {
        const result = await runWorkflow({
            labels: ["has-conflicts", "awaiting-maintainer"],
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "has-conflicts" }));
        // awaiting-maintainer was already present and stays: the flag removal
        // neither re-adds nor strips the turn label.
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    // Issue #2091: a failed mergeability retry adds no mergeability answer, so
    // the run keeps every state label exactly like the still-unknown path,
    // while gate invalidation and failure reporting still happen.
    it("keeps state labels when the mergeability retry read fails (#2091)", async () => {
        const result = await runWorkflow({
            eventName: "push",
            labels: ["awaiting-author", "has-conflicts", "community-approved"],
            mergeabilitySequence: [{ mergeable: null, mergeableState: "unknown" }],
            pullsGetError: { fromCall: 1, status: 503 },
        });
        // The shard read plus one failed retry; the 503 stops further retries.
        expect(result.getPullRequest).toHaveBeenCalledTimes(2);
        // No label mutation at all: exclusive state labels and the advisory
        // community signal survive the failed retry.
        expect(result.removeLabel).not.toHaveBeenCalled();
        expect(result.addLabels).not.toHaveBeenCalled();
        // Gate invalidation is retained.
        expect(result.createCommitStatus).toHaveBeenCalledTimes(1);
        expect(result.createCommitStatus.mock.calls[0][0]).toMatchObject({
            state: "pending",
            context: "Zoo Code / PR review gate",
        });
        // Failure reporting is retained.
        expect(result.setFailed).toHaveBeenCalledTimes(1);
        expect(result.setFailed.mock.calls[0][0]).toMatch(/#1437/);
        expect(result.setFailed.mock.calls[0][0]).toMatch(/503/);
    });
    // Issue #2091: the retry read must stay gated behind the full production
    // wait. A controlled fake timer holds the sleep pending, so the test can
    // prove no retry request leaves before 5000 ms elapse. Removing the await
    // on the sleep alone fails here: the retry read runs while the timer is
    // still pending, and deleting the sleep leaves no timer at all.
    it("waits the full five second default before retrying an unknown mergeability read (#2091)", async () => {
        const harness = buildReconcileHarness({
            eventName: "push",
            labels: ["awaiting-author"],
            mergeabilitySequence: [
                { mergeable: null, mergeableState: "unknown" },
                { mergeable: true, mergeableState: "clean" },
            ],
            productionMergeabilityDelay: true,
        });
        vi.useFakeTimers();
        try {
            const runPromise = harness.execute();
            await flushMicrotasks();
            // The script is suspended on its production wait: exactly one pending
            // timer and no retry read yet.
            expect(vi.getTimerCount()).toBe(1);
            expect(harness.getPullRequest).toHaveBeenCalledTimes(1);
            // A shorter default would already have fired the timer and issued the
            // retry read before the full interval.
            await vi.advanceTimersByTimeAsync(4999);
            expect(harness.getPullRequest).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(vi.getTimerCount()).toBe(0);
            await runPromise;
            // The wait gated the retry: shard read plus one clean retry read, and
            // the reconcile continued normally.
            expect(harness.getPullRequest).toHaveBeenCalledTimes(2);
            expect(harness.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
            expect(harness.setFailed).not.toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
            harness.restoreEnv();
        }
    });
    it("preserves the current state while mergeability is unknown", async () => {
        const result = await runWorkflow({
            eventName: "push",
            labels: ["awaiting-maintainer", "coderabbit-review-active"],
            // Every read — the shard fetch, each retry, and the maintainer-handoff
            // recheck — reports unknown.
            mergeable: null,
            mergeableState: "unknown",
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(latestGateStatus(result)?.description).toContain("calculating mergeability");
        expect(latestGuide(result)).toContain("calculating mergeability");
    });
    it("preserves the current state when pending mergeability metadata cannot be updated", async () => {
        const result = await runWorkflow({
            eventName: "push",
            labels: ["awaiting-maintainer", "coderabbit-review-active"],
            // Every read reports unknown, so the run reaches the maintainer-handoff
            // recheck and tries to publish the mergeability-pending metadata.
            mergeable: null,
            mergeableState: "unknown",
            removeLabelStatus: 500,
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Remove label failed"));
    });
    it("routes CodeRabbit change requests back to the author", async () => {
        const result = await runWorkflow({
            labels: ["coderabbit-review-active"],
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "CHANGES_REQUESTED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        expect(latestGuide(result)).toContain("After fixes are pushed and required CI passes, automated review restarts.");
        expect(latestGuide(result)).not.toContain("@coderabbitai");
    });
    it("treats a fresh bot approval as automated review completion only", async () => {
        const result = await runWorkflow({
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(latestGuide(result)).toContain("Automated review is complete for the latest commit");
        expect(latestGuide(result)).toContain("does not replace human approval");
    });
    it.each([
        ["in_progress", undefined, "Wait for required CI checks"],
        ["completed", "failure", "Fix the failing required CI checks"],
    ])("explains why %s required CI blocks maintainer handoff", async (requiredStatus, requiredConclusion, text) => {
        const result = await runWorkflow({ requiredStatus, requiredConclusion });
        expect(latestGuide(result)).toContain(text);
        expect(latestGuide(result)).toContain("awaiting-maintainer");
    });
    it.each([
        { login: "CodeRabbitAI[bot]", type: "Bot" },
        { login: "coderabbitai", type: "User" },
    ])("recognizes CodeRabbit review login $login", async ({ login, type }) => {
        const result = await runWorkflow({
            permissionErrorStatus: 500,
            reviews: [
                {
                    login,
                    type,
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
    });
    it("preserves CodeRabbit approval after a later comment", async () => {
        const result = await runWorkflow({
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "COMMENTED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
    });
    it("invalidates a dismissed CodeRabbit approval", async () => {
        const result = await runWorkflow({
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "DISMISSED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
    });
    it("preserves manual draft approvals until the PR is ready", async () => {
        const result = await runWorkflow({
            draft: true,
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-ready"] }));
    });
    it("treats non-collaborator reviews as non-maintainer input", async () => {
        const result = await runWorkflow({
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "drive-by-reviewer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.setFailed).not.toHaveBeenCalled();
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
    });
    it("does not count the PR author's own approval", async () => {
        const result = await runWorkflow({
            prAuthor: { login: "author", type: "User" },
            permissions: { author: "write" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "Author",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(latestGateStatus(result)?.state).toBe("success");
    });
    it("ignores maintainer approvals from an older head", async () => {
        const result = await runWorkflow({
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                    commitId: OLD_SHA,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(latestGateStatus(result)?.state).toBe("success");
    });
    it("keeps awaiting-author when any maintainer requests changes", async () => {
        const result = await runWorkflow({
            permissions: { reviewer: "write", approver: "maintain" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "reviewer",
                    type: "User",
                    state: "CHANGES_REQUESTED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
                {
                    login: "approver",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 2_000,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        expect(latestGateStatus(result)?.state).toBe("pending");
    });
    it("keeps draft PRs awaiting the author when a maintainer requests changes", async () => {
        const result = await runWorkflow({
            draft: true,
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "maintainer",
                    type: "User",
                    state: "CHANGES_REQUESTED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
    });
    it("passes only after a later non-author maintainer approval", async () => {
        const result = await runWorkflow({
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(latestGateStatus(result)?.state).toBe("success");
    });
    it("uses review order when approvals share the same timestamp", async () => {
        const result = await runWorkflow({
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(latestGateStatus(result)?.state).toBe("success");
    });
    it("passes once CodeRabbit approval makes the PR ready for maintainer review", async () => {
        const result = await runWorkflow({
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(latestGateStatus(result)?.state).toBe("success");
    });
    it("publishes the review gate as a standalone commit status", async () => {
        const result = await runWorkflow();
        expect(latestGateStatus(result)).toEqual(expect.objectContaining({
            context: "Zoo Code / PR review gate",
            sha: SHA,
            state: "pending",
            target_url: WORKFLOW_RUN_URL,
        }));
    });
    it("does not republish an unchanged review gate status", async () => {
        const result = await runWorkflow({
            gateStatuses: [
                {
                    context: "Zoo Code / PR review gate",
                    state: "pending",
                    description: "Required CI passed. Waiting for automated review of the latest commit.",
                    targetUrl: "https://github.com/Zoo-Code-Org/Zoo-Code/pull/1437",
                },
            ],
        });
        expect(result.createCommitStatus).not.toHaveBeenCalled();
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
    });
    it("publishes a changed review gate status with the workflow run URL", async () => {
        const result = await runWorkflow({
            gateStatuses: [
                {
                    context: "Zoo Code / PR review gate",
                    state: "pending",
                    description: "Wait for the required CI checks to finish.",
                    targetUrl: "https://github.com/Zoo-Code-Org/Zoo-Code/pull/1437",
                },
            ],
        });
        expect(latestGateStatus(result)).toEqual(expect.objectContaining({
            state: "pending",
            description: "Required CI passed. Waiting for automated review of the latest commit.",
            target_url: WORKFLOW_RUN_URL,
        }));
    });
    it("continues metadata reconciliation when gate publication fails", async () => {
        const result = await runWorkflow({ createCommitStatusErrorStatus: 500 });
        expect(result.setFailed).not.toHaveBeenCalled();
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("could not publish Zoo Code / PR review gate"));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGuide(result)).toContain(`coderabbit-review-label:${SHA}`);
    });
    it("fails closed when a successful gate cannot be invalidated", async () => {
        const result = await runWorkflow({
            createCommitStatusErrorStatus: 500,
            gateStatuses: [
                {
                    context: "Zoo Code / PR review gate",
                    state: "success",
                    description: "Approved",
                    targetUrl: "https://github.com/Zoo-Code-Org/Zoo-Code/pull/1437",
                },
            ],
        });
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("could not invalidate Zoo Code / PR review gate"));
    });
    it("fails closed when review-guide comments cannot be listed", async () => {
        const result = await runWorkflow({ listCommentsErrorStatus: 500 });
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("List comments failed"));
        expect(latestGateStatus(result)?.state).toBe("pending");
    });
    it("fails closed when the review-guide comment cannot be created", async () => {
        const result = await runWorkflow({ createCommentErrorStatus: 500 });
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Create comment failed"));
        expect(latestGateStatus(result)?.state).toBe("pending");
    });
    it("fails closed when the review-guide comment cannot be updated", async () => {
        const result = await runWorkflow({ existingGuide: true, updateCommentErrorStatus: 500 });
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Update comment failed"));
        expect(latestGateStatus(result)?.state).toBe("pending");
    });
    it("publishes a pending gate and continues reconciliation when status lookup fails", async () => {
        const result = await runWorkflow({ gateStatusLookupErrorStatus: 500 });
        expect(result.setFailed).not.toHaveBeenCalled();
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("could not inspect Zoo Code / PR review gate"));
        expect(latestGateStatus(result)?.state).toBe("pending");
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("does not publish success when gate status lookup fails at the maintainer handoff", async () => {
        const result = await runWorkflow({
            gateStatusLookupErrorStatus: 500,
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(result.setFailed).not.toHaveBeenCalled();
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("could not inspect Zoo Code / PR review gate"));
        expect(result.createCommitStatus).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
    });
    it("forces gate invalidation after a reconciliation failure even when status lookup fails", async () => {
        const result = await runWorkflow({
            gateStatusLookupErrorStatus: 500,
            permissionErrorStatus: 500,
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.setFailed).toHaveBeenCalled();
        expect(latestGateStatus(result)?.state).toBe("pending");
    });
    it("reports non-404 permission lookup failures", async () => {
        const result = await runWorkflow({
            labels: ["awaiting-maintainer", "coderabbit-review-active"],
            gateStatuses: [
                {
                    context: "Zoo Code / PR review gate",
                    state: "success",
                    description: "Approved",
                    targetUrl: "https://github.com/Zoo-Code-Org/Zoo-Code/pull/1437",
                },
            ],
            permissionErrorStatus: 500,
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                },
            ],
        });
        expect(result.setFailed).toHaveBeenCalled();
        expect(latestGateStatus(result)?.state).toBe("pending");
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
    });
    it("fails closed when repository rules require the advisory reconciliation job", async () => {
        const result = await runWorkflow({
            requiredContexts: ["tests", "Zoo Code / reconcile PR review state"],
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("self-referential required check"));
        expect(latestGateStatus(result)?.description).toContain("must not require");
    });
    it("fails closed for a self-referential reconciliation rule from any integration", async () => {
        const result = await runWorkflow({
            requiredContexts: ["Zoo Code / reconcile PR review state"],
            requiredIntegrationId: 999,
            omitRequiredRuns: true,
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("self-referential required check"));
        expect(latestGateStatus(result)?.description).toContain("must not require");
    });
    it("treats a matrix-suffixed reconcile check requirement as a self-referential configuration error", async () => {
        // The fan-out matrix reports one check per shard named
        // "Zoo Code / reconcile PR review state (<pr_number>"; a ruleset requiring
        // that per-shard name is just as self-referential as the bare job name.
        const result = await runWorkflow({
            requiredContexts: ["Zoo Code / reconcile PR review state (1437)"],
            labels: ["coderabbit-review-active"],
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("self-referential required check"));
        expect(latestGateStatus(result)?.description).toContain("must not require");
    });
    it("fails closed when repository rules require the advisory review gate", async () => {
        const result = await runWorkflow({
            requiredContexts: ["Zoo Code / PR review gate"],
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("self-referential required check"));
        expect(latestGateStatus(result)?.description).toContain("must not require");
    });
    it("reports self-referential configuration before merge conflicts", async () => {
        const result = await runWorkflow({
            conflict: true,
            labels: ["coderabbit-review-active", "awaiting-maintainer"],
            requiredContexts: ["Zoo Code / PR review gate"],
        });
        expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("self-referential required check"));
        expect(latestGateStatus(result)?.description).toContain("must not require");
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["has-conflicts"] }));
    });
    it("preserves configuration-error when review-guide lookup fails", async () => {
        const result = await runWorkflow({
            requiredContexts: ["Zoo Code / PR review gate"],
            listCommentsErrorStatus: 500,
        });
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("List comments failed"));
        expect(latestGateStatus(result)?.description).toContain("must not require");
        expect(result.createCommitStatus.mock.invocationCallOrder[0]).toBeLessThan(result.listComments.mock.invocationCallOrder[0]);
    });
    it("preserves configuration-error when metadata cleanup fails", async () => {
        const result = await runWorkflow({
            requiredContexts: ["Zoo Code / PR review gate"],
            labels: ["coderabbit-review-active", "awaiting-maintainer"],
            removeLabelStatus: 500,
        });
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("could not clear review metadata"));
        expect(latestGateStatus(result)?.description).toContain("must not require");
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "coderabbit-review-active" }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
    });
    it("attempts every state label removal when one cleanup fails and leaves stale labels to the stale step", async () => {
        const result = await runWorkflow({
            permissionErrorStatus: 500,
            labels: ["awaiting-coderabbit", "awaiting-maintainer", "stale-awaiting-author"],
            removeLabelStatus: 500,
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-coderabbit" }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "stale-awaiting-author" }));
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("could not clear review metadata"));
    });
    it("outer cleanup removes a label added before partial reconciliation failure", async () => {
        const result = await runWorkflow({
            labels: ["awaiting-maintainer"],
            removeLabelFailOnceName: "awaiting-maintainer",
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-coderabbit" }));
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Remove label failed once"));
    });
    // Issue #2089: a failed has-conflicts flag write must fail closed like the
    // unknown-mergeability freeze — the outer cleanup keeps the current state
    // labels instead of stripping them, because no known clean read decided
    // anything this run.
    it("keeps state labels when removing the has-conflicts flag fails (#2089)", async () => {
        const result = await runWorkflow({
            labels: ["has-conflicts", "awaiting-maintainer"],
            removeLabelFailOnceName: "has-conflicts",
        });
        expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "has-conflicts" }));
        // The turn-label reconcile never ran: the flag failure happens first.
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
        expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        expect(result.setFailed).toHaveBeenCalledWith(expect.stringContaining("Could not reconcile has-conflicts label"));
    });
    it("does not exclude a reconcile check from another integration", async () => {
        const result = await runWorkflow({
            requiredContexts: ["reconcile"],
            requiredIntegrationId: 999,
            requiredRunAppId: 15368,
        });
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("accepts a completed reconcile check from another integration", async () => {
        const result = await runWorkflow({
            requiredContexts: ["reconcile"],
            requiredIntegrationId: 999,
            additionalCheckRuns: [
                { id: 100, name: "reconcile", status: "completed", conclusion: "success", appId: 999 },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("passes fork review gates at the maintainer handoff", async () => {
        const result = await runWorkflow({
            eventName: "schedule",
            fork: true,
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(latestGateStatus(result)?.state).toBe("success");
        expect(latestGateStatus(result)?.description).toContain("Awaiting fresh human maintainer");
    });
    it("fails closed when branch rules are unavailable", async () => {
        const result = await runWorkflow({ branchRulesFail: true });
        expect(result.addLabels).not.toHaveBeenCalled();
        expect(latestGateStatus(result)?.description).toContain("required CI checks");
    });
    it("lists open PRs during scheduled reconciliation", async () => {
        const resolution = await runResolve({ eventName: "schedule" });
        expect(resolution.listPullRequests).toHaveBeenCalledWith(expect.objectContaining({ state: "open" }));
        expect(resolution.prNumbers()).toEqual([1437]);
        const result = await runWorkflow({ eventName: "schedule" });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("caps sweep shards below the matrix job limit and rotates coverage across runs", async () => {
        // GitHub rejects matrices over 256 jobs; the sweep pages the sorted open-PR
        // list by run number so no run exceeds the limit and consecutive hourly
        // runs rotate through every open PR.
        const openPrNumbers = Array.from({ length: 450 }, (_, index) => index + 1);
        const pages = await Promise.all([
            runResolve({ eventName: "schedule", openPrNumbers, runNumber: 1 }),
            runResolve({ eventName: "schedule", openPrNumbers, runNumber: 2 }),
            runResolve({ eventName: "schedule", openPrNumbers, runNumber: 3 }),
        ]);
        for (const page of pages) {
            const numbers = page.prNumbers() ?? [];
            expect(numbers.length).toBeLessThanOrEqual(200);
            expect(numbers.length).toBeGreaterThan(0);
        }
        const covered = pages.flatMap((page) => page.prNumbers() ?? []).sort((a, b) => a - b);
        expect(covered).toEqual(openPrNumbers);
        // Rotation wraps: the fourth run revisits the first window.
        const wrapped = await runResolve({ eventName: "schedule", openPrNumbers, runNumber: 4 });
        expect(wrapped.prNumbers()).toEqual(pages[0].prNumbers());
        // Truncation is logged so a partial sweep is visible in the run logs.
        expect(pages[0].info).toHaveBeenCalledWith(expect.stringContaining("Sweep page"));
        expect(pages[0].info).toHaveBeenCalledWith(expect.stringContaining("450"));
    });
    it("reconciles only the requested PR during manual dispatch", async () => {
        const resolution = await runResolve({ eventName: "workflow_dispatch", workflowDispatchPrNumber: 1437 });
        expect(resolution.listPullRequests).not.toHaveBeenCalled();
        expect(resolution.prNumbers()).toEqual([1437]);
        const result = await runWorkflow({ eventName: "workflow_dispatch", workflowDispatchPrNumber: 1437 });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("chains the resolve output through the matrix wiring into shard runs", async () => {
        // End to end: the resolve output name/shape feeds the matrix expression,
        // which feeds the shard's PR_NUMBER env. A wiring rename or shape change
        // (e.g. objects instead of numbers) breaks this chain.
        expect(String(workflow.jobs.reconcile.strategy.matrix.pr_number)).toContain("fromJSON(needs.resolve.outputs.pr_numbers)");
        expect(String(workflow.jobs.reconcile.env.PR_NUMBER)).toContain("matrix.pr_number");
        const resolution = await runResolve({ eventName: "workflow_dispatch", workflowDispatchPrNumber: 1437 });
        const output = resolution.setOutput.mock.calls.find(([name]) => name === "pr_numbers")?.[1];
        expect(output).toBe("[1437]");
        // From here the shard receives exactly what the matrix env wiring provides.
        for (const prNumber of JSON.parse(output)) {
            const result = await runWorkflow({ eventName: "workflow_dispatch", prNumber });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        }
    });
    it("reconciles the PR associated with a workflow run", async () => {
        const resolution = await runResolve({ eventName: "workflow_run" });
        expect(resolution.listPullRequests).not.toHaveBeenCalled();
        expect(resolution.prNumbers()).toEqual([1437]);
        const result = await runWorkflow({ eventName: "workflow_run" });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
    });
    it("ignores closed PRs associated with workflow runs", async () => {
        const result = await runWorkflow({ eventName: "workflow_run", prState: "closed" });
        expect(result.createCommitStatus).not.toHaveBeenCalled();
        expect(result.addLabels).not.toHaveBeenCalled();
    });
    it("resolves an unassociated same-repository workflow run by exact head", async () => {
        const resolution = await runResolve({
            eventName: "workflow_run",
            workflowRunAssociated: false,
            workflowRunFallback: "match",
        });
        expect(resolution.listPullRequests).toHaveBeenCalledWith(expect.objectContaining({ head: "Zoo-Code-Org:feature/test", state: "open" }));
        expect(resolution.prNumbers()).toEqual([1437]);
    });
    it("ignores closed PRs when resolving an unassociated workflow run", async () => {
        const resolution = await runResolve({
            eventName: "workflow_run",
            prState: "closed",
            workflowRunAssociated: false,
            workflowRunFallback: "match",
        });
        expect(resolution.listPullRequests).toHaveBeenCalledTimes(1);
        expect(resolution.listPullRequests).toHaveBeenCalledWith(expect.objectContaining({ head: "Zoo-Code-Org:feature/test", state: "open" }));
        expect(resolution.getPullRequest).not.toHaveBeenCalled();
        expect(resolution.prNumbers()).toEqual([]);
    });
    it("resolves an unassociated fork workflow run by exact head", async () => {
        const resolution = await runResolve({
            eventName: "workflow_run",
            workflowRunAssociated: false,
            workflowRunFallback: "match",
            fork: true,
        });
        expect(resolution.listPullRequests).toHaveBeenCalledWith(expect.objectContaining({ head: "contributor:feature/test", state: "open" }));
        expect(resolution.prNumbers()).toEqual([1437]);
    });
    it("ignores an unassociated workflow run when the candidate head SHA differs", async () => {
        const resolution = await runResolve({
            eventName: "workflow_run",
            workflowRunAssociated: false,
            workflowRunFallback: "sha-mismatch",
        });
        expect(resolution.listPullRequests).toHaveBeenCalled();
        expect(resolution.getPullRequest).not.toHaveBeenCalled();
        expect(resolution.prNumbers()).toEqual([]);
    });
    it("ignores an unassociated workflow run when the candidate base repository differs", async () => {
        const resolution = await runResolve({
            eventName: "workflow_run",
            workflowRunAssociated: false,
            workflowRunFallback: "base-mismatch",
        });
        expect(resolution.listPullRequests).toHaveBeenCalledTimes(1);
        expect(resolution.getPullRequest).not.toHaveBeenCalled();
        expect(resolution.prNumbers()).toEqual([]);
    });
    it.each(["repository", "branch", "sha"])("ignores an unassociated workflow run with missing %s metadata", async (workflowRunMissing) => {
        const resolution = await runResolve({
            eventName: "workflow_run",
            workflowRunAssociated: false,
            workflowRunMissing,
        });
        expect(resolution.listPullRequests).not.toHaveBeenCalled();
        expect(resolution.getPullRequest).not.toHaveBeenCalled();
        expect(resolution.prNumbers()).toEqual([]);
    });
    it("does not sweep every PR when an unassociated workflow run has no exact match", async () => {
        const resolution = await runResolve({ eventName: "workflow_run", workflowRunAssociated: false });
        expect(resolution.listPullRequests).toHaveBeenCalledTimes(1);
        expect(resolution.listPullRequests).toHaveBeenCalledWith(expect.objectContaining({ head: "Zoo-Code-Org:feature/test", state: "open" }));
        expect(resolution.prNumbers()).toEqual([]);
    });
    describe("fork review follow-up handoff (#2046, #2086)", () => {
        it("does not listen to itself; the privileged fork review follow-up lives in its own workflow", () => {
            // GitHub rejects a workflow that lists itself in
            // workflow_run.workflows (issue #2086), so the follow-up for fork
            // pull_request_review runs lives in
            // label-pr-review-state-fork-review-followup.yml (issue #2046).
            expect(workflow.on.workflow_run.workflows).not.toContain("Label PR review state");
            expect(String(workflow.jobs.resolve.if)).not.toContain("github.event.workflow_run.name");
            expect(String(workflow.jobs.reconcile.if)).not.toContain("github.event.workflow_run.name");
        });
    });
    it("invalidates prior automated and human reviews after a new push", async () => {
        const result = await runWorkflow({
            permissions: { maintainer: "write" },
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                    commitId: OLD_SHA,
                },
                {
                    login: "maintainer",
                    type: "User",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT + 1_000,
                    commitId: OLD_SHA,
                },
            ],
        });
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
        expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        expect(latestGateStatus(result)?.state).toBe("pending");
    });
    describe("maintainer change-request blockers (#1671)", () => {
        const coderabbitApproval = {
            login: "coderabbitai[bot]",
            type: "Bot",
            state: "APPROVED",
            submittedAt: REVIEWED_AT,
        };
        const staleMaintainerChangeRequest = {
            login: "maintainer",
            type: "User",
            state: "CHANGES_REQUESTED",
            submittedAt: REVIEWED_AT + 1_000,
            commitId: OLD_SHA,
        };
        const authorReRequest = {
            event: "review_requested",
            actor: "contributor",
            requestedReviewer: "maintainer",
            createdAt: REVIEWED_AT + 2_000,
        };
        it("reconciles on review_request_removed without treating removal as clearing evidence", async () => {
            expect(workflow.on.pull_request_target.types).toContain("review_request_removed");
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_request_removed",
                        actor: "contributor",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("keeps awaiting-author after an author push without a re-request", async () => {
            const result = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
            });
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(latestGuide(result)).toContain("re-request review");
            expect(latestGateStatus(result)?.state).toBe("pending");
        });
        it("keeps the blocker after a base-only merge", async () => {
            const result = await runWorkflow({
                eventName: "push",
                labels: ["awaiting-author"],
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
            });
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        });
        it("does not clear a human blocker with a current-head CodeRabbit approval", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        });
        it("does not clear the blocker when another maintainer approves", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write", approver: "admin" },
                reviews: [
                    coderabbitApproval,
                    staleMaintainerChangeRequest,
                    {
                        login: "approver",
                        type: "User",
                        state: "APPROVED",
                        submittedAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(latestGateStatus(result)?.state).toBe("pending");
        });
        it("clears the blocker when the author re-requests review from the blocking maintainer", async () => {
            const result = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [authorReRequest],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(latestGateStatus(result)?.state).toBe("success");
        });
        it("clears the blocker when the blocking maintainer re-requests their own review", async () => {
            const result = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_requested",
                        actor: "maintainer",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(latestGateStatus(result)?.state).toBe("success");
        });
        it("keeps the blocker when the maintainer self-re-request predates the blocking review", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_requested",
                        actor: "maintainer",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 500,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        });
        it("clears the blocker when the blocking maintainer submits a newer approval", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [
                    coderabbitApproval,
                    staleMaintainerChangeRequest,
                    {
                        login: "maintainer",
                        type: "User",
                        state: "APPROVED",
                        submittedAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(latestGateStatus(result)?.state).toBe("success");
            expect(latestGateStatus(result)?.description).toContain("required review sequence passed");
        });
        it("keeps the blocker when the blocking maintainer only comments", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [
                    coderabbitApproval,
                    staleMaintainerChangeRequest,
                    {
                        login: "maintainer",
                        type: "User",
                        state: "COMMENTED",
                        submittedAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        });
        it("re-blocks when the maintainer's newer review also requests changes", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [
                    coderabbitApproval,
                    staleMaintainerChangeRequest,
                    {
                        login: "maintainer",
                        type: "User",
                        state: "CHANGES_REQUESTED",
                        submittedAt: REVIEWED_AT + 3_000,
                    },
                ],
                timelineEvents: [authorReRequest],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        });
        it("clears the blocker when the blocking review is dismissed", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [
                    coderabbitApproval,
                    {
                        login: "maintainer",
                        type: "User",
                        state: "DISMISSED",
                        submittedAt: REVIEWED_AT + 1_000,
                        commitId: OLD_SHA,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        });
        it("keeps multiple maintainer blockers independent", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write", "second-maintainer": "maintain" },
                reviews: [
                    coderabbitApproval,
                    staleMaintainerChangeRequest,
                    {
                        login: "second-maintainer",
                        type: "User",
                        state: "CHANGES_REQUESTED",
                        submittedAt: REVIEWED_AT + 1_500,
                        commitId: OLD_SHA,
                    },
                ],
                timelineEvents: [authorReRequest],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(latestGateStatus(result)?.state).toBe("pending");
        });
        it("produces the same blocker state for reordered and duplicate timeline events", async () => {
            const reordered = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    authorReRequest,
                    {
                        event: "review_requested",
                        actor: "contributor",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 2_000,
                    },
                    {
                        event: "review_request_removed",
                        actor: "maintainer",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 3_000,
                    },
                    authorReRequest,
                ],
            });
            expect(reordered.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(reordered.setFailed).not.toHaveBeenCalled();
        });
        it("produces the same blocker state for reordered review history", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [
                    {
                        id: 3,
                        login: "maintainer",
                        type: "User",
                        state: "APPROVED",
                        submittedAt: REVIEWED_AT + 2_000,
                    },
                    { ...staleMaintainerChangeRequest, id: 2 },
                    { ...coderabbitApproval, id: 1 },
                ],
            });
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(latestGateStatus(result)?.state).toBe("success");
        });
        it("fails closed when timeline reconstruction is incomplete", async () => {
            const result = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write" },
                timelineErrorStatus: 500,
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
            });
            expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("could not reconstruct review-request history"));
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("does not clear an individual blocker for a team review request, even from a third party", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write", "other-maintainer": "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_requested",
                        actor: "other-maintainer",
                        requestedTeam: "maintainers",
                        createdAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        });
        it("clears the blocker when a third party re-requests review (#2026)", async () => {
            const result = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write", "other-maintainer": "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_requested",
                        actor: "other-maintainer",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(latestGateStatus(result)?.state).toBe("success");
        });
        it("adds the CodeRabbit labels after a third-party re-request clears the block (#2026)", async () => {
            const result = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write", "other-maintainer": "write" },
                reviews: [staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_requested",
                        actor: "other-maintainer",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-coderabbit"] }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        });
        it("does not clear the blocker for a re-request that predates the blocking review, even from a third party", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write", "other-maintainer": "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_requested",
                        actor: "other-maintainer",
                        requestedReviewer: "maintainer",
                        createdAt: REVIEWED_AT + 500,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        });
        it("clears the blocker when the re-request matches the blocking review timestamp", async () => {
            // Pins the >= comparison: a re-request in the same second as the blocking
            // review is new enough to clear the blocker.
            const result = await runWorkflow({
                labels: ["awaiting-author"],
                permissions: { maintainer: "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [{ ...authorReRequest, createdAt: REVIEWED_AT + 1_000 }],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-author" }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        });
        it("does not clear the blocker for a re-request naming a different reviewer", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write", "other-maintainer": "write" },
                reviews: [coderabbitApproval, staleMaintainerChangeRequest],
                timelineEvents: [
                    {
                        event: "review_requested",
                        actor: "contributor",
                        requestedReviewer: "other-maintainer",
                        createdAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
        });
        it("memoizes collaborator permission lookups across both review loops", async () => {
            const result = await runWorkflow({
                permissions: { maintainer: "write" },
                reviews: [
                    coderabbitApproval,
                    {
                        login: "maintainer",
                        type: "User",
                        state: "CHANGES_REQUESTED",
                        submittedAt: REVIEWED_AT + 1_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(result.permissionFor.mock.calls.filter(([args]) => args.username === "maintainer")).toHaveLength(1);
        });
        it("ignores blockers from non-collaborator reviewers", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    {
                        login: "drive-by-reviewer",
                        type: "User",
                        state: "CHANGES_REQUESTED",
                        submittedAt: REVIEWED_AT + 1_000,
                        commitId: OLD_SHA,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
    });
    describe("community-approved label (#1872)", () => {
        const coderabbitApproval = {
            login: "coderabbitai[bot]",
            type: "Bot",
            state: "APPROVED",
            submittedAt: REVIEWED_AT,
        };
        const communityApproval = {
            login: "community-reviewer",
            type: "User",
            state: "APPROVED",
            submittedAt: REVIEWED_AT + 1_000,
        };
        const NEW_SHA = "c".repeat(40);
        it("reconciles draft conversions through pull_request_target", () => {
            expect(workflow.on.pull_request_target.types).toContain("converted_to_draft");
        });
        it("adds the label for a fresh community approval in the maintainer queue", async () => {
            const result = await runWorkflow({
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(latestGuide(result)).toContain("community-approved");
            expect(latestGuide(result)).toContain("do not add or remove it manually");
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("retains an existing label on repeated runs without re-adding it", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
        });
        it("removes the label when the approval is for an older head", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                reviews: [coderabbitApproval, { ...communityApproval, commitId: OLD_SHA }],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("removes the label when the approval is dismissed", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                reviews: [
                    coderabbitApproval,
                    { ...communityApproval, id: 1 },
                    {
                        login: "community-reviewer",
                        type: "User",
                        state: "DISMISSED",
                        submittedAt: REVIEWED_AT + 2_000,
                        id: 2,
                    },
                ],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("adds the label when a newer approval replaces a community change request", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    {
                        login: "community-reviewer",
                        type: "User",
                        state: "CHANGES_REQUESTED",
                        submittedAt: REVIEWED_AT + 1_000,
                        id: 1,
                    },
                    { ...communityApproval, submittedAt: REVIEWED_AT + 2_000, id: 2 },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("selects the decisive community review by review id, not array order", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    { ...communityApproval, id: 2 },
                    {
                        login: "community-reviewer",
                        type: "User",
                        state: "DISMISSED",
                        submittedAt: REVIEWED_AT + 2_000,
                        id: 1,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("qualifies a reviewer whose permission lookup returns 404", async () => {
            const result = await runWorkflow({
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.permissionFor).toHaveBeenCalledWith(expect.objectContaining({ username: "community-reviewer" }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("does not qualify ghost accounts", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    { login: "ghost", type: "User", state: "APPROVED", submittedAt: REVIEWED_AT + 1_000, ghost: true },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("does not qualify bot reviewers", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    { login: "helper-bot", type: "Bot", state: "APPROVED", submittedAt: REVIEWED_AT + 1_000 },
                ],
            });
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("does not qualify the PR author's own approval", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    { login: "Contributor", type: "User", state: "APPROVED", submittedAt: REVIEWED_AT + 1_000 },
                ],
            });
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("does not qualify reviewers with maintainer permissions", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                permissions: { maintainer: "write" },
                reviews: [
                    coderabbitApproval,
                    { login: "maintainer", type: "User", state: "APPROVED", submittedAt: REVIEWED_AT + 1_000 },
                ],
            });
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(latestGateStatus(result)?.description).toContain("required review sequence passed");
        });
        it("applies the same rule to bot-authored PRs without a CodeRabbit requirement", async () => {
            const result = await runWorkflow({
                prAuthor: { login: "dependabot[bot]", type: "Bot" },
                reviews: [communityApproval],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.info).toHaveBeenCalledWith(expect.stringContaining("coderabbit=optional"));
        });
        it("keeps the fail-closed behavior when a per-user permission failure blocks maintainer classification", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                permissionErrors: { "community-reviewer": 500 },
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.setFailed).toHaveBeenCalled();
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
        });
        it("preserves an existing label when only the community permission lookup is uncertain", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                permissionErrors: { "community-reviewer": 500 },
                reviews: [
                    coderabbitApproval,
                    { ...communityApproval, id: 2 },
                    {
                        login: "community-reviewer",
                        type: "User",
                        state: "DISMISSED",
                        submittedAt: REVIEWED_AT + 2_000,
                        id: 1,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("does not add the label when only the community permission lookup is uncertain", async () => {
            const result = await runWorkflow({
                permissionErrors: { "community-reviewer": 500 },
                reviews: [
                    coderabbitApproval,
                    { ...communityApproval, id: 2 },
                    {
                        login: "community-reviewer",
                        type: "User",
                        state: "DISMISSED",
                        submittedAt: REVIEWED_AT + 2_000,
                        id: 1,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("removes the label when a known invalidation coexists with lookup uncertainty", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                permissionErrors: { "reviewer-b": 500 },
                reviews: [
                    coderabbitApproval,
                    {
                        login: "reviewer-a",
                        type: "User",
                        state: "APPROVED",
                        submittedAt: REVIEWED_AT + 1_000,
                        id: 1,
                    },
                    {
                        login: "reviewer-a",
                        type: "User",
                        state: "DISMISSED",
                        submittedAt: REVIEWED_AT + 2_000,
                        id: 2,
                    },
                    { login: "reviewer-b", type: "User", state: "APPROVED", submittedAt: REVIEWED_AT + 3_000, id: 4 },
                    { login: "reviewer-b", type: "User", state: "DISMISSED", submittedAt: REVIEWED_AT + 4_000, id: 3 },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("removes the label when the head changes during reconciliation", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                headShaSequence: [SHA, NEW_SHA],
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("preserves the label while mergeability is unknown and the head is unchanged", async () => {
            const result = await runWorkflow({
                eventName: "push",
                labels: ["awaiting-maintainer", "community-approved"],
                // Every read reports unknown.
                mergeable: null,
                mergeableState: "unknown",
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(latestGateStatus(result)?.description).toContain("calculating mergeability");
        });
        it("removes the label when the head changes while mergeability is unknown", async () => {
            const result = await runWorkflow({
                eventName: "push",
                labels: ["community-approved"],
                // Every read reports unknown; the head moves to a new SHA on the first
                // retry and stays there, so the maintainer-handoff recheck still sees
                // the new head.
                mergeable: null,
                mergeableState: "unknown",
                headShaSequence: [SHA, NEW_SHA, NEW_SHA, NEW_SHA, NEW_SHA],
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("removes the label when the PR leaves the maintainer queue", async () => {
            const result = await runWorkflow({
                labels: ["awaiting-maintainer", "community-approved"],
                permissions: { maintainer: "write" },
                reviews: [
                    coderabbitApproval,
                    communityApproval,
                    {
                        login: "maintainer",
                        type: "User",
                        state: "CHANGES_REQUESTED",
                        submittedAt: REVIEWED_AT + 2_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
        });
        it("removes the label when a ready PR converts back to draft", async () => {
            const result = await runWorkflow({
                draft: true,
                labels: ["awaiting-maintainer", "community-approved"],
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-ready"] }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
        });
        it("makes no label changes for read-only fork review events", async () => {
            const result = await runWorkflow({
                eventName: "pull_request_review",
                fork: true,
                labels: ["awaiting-maintainer", "community-approved"],
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.addLabels).not.toHaveBeenCalled();
            expect(result.removeLabel).not.toHaveBeenCalled();
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("does not route community change requests to awaiting-author", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    {
                        login: "community-reviewer",
                        type: "User",
                        state: "CHANGES_REQUESTED",
                        submittedAt: REVIEWED_AT + 1_000,
                    },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-author"] }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("keeps the advisory gate unchanged when the community label is added", async () => {
            const result = await runWorkflow({
                reviews: [coderabbitApproval, communityApproval],
            });
            for (const [status] of result.createCommitStatus.mock.calls) {
                expect(status.context).toBe("Zoo Code / PR review gate");
            }
            expect(latestGateStatus(result)?.state).toBe("success");
            expect(latestGateStatus(result)?.description).toContain("Awaiting fresh human maintainer");
        });
        it("does not clear the queue label or fail the gate when the community label update fails", async () => {
            const result = await runWorkflow({
                addLabelsFailOnceName: "community-approved",
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("could not add community-approved"));
            expect(latestGateStatus(result)?.state).toBe("success");
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it.each([
            { name: "a configuration error", options: { requiredContexts: ["Zoo Code / PR review gate"] } },
            { name: "a merge conflict", options: { conflict: true } },
            { name: "pending required CI", options: { requiredStatus: "in_progress" } },
            { name: "failing required CI", options: { requiredConclusion: "failure" } },
            {
                name: "a merge conflict found on the mergeability recheck",
                options: {
                    eventName: "push",
                    labels: ["awaiting-maintainer", "community-approved"],
                    mergeabilitySequence: [
                        { mergeable: true, mergeableState: "clean" },
                        { mergeable: false, mergeableState: "dirty" },
                    ],
                },
            },
        ])("removes the label on $name", async ({ options }) => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                reviews: [coderabbitApproval, communityApproval],
                ...options,
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.addLabels).not.toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("treats a 404 when removing the label as already removed", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                removeLabelStatus: 404,
                reviews: [coderabbitApproval, { ...communityApproval, commitId: OLD_SHA }],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.warning).not.toHaveBeenCalledWith(expect.stringContaining("could not remove"));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it("does not fail the review gate when removing the community label fails", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                removeLabelFailOnceName: "community-approved",
                reviews: [coderabbitApproval, { ...communityApproval, commitId: OLD_SHA }],
            });
            expect(result.warning).toHaveBeenCalledWith(expect.stringContaining("could not remove community-approved"));
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(latestGateStatus(result)?.state).toBe("success");
            expect(result.setFailed).not.toHaveBeenCalled();
        });
        it.each(["read", "triage"])("qualifies a reviewer with %s permission", async (permission) => {
            const result = await runWorkflow({
                permissions: { "community-reviewer": permission },
                reviews: [coderabbitApproval, communityApproval],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("removes the label when mergeability is unknown and an approval was invalidated", async () => {
            const result = await runWorkflow({
                eventName: "push",
                labels: ["awaiting-maintainer", "community-approved"],
                // Every read reports unknown.
                mergeable: null,
                mergeableState: "unknown",
                reviews: [
                    coderabbitApproval,
                    { ...communityApproval, id: 1 },
                    {
                        login: "community-reviewer",
                        type: "User",
                        state: "DISMISSED",
                        submittedAt: REVIEWED_AT + 2_000,
                        id: 2,
                    },
                ],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.removeLabel).not.toHaveBeenCalledWith(expect.objectContaining({ name: "awaiting-maintainer" }));
        });
        it("adds the label when one approval is invalidated and another is fresh", async () => {
            const result = await runWorkflow({
                reviews: [
                    coderabbitApproval,
                    { login: "reviewer-a", type: "User", state: "APPROVED", submittedAt: REVIEWED_AT + 1_000, id: 1 },
                    { login: "reviewer-a", type: "User", state: "DISMISSED", submittedAt: REVIEWED_AT + 2_000, id: 2 },
                    { ...communityApproval, id: 3 },
                ],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["community-approved"] }));
        });
        it("does not qualify a CodeRabbit login that has the User type", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                reviews: [{ login: "coderabbitai", type: "User", state: "APPROVED", submittedAt: REVIEWED_AT }],
            });
            expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["awaiting-maintainer"] }));
            expect(result.permissionFor).not.toHaveBeenCalledWith(expect.objectContaining({ username: "coderabbitai" }));
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
        });
        it("removes the label and skips the permission lookup for ghost accounts", async () => {
            const result = await runWorkflow({
                labels: ["community-approved"],
                reviews: [
                    coderabbitApproval,
                    { login: "ghost", type: "User", state: "APPROVED", submittedAt: REVIEWED_AT + 1_000, ghost: true },
                ],
            });
            expect(result.removeLabel).toHaveBeenCalledWith(expect.objectContaining({ name: "community-approved" }));
            expect(result.permissionFor).not.toHaveBeenCalledWith(expect.objectContaining({ username: undefined }));
            expect(result.setFailed).not.toHaveBeenCalled();
        });
    });
});
describe("PR review-state workflow concurrency groups (#1707)", () => {
    function splitTopLevel(expression, operator) {
        const parts = [];
        let depth = 0;
        let inString = false;
        let start = 0;
        for (let index = 0; index < expression.length; index++) {
            const char = expression[index];
            if (char === "'") {
                inString = !inString;
            }
            else if (!inString && char === "(") {
                depth++;
            }
            else if (!inString && char === ")") {
                depth--;
            }
            else if (!inString && depth === 0 && expression.startsWith(operator, index)) {
                parts.push(expression.slice(start, index));
                index += operator.length - 1;
                start = index + 1;
            }
        }
        parts.push(expression.slice(start));
        return parts;
    }
    function isTruthy(value) {
        return value !== null && value !== undefined && value !== false && value !== 0 && value !== "";
    }
    function looseEquals(left, right) {
        if (left === null || left === undefined || right === null || right === undefined) {
            return (left ?? null) === (right ?? null);
        }
        if (typeof left === "string" && typeof right === "string") {
            return left.toLowerCase() === right.toLowerCase();
        }
        return left === right;
    }
    function resolvePath(path, roots) {
        let value = roots;
        for (const segment of path.split(".")) {
            if (value === null || value === undefined) {
                return null;
            }
            const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\d+)\])?$/.exec(segment);
            if (!match) {
                throw new Error(`Unsupported path segment: ${segment}`);
            }
            value = value[match[1]];
            if (match[2] !== undefined) {
                if (!Array.isArray(value)) {
                    return null;
                }
                value = value[Number(match[2])] ?? null;
            }
        }
        return value ?? null;
    }
    function evaluatePrimary(expression, roots) {
        const current = expression.trim();
        if (current.startsWith("(")) {
            // Strip the parentheses only when the first one wraps the whole expression.
            let depth = 0;
            for (let index = 0; index < current.length; index++) {
                if (current[index] === "(") {
                    depth++;
                }
                else if (current[index] === ")") {
                    depth--;
                }
                if (depth === 0) {
                    if (index === current.length - 1) {
                        return evaluateExpression(current.slice(1, -1), roots);
                    }
                    break;
                }
            }
        }
        if (current.startsWith("'") && current.endsWith("'")) {
            return current.slice(1, -1);
        }
        if (/^\d+$/.test(current)) {
            return Number(current);
        }
        if (/^(github|matrix)\./.test(current)) {
            return resolvePath(current, roots);
        }
        return evaluateExpression(current, roots);
    }
    function evaluateComparison(expression, roots) {
        const notEquals = splitTopLevel(expression, "!=");
        if (notEquals.length > 1) {
            return !looseEquals(evaluatePrimary(notEquals[0], roots), evaluatePrimary(notEquals[1], roots));
        }
        const parts = splitTopLevel(expression, "==");
        if (parts.length === 1) {
            return evaluatePrimary(parts[0], roots);
        }
        return looseEquals(evaluatePrimary(parts[0], roots), evaluatePrimary(parts[1], roots));
    }
    function evaluateAndChain(expression, roots) {
        let result = true;
        for (const part of splitTopLevel(expression, "&&")) {
            result = evaluateComparison(part, roots);
            if (!isTruthy(result)) {
                return result;
            }
        }
        return result;
    }
    function evaluateExpression(expression, roots) {
        let result = null;
        for (const part of splitTopLevel(expression, "||")) {
            result = evaluateAndChain(part, roots);
            if (isTruthy(result)) {
                return result;
            }
        }
        return result;
    }
    function evaluateTemplate(template, roots) {
        return template.replace(/\$\{\{(.+?)\}\}/gs, (_match, expression) => {
            const value = evaluateExpression(expression, roots);
            return isTruthy(value) ? String(value) : "";
        });
    }
    /** Evaluates the workflow-level concurrency group for an event context. */
    function workflowGroupFor(github) {
        return evaluateTemplate(workflow.concurrency.group, { github });
    }
    /** Evaluates the mutating job's per-shard concurrency group for a matrix shard. */
    function shardGroupFor(github, matrix) {
        return evaluateTemplate(workflow.jobs.reconcile.concurrency.group, { github, matrix });
    }
    function contextFor(overrides) {
        return {
            event_name: overrides.event_name,
            run_id: overrides.run_id ?? 21057,
            event: overrides.event ?? {},
        };
    }
    it("keeps cancel-in-progress disabled at both levels", () => {
        expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
        expect(workflow.jobs.reconcile.concurrency["cancel-in-progress"]).toBe(false);
    });
    it("keys every single-PR event type for the same PR to the same workflow-level group", () => {
        const contexts = [
            contextFor({ event_name: "pull_request_target", event: { pull_request: { number: 1664 } } }),
            contextFor({ event_name: "pull_request_review", event: { pull_request: { number: 1664 } } }),
            // CodeRabbit status comments arrive as issue_comment events on the PR.
            contextFor({ event_name: "issue_comment", event: { issue: { number: 1664 } } }),
            contextFor({ event_name: "workflow_dispatch", event: { inputs: { pull_request_number: 1664 } } }),
        ];
        for (const context of contexts) {
            expect(workflowGroupFor(context)).toBe("label-pr-review-state-1664");
        }
    });
    it("keys different PRs to different workflow-level groups so unrelated triggers cannot starve a pending run", () => {
        // The #1707 regression: with one shared group, a trigger for PR B superseded
        // PR A's pending reconcile. Per-PR keys make that supersession impossible.
        const prA = contextFor({ event_name: "pull_request_target", event: { pull_request: { number: 1664 } } });
        const prB = contextFor({ event_name: "pull_request_target", event: { pull_request: { number: 1707 } } });
        const groupA = workflowGroupFor(prA);
        const groupB = workflowGroupFor(prB);
        expect(groupA).toBe("label-pr-review-state-1664");
        expect(groupB).toBe("label-pr-review-state-1707");
        expect(groupB).not.toBe(groupA);
    });
    it("keys issue comments by issue number, matching the PR group for the same numeric id", () => {
        // Issues and PRs share one GitHub number sequence, so an issue-comment run
        // can never collide with a different PR's group.
        const issueComment = contextFor({ event_name: "issue_comment", event: { issue: { number: 1707 } } });
        const prEvent = contextFor({ event_name: "pull_request_target", event: { pull_request: { number: 1707 } } });
        expect(workflowGroupFor(issueComment)).toBe(workflowGroupFor(prEvent));
    });
    it("keys workflow_run events by the unique triggering run id rather than a PR number", () => {
        // A workflow_run can reconcile several associated PRs; keying by the first
        // PR's number would let an unrelated event for that PR supersede the whole
        // run and starve the remaining PRs. The run id is unique per triggering
        // run, so multi-PR runs can neither supersede nor be superseded by
        // unrelated events.
        const multiPrRun = contextFor({
            event_name: "workflow_run",
            event: { workflow_run: { id: 35477088534, pull_requests: [{ number: 1664 }, { number: 1707 }] } },
        });
        expect(workflowGroupFor(multiPrRun)).toBe("label-pr-review-state-35477088534");
        expect(workflowGroupFor(multiPrRun)).not.toBe("label-pr-review-state-1664");
        expect(workflowGroupFor(multiPrRun)).not.toBe("label-pr-review-state-1707");
        const otherRun = contextFor({
            event_name: "workflow_run",
            event: { workflow_run: { id: 35477090001, pull_requests: [{ number: 1664 }] } },
        });
        expect(workflowGroupFor(otherRun)).toBe("label-pr-review-state-35477090001");
        expect(workflowGroupFor(otherRun)).not.toBe(workflowGroupFor(multiPrRun));
    });
    it("keys fork workflow runs without associated PRs by run id instead of falling through", () => {
        // Fork workflow_run events leave pull_requests empty; the run id key
        // inherently covers them so they never contend with other runs.
        const forkRun = contextFor({
            event_name: "workflow_run",
            event: { workflow_run: { id: 777000111, pull_requests: [] } },
        });
        expect(workflowGroupFor(forkRun)).toBe("label-pr-review-state-777000111");
        expect(workflowGroupFor(forkRun)).not.toBe("label-pr-review-state-21057");
    });
    it("shares a single sweep group for the hourly schedule and pushes to main", () => {
        const scheduled = contextFor({ event_name: "schedule" });
        const push = contextFor({ event_name: "push" });
        expect(workflowGroupFor(scheduled)).toBe("label-pr-review-state-sweep");
        expect(workflowGroupFor(push)).toBe("label-pr-review-state-sweep");
    });
    it("falls back to a unique per-run workflow-level group when no event field resolves", () => {
        const runA = contextFor({ event_name: "repository_dispatch", run_id: 101 });
        const runB = contextFor({ event_name: "repository_dispatch", run_id: 102 });
        expect(workflowGroupFor(runA)).toBe("label-pr-review-state-101");
        expect(workflowGroupFor(runB)).toBe("label-pr-review-state-102");
    });
    it("keys every mutating shard per PR in one shared job-level group namespace", () => {
        // The serialization point for a PR: direct-event shards, sweep-resolved
        // shards, and workflow_run-resolved shards must all map to the identical
        // job-level group so their non-atomic writes can never interleave.
        const triggerContexts = [
            contextFor({ event_name: "pull_request_target", event: { pull_request: { number: 1664 } } }),
            contextFor({ event_name: "issue_comment", event: { issue: { number: 1664 } } }),
            contextFor({ event_name: "workflow_dispatch", event: { inputs: { pull_request_number: 1664 } } }),
            contextFor({
                event_name: "workflow_run",
                event: { workflow_run: { id: 999, pull_requests: [{ number: 1664 }] } },
            }),
            contextFor({ event_name: "schedule" }),
            contextFor({ event_name: "push" }),
        ];
        for (const context of triggerContexts) {
            expect(shardGroupFor(context, { pr_number: 1664 })).toBe("label-pr-review-state-reconcile-1664");
        }
        expect(shardGroupFor(triggerContexts[0], { pr_number: 1707 })).toBe("label-pr-review-state-reconcile-1707");
        expect(shardGroupFor(triggerContexts[0], { pr_number: 1707 })).not.toBe("label-pr-review-state-reconcile-1664");
    });
    it("keeps workflow-level and job-level groups disjoint for every trigger path", () => {
        // Live regression (run 35548066989): for direct single-PR triggers the
        // shard group equaled the workflow-level group its own run held, and
        // GitHub failed the job at startup with no logs — concurrency groups are
        // one repo-wide namespace across workflow and job levels. The same
        // collision would apply to a workflow_run.id that numerically matches a
        // PR number. The `-reconcile-` infix makes the two levels disjoint.
        const contexts = [
            contextFor({ event_name: "pull_request_target", event: { pull_request: { number: 1664 } } }),
            contextFor({ event_name: "pull_request_review", event: { pull_request: { number: 1664 } } }),
            contextFor({ event_name: "issue_comment", event: { issue: { number: 1664 } } }),
            contextFor({ event_name: "workflow_dispatch", event: { inputs: { pull_request_number: 1664 } } }),
            // workflow_run.id numerically equal to the PR number: the exact
            // overlap the distinct namespace also has to cover.
            contextFor({
                event_name: "workflow_run",
                event: { workflow_run: { id: 1664, pull_requests: [{ number: 1664 }] } },
            }),
            contextFor({
                event_name: "workflow_run",
                event: { workflow_run: { id: 999, pull_requests: [{ number: 1664 }, { number: 1707 }] } },
            }),
            contextFor({ event_name: "schedule" }),
            contextFor({ event_name: "push" }),
        ];
        for (const context of contexts) {
            const workflowGroup = workflowGroupFor(context);
            // The disjointness is structural: workflow-level groups never carry
            // the reconcile infix that every shard group carries.
            expect(workflowGroup).not.toContain("-reconcile-");
            for (const prNumber of [1664, 1707, 1437, 999]) {
                expect(shardGroupFor(context, { pr_number: prNumber })).not.toBe(workflowGroup);
            }
        }
    });
    it("keys read-only fork review runs per-run at both levels so they cannot starve mutating runs", () => {
        // Fork pull_request_review runs get a read-only token (see isReadOnlyRun
        // in the reconcile script) and write nothing, so they must not hold the
        // PR-keyed groups whose newest-pending-wins could supersede a queued
        // mutating run for the same PR.
        const forkReview = contextFor({
            event_name: "pull_request_review",
            run_id: 606000111,
            event: {
                pull_request: {
                    number: 1664,
                    head: { repo: { full_name: "contributor/Zoo-Code" } },
                    base: { repo: { full_name: "Zoo-Code-Org/Zoo-Code" } },
                },
            },
        });
        const mutating = contextFor({ event_name: "issue_comment", event: { issue: { number: 1664 } } });
        expect(workflowGroupFor(forkReview)).toBe("label-pr-review-state-606000111");
        expect(workflowGroupFor(mutating)).toBe("label-pr-review-state-1664");
        expect(workflowGroupFor(forkReview)).not.toBe(workflowGroupFor(mutating));
        // The `-ro-` infix keeps the read-only shard group from ever numerically
        // colliding with a mutating shard group for the same PR.
        expect(shardGroupFor(forkReview, { pr_number: 1664 })).toBe("label-pr-review-state-reconcile-ro-606000111");
        expect(shardGroupFor(mutating, { pr_number: 1664 })).toBe("label-pr-review-state-reconcile-1664");
        expect(shardGroupFor(forkReview, { pr_number: 1664 })).not.toBe(shardGroupFor(mutating, { pr_number: 1664 }));
    });
    it("keeps same-repo review events PR-keyed at both levels", () => {
        const sameRepoReview = contextFor({
            event_name: "pull_request_review",
            event: {
                pull_request: {
                    number: 1664,
                    head: { repo: { full_name: "Zoo-Code-Org/Zoo-Code" } },
                    base: { repo: { full_name: "Zoo-Code-Org/Zoo-Code" } },
                },
            },
        });
        expect(workflowGroupFor(sameRepoReview)).toBe("label-pr-review-state-1664");
        expect(shardGroupFor(sameRepoReview, { pr_number: 1664 })).toBe("label-pr-review-state-reconcile-1664");
    });
    it("fails toward run-scoped groups when review head repository metadata is missing", () => {
        // A missing head.repo cannot be proven same-repo, so the guard treats the
        // run as read-only-safe (run-scoped) rather than PR-keyed.
        const missingHead = contextFor({
            event_name: "pull_request_review",
            run_id: 606000222,
            event: {
                pull_request: {
                    number: 1664,
                    base: { repo: { full_name: "Zoo-Code-Org/Zoo-Code" } },
                },
            },
        });
        expect(workflowGroupFor(missingHead)).toBe("label-pr-review-state-606000222");
        expect(shardGroupFor(missingHead, { pr_number: 1664 })).toBe("label-pr-review-state-reconcile-ro-606000222");
    });
    it("keeps the empty-resolution shard fallback unique per run", () => {
        const runA = contextFor({
            event_name: "workflow_run",
            run_id: 555000111,
            event: { workflow_run: { id: 1, pull_requests: [] } },
        });
        const runB = contextFor({
            event_name: "workflow_run",
            run_id: 555000222,
            event: { workflow_run: { id: 2, pull_requests: [] } },
        });
        const groupA = shardGroupFor(runA, { pr_number: null });
        const groupB = shardGroupFor(runB, { pr_number: null });
        expect(groupA).toBe("label-pr-review-state-reconcile-555000111");
        expect(groupB).toBe("label-pr-review-state-reconcile-555000222");
        expect(groupA).not.toBe(groupB);
        expect(groupA).not.toBe("label-pr-review-state-reconcile-1664");
    });
    it("fans out one serialized shard per resolved PR", () => {
        expect(workflow.jobs.reconcile.needs).toBe("resolve");
        expect(workflow.jobs.reconcile.strategy["fail-fast"]).toBe(false);
        expect(String(workflow.jobs.reconcile.strategy.matrix.pr_number)).toContain("fromJSON(needs.resolve.outputs.pr_numbers)");
        expect(String(workflow.jobs.resolve.outputs.pr_numbers)).toContain("steps.resolve.outputs.pr_numbers");
        expect(String(workflow.jobs.reconcile.env.PR_NUMBER)).toContain("matrix.pr_number");
        expect(String(workflow.jobs.reconcile.if)).toContain("needs.resolve.outputs.pr_numbers != '[]'");
    });
    it("logs the resolved concurrency group once per job", async () => {
        // A queue-superseded run leaves no other trace; both jobs log their group.
        // Drift guard: the logged env expressions mirror the group expressions.
        const normalize = (value) => String(value).replace(/\s+/g, " ").trim();
        expect(normalize(workflow.jobs.resolve.env.CONCURRENCY_GROUP)).toBe(normalize(workflow.concurrency.group));
        expect(normalize(workflow.jobs.reconcile.env.CONCURRENCY_GROUP)).toBe(normalize(workflow.jobs.reconcile.concurrency.group));
        const resolution = await runResolve({ eventName: "pull_request_target" });
        expect(resolution.info).toHaveBeenCalledWith("Concurrency group: label-pr-review-state-1437");
        const result = await runWorkflow();
        expect(result.info).toHaveBeenCalledWith("Concurrency group: label-pr-review-state-reconcile-1437");
    });
    it("resolves a direct single-PR event to one shard carrying the shared per-PR group", async () => {
        const resolution = await runResolve({ eventName: "pull_request_target" });
        expect(resolution.prNumbers()).toEqual([1437]);
        const context = contextFor({ event_name: "pull_request_target", event: { pull_request: { number: 1437 } } });
        expect(shardGroupFor(context, { pr_number: resolution.prNumbers()?.[0] })).toBe("label-pr-review-state-reconcile-1437");
    });
    it("resolves a sweep to one shard per open PR, each serializing with direct runs for that PR", async () => {
        const resolution = await runResolve({ eventName: "schedule", openPrNumbers: [1664, 1665, 1666] });
        expect(resolution.prNumbers()).toEqual([1664, 1665, 1666]);
        const sweepContext = contextFor({ event_name: "schedule" });
        const groups = (resolution.prNumbers() ?? []).map((prNumber) => shardGroupFor(sweepContext, { pr_number: prNumber }));
        expect(groups).toEqual([
            "label-pr-review-state-reconcile-1664",
            "label-pr-review-state-reconcile-1665",
            "label-pr-review-state-reconcile-1666",
        ]);
        // A direct event for one of those PRs lands in the identical group, so the
        // sweep shard and the direct shard serialize instead of racing.
        const directContext = contextFor({
            event_name: "pull_request_target",
            event: { pull_request: { number: 1665 } },
        });
        expect(shardGroupFor(directContext, { pr_number: 1665 })).toBe(groups[1]);
    });
    it("resolves every PR associated with a multi-PR workflow run", async () => {
        const resolution = await runResolve({ eventName: "workflow_run", workflowRunPrNumbers: [1664, 1707] });
        expect(resolution.prNumbers()).toEqual([1664, 1707]);
        const context = contextFor({
            event_name: "workflow_run",
            event: { workflow_run: { id: 123456, pull_requests: [{ number: 1664 }, { number: 1707 }] } },
        });
        expect(workflowGroupFor(context)).toBe("label-pr-review-state-123456");
        expect(shardGroupFor(context, { pr_number: 1664 })).toBe("label-pr-review-state-reconcile-1664");
        expect(shardGroupFor(context, { pr_number: 1707 })).toBe("label-pr-review-state-reconcile-1707");
    });
    it("demonstrates the stale-overwrite race that per-PR shard serialization prevents", async () => {
        // The reconcile script is intentionally non-atomic: it reads CI, reviews,
        // labels, and the guide comment, then writes the gate status, labels, and
        // guide. Two shards for the same PR running concurrently can interleave
        // those reads and writes. This simulates the interleave deterministically:
        // a shard working from a stale snapshot lands its writes after a fresher
        // shard and clobbers the newer gate status and guide comment. The shared
        // job-level group keyed per PR is what makes that interleave impossible
        // in production.
        const sharedState = {
            labels: new Set(["awaiting-coderabbit"]),
            guide: { body: null },
            gate: { status: null },
        };
        // Fresher shard: CI is green and automated review approved the head commit.
        const fresh = await runWorkflow({
            sharedState,
            labels: ["awaiting-coderabbit"],
            reviews: [
                {
                    login: "coderabbitai[bot]",
                    type: "Bot",
                    state: "APPROVED",
                    submittedAt: REVIEWED_AT,
                },
            ],
        });
        expect(fresh.setFailed).not.toHaveBeenCalled();
        expect(sharedState.labels.has("awaiting-maintainer")).toBe(true);
        expect(sharedState.labels.has("awaiting-coderabbit")).toBe(false);
        expect(sharedState.gate.status?.state).toBe("success");
        expect(sharedState.guide.body).toContain("Awaiting fresh human maintainer");
        // Stale shard: its snapshot still shows CI pending, so its writes land on
        // top of the fresher shard's gate status and guide comment.
        const stale = await runWorkflow({
            sharedState,
            labels: ["awaiting-coderabbit"],
            requiredStatus: "in_progress",
        });
        expect(stale.setFailed).not.toHaveBeenCalled();
        expect(sharedState.gate.status?.state).toBe("pending");
        expect(sharedState.gate.status?.description).toContain("Wait for required CI checks");
        expect(sharedState.guide.body).toContain("Wait for required CI checks");
        // Both shards map to the identical job-level group for this PR, so GitHub
        // serializes them (one running per group, newest pending wins) and this
        // interleaving cannot occur in production.
        const directContext = contextFor({
            event_name: "pull_request_target",
            event: { pull_request: { number: 1437 } },
        });
        const sweepContext = contextFor({ event_name: "schedule" });
        expect(shardGroupFor(directContext, { pr_number: 1437 })).toBe("label-pr-review-state-reconcile-1437");
        expect(shardGroupFor(sweepContext, { pr_number: 1437 })).toBe(shardGroupFor(directContext, { pr_number: 1437 }));
    });
    it("tolerates duplicate-payload label-creation races between concurrent shards", async () => {
        const result = await runWorkflow({
            existingRepoLabels: [],
            createLabelStatus: 422,
            createLabelErrors: [{ code: "already_exists", field: "name" }],
        });
        expect(result.listLabelsForRepo).toHaveBeenCalledTimes(1);
        // All five definitions race; every duplicate payload is tolerated.
        expect(result.createLabel).toHaveBeenCalledTimes(5);
        expect(result.addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ["coderabbit-review-active"] }));
        expect(result.setFailed).not.toHaveBeenCalled();
    });
    it("fails the shard for non-duplicate label creation errors", async () => {
        await expect(runWorkflow({
            existingRepoLabels: [],
            createLabelStatus: 422,
            createLabelErrors: [{ code: "invalid", field: "color" }],
        })).rejects.toThrow("Create label failed");
        await expect(runWorkflow({ existingRepoLabels: [], createLabelStatus: 422 })).rejects.toThrow("Create label failed");
    });
});
//# sourceMappingURL=pr-review-state-workflow.test.js.map