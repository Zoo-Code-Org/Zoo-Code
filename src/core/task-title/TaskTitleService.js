import { fallbackTitle, generateTaskTitle } from "./generateTaskTitle";
export const TASK_TITLE_MAX_CONCURRENT = 2;
/**
 * Generates a short display title for new root tasks in the background, after the task's first
 * API response. It never blocks the task, never reports errors to the chat, and never touches
 * the rate-limit clock. Titles are written only through `setAutoTitle`, which re-checks the
 * persisted record under the store lock.
 */
export class TaskTitleService {
    deps;
    candidates = new Map();
    jobs = new Map();
    queue = [];
    running = 0;
    disposed = false;
    constructor(deps) {
        this.deps = deps;
    }
    /** Register a newly created task. Resumed tasks and subtasks are never candidates. */
    onTaskCreated(task) {
        if (this.disposed || task.parentTaskId || this.deps.getHistoryItem(task.taskId)) {
            return;
        }
        // Copy the fields so an unscheduled candidate does not keep the live task alive.
        const { taskId, parentTaskId, apiConfiguration } = task;
        this.candidates.set(taskId, { taskId, parentTaskId, apiConfiguration });
    }
    /**
     * Drop a task that left the stack before its first API usage. A title request that is already
     * scheduled keeps running, so switching tasks does not lose it.
     */
    forget(taskId) {
        this.candidates.delete(taskId);
    }
    /** Called on every token-usage update; schedules once, after the first real API usage. */
    onTokenUsageUpdated(taskId, tokenUsage) {
        if (tokenUsage.totalTokensIn > 0) {
            this.schedule(taskId);
        }
    }
    schedule(taskId) {
        const task = this.candidates.get(taskId);
        if (this.disposed || !task) {
            return;
        }
        this.candidates.delete(taskId);
        const job = { taskId, task, controller: new AbortController() };
        this.jobs.set(taskId, job);
        this.queue.push(job);
        this.drain();
    }
    /**
     * "user": stop the request and record the free fallback title.
     * "deleted": stop the request and record nothing.
     */
    cancel(taskId, reason) {
        this.candidates.delete(taskId);
        const job = this.jobs.get(taskId);
        if (!job || job.cancelReason) {
            return;
        }
        job.cancelReason = reason;
        job.controller.abort();
        const queuedAt = this.queue.indexOf(job);
        if (queuedAt >= 0) {
            this.queue.splice(queuedAt, 1);
            this.jobs.delete(taskId);
            if (reason === "user") {
                void this.finishQueuedCancellation(job);
            }
        }
    }
    dispose() {
        this.disposed = true;
        this.candidates.clear();
        this.queue.length = 0;
        for (const job of this.jobs.values()) {
            job.cancelReason = "disposed";
            job.controller.abort();
        }
        this.jobs.clear();
    }
    drain() {
        while (this.running < TASK_TITLE_MAX_CONCURRENT) {
            const job = this.queue.shift();
            if (!job) {
                return;
            }
            this.running++;
            void this.run(job)
                .catch((error) => this.log(`[TaskTitleService] ${job.taskId}: ${errorMessage(error)}`))
                .finally(() => {
                this.running--;
                if (this.jobs.get(job.taskId) === job) {
                    this.jobs.delete(job.taskId);
                }
                this.drain();
            });
        }
    }
    async finishQueuedCancellation(job) {
        try {
            const prepared = await this.prepare(job);
            if (prepared) {
                await this.record(job.taskId, fallbackTitle(prepared.prompt));
            }
        }
        catch (error) {
            this.log(`[TaskTitleService] ${job.taskId}: ${errorMessage(error)}`);
        }
    }
    /** Runs the pre-flight checks; `undefined` means nothing should be generated or recorded. */
    async prepare(job) {
        const settings = await this.deps.getSettings();
        if (!settings.enabled) {
            return undefined;
        }
        const item = this.deps.getHistoryItem(job.taskId);
        if (!item || item.title || item.autoTitle) {
            return undefined;
        }
        return { prompt: item.task, settings };
    }
    async run(job) {
        const prepared = await this.prepare(job);
        if (!prepared || isDropped(job)) {
            return;
        }
        const { prompt, settings } = prepared;
        const taskProfile = job.task.apiConfiguration;
        let title;
        // A failed profile lookup or policy check falls through to the fallback title, like a failed request.
        try {
            const titleProfile = settings.apiConfigId ? await this.deps.resolveProfile(settings.apiConfigId) : undefined;
            const profile = titleProfile ?? taskProfile;
            const rateLimited = (taskProfile.rateLimitSeconds ?? 0) > 0 || (titleProfile?.rateLimitSeconds ?? 0) > 0;
            // Checked per request: the organization policy may have changed since the task started.
            // Cancellation is re-checked after the await so a cancel during the check sends no request.
            if (!rateLimited && (await this.deps.isProfileAllowed(profile)) && !job.cancelReason) {
                title = await (this.deps.generate ?? generateTaskTitle)({
                    profile,
                    prompt,
                    customSupportPrompts: settings.customSupportPrompts,
                    signal: job.controller.signal,
                });
            }
        }
        catch (error) {
            this.log(`[TaskTitleService] ${job.taskId}: title request failed: ${errorMessage(error)}`);
        }
        if (isDropped(job)) {
            return;
        }
        // A late result after a user cancellation is discarded in favor of the free fallback.
        await this.record(job.taskId, (!job.controller.signal.aborted && title) || fallbackTitle(prompt));
    }
    async record(taskId, title) {
        if (this.disposed || !title.trim()) {
            return;
        }
        await this.deps.setAutoTitle(taskId, title);
    }
    log(message) {
        this.deps.log?.(message);
    }
}
/** Cancelled by deletion or disposal: nothing may be recorded for the task. */
function isDropped(job) {
    return job.cancelReason === "deleted" || job.cancelReason === "disposed";
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=TaskTitleService.js.map