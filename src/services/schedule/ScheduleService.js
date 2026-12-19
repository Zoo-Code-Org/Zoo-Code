import * as crypto from "crypto";
const STORAGE_KEY = "zooCode.schedules.v1";
const MAX_TIMER_CHUNK_MS = 60_000;
const MIN_DELAY_SECONDS = 1;
const MAX_DELAY_SECONDS = 7 * 24 * 60 * 60;
function parseCronField(field, min, max, normalizeSevenToZero = false) {
    const result = new Set();
    const parts = field.split(",");
    if (parts.length === 0 || parts.some((p) => !p.trim())) {
        throw new Error(`Invalid cron field '${field}'.`);
    }
    for (const rawPart of parts) {
        const part = rawPart.trim();
        const [rangeExpr, stepExpr] = part.split("/");
        if (part.split("/").length > 2) {
            throw new Error(`Invalid cron step syntax '${part}'.`);
        }
        const step = stepExpr === undefined ? 1 : Number.parseInt(stepExpr, 10);
        if (!Number.isInteger(step) || step <= 0) {
            throw new Error(`Invalid cron step '${stepExpr}' in '${part}'.`);
        }
        let start;
        let end;
        if (rangeExpr === "*") {
            start = min;
            end = max;
        }
        else if (rangeExpr.includes("-")) {
            const bounds = rangeExpr.split("-");
            if (bounds.length !== 2) {
                throw new Error(`Invalid cron range '${rangeExpr}'.`);
            }
            start = Number.parseInt(bounds[0], 10);
            end = Number.parseInt(bounds[1], 10);
        }
        else {
            start = Number.parseInt(rangeExpr, 10);
            end = stepExpr === undefined ? start : max;
        }
        const effectiveMax = normalizeSevenToZero ? 7 : max;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > effectiveMax || start > end) {
            throw new Error(`Cron value '${part}' is out of bounds [${min}..${effectiveMax}].`);
        }
        for (let v = start; v <= end; v += step) {
            result.add(normalizeSevenToZero && v === 7 ? 0 : v);
        }
    }
    return result;
}
export function parseCronExpression(expr) {
    const parts = expr.trim().split(/\s+/);
    if (parts.length !== 5) {
        throw new Error(`Expected 5-field cron expression (minute hour dom month dow), got '${expr}'.`);
    }
    return {
        minutes: parseCronField(parts[0], 0, 59),
        hours: parseCronField(parts[1], 0, 23),
        daysOfMonth: parseCronField(parts[2], 1, 31),
        months: parseCronField(parts[3], 1, 12),
        daysOfWeek: parseCronField(parts[4], 0, 6, true),
    };
}
export function computeNextCronRun(expr, afterMs) {
    const parsed = parseCronExpression(expr);
    // Start scanning on the next whole minute strictly after `afterMs`.
    const start = new Date(afterMs);
    start.setSeconds(0, 0);
    let candidateMs = start.getTime() + 60_000;
    const maxScanMinutes = 366 * 24 * 60;
    for (let i = 0; i < maxScanMinutes; i++) {
        const d = new Date(candidateMs);
        if (parsed.minutes.has(d.getMinutes()) &&
            parsed.hours.has(d.getHours()) &&
            parsed.daysOfMonth.has(d.getDate()) &&
            parsed.months.has(d.getMonth() + 1) &&
            parsed.daysOfWeek.has(d.getDay())) {
            return candidateMs;
        }
        candidateMs += 60_000;
    }
    throw new Error(`No matching run time found within 366 days for cron '${expr}'.`);
}
export class ScheduleService {
    store;
    onTrigger;
    now;
    jobs = new Map();
    timer;
    disposed = false;
    loaded = false;
    constructor(store, onTrigger, now = () => Date.now()) {
        this.store = store;
        this.onTrigger = onTrigger;
        this.now = now;
        this.loadFromStore();
        this.armNextTick();
    }
    loadFromStore() {
        if (this.loaded)
            return;
        this.loaded = true;
        const saved = this.store?.get(STORAGE_KEY, []);
        if (!Array.isArray(saved))
            return;
        const currentMs = this.now();
        for (const item of saved) {
            if (!item || typeof item.id !== "string" || typeof item.prompt !== "string")
                continue;
            // Drop stale one-shot timers from an older session; refresh overdue cron to next future tick.
            if (item.kind === "timer" && item.nextRunAt <= currentMs) {
                continue;
            }
            if (item.kind === "cron" && item.nextRunAt <= currentMs) {
                try {
                    item.nextRunAt = computeNextCronRun(item.cronExpression || "", currentMs);
                }
                catch {
                    continue;
                }
            }
            this.jobs.set(item.id, item);
        }
    }
    async persist() {
        if (!this.store)
            return;
        await Promise.resolve(this.store.update(STORAGE_KEY, Array.from(this.jobs.values())));
    }
    armNextTick() {
        if (this.disposed)
            return;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        if (this.jobs.size === 0)
            return;
        let earliest = Infinity;
        for (const job of this.jobs.values()) {
            if (job.nextRunAt < earliest) {
                earliest = job.nextRunAt;
            }
        }
        if (!Number.isFinite(earliest))
            return;
        const delayMs = Math.min(Math.max(250, earliest - this.now()), MAX_TIMER_CHUNK_MS);
        this.timer = setTimeout(() => {
            void this.processDueJobs();
        }, delayMs);
        if (typeof this.timer.unref === "function") {
            this.timer.unref();
        }
    }
    async processDueJobs() {
        if (this.disposed)
            return;
        const currentMs = this.now();
        const due = [];
        let mutated = false;
        for (const [id, job] of this.jobs.entries()) {
            if (job.nextRunAt > currentMs)
                continue;
            const nextRunCount = job.runCount + 1;
            const snapshot = { ...job, runCount: nextRunCount };
            due.push(snapshot);
            mutated = true;
            const exhausted = job.kind === "timer" || (typeof job.maxIterations === "number" && nextRunCount >= job.maxIterations);
            if (exhausted) {
                this.jobs.delete(id);
            }
            else if (job.kind === "cron" && job.cronExpression) {
                job.runCount = nextRunCount;
                job.nextRunAt = computeNextCronRun(job.cronExpression, currentMs);
            }
        }
        if (mutated) {
            await this.persist();
        }
        this.armNextTick();
        for (const job of due) {
            try {
                await this.onTrigger(job);
            }
            catch (error) {
                console.error(`[ScheduleService] Failed executing schedule ${job.id}:`, error);
            }
        }
    }
    async create(input) {
        const prompt = input.prompt.trim();
        if (!prompt) {
            throw new Error("Schedule prompt must not be empty.");
        }
        const hasDelay = typeof input.delaySeconds === "number";
        const hasCron = typeof input.cronExpression === "string" && input.cronExpression.trim().length > 0;
        if (hasDelay === hasCron) {
            throw new Error("Specify exactly one of delay_seconds or cron_expression.");
        }
        const createdAt = this.now();
        let nextRunAt;
        let kind;
        if (hasDelay) {
            const delaySec = Math.round(input.delaySeconds);
            if (delaySec < MIN_DELAY_SECONDS || delaySec > MAX_DELAY_SECONDS) {
                throw new Error(`delay_seconds must be between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS}.`);
            }
            kind = "timer";
            nextRunAt = createdAt + delaySec * 1000;
        }
        else {
            kind = "cron";
            nextRunAt = computeNextCronRun(input.cronExpression.trim(), createdAt);
        }
        const job = {
            id: `sched-${crypto.randomUUID().slice(0, 8)}`,
            kind,
            prompt,
            ...(hasDelay ? { delaySeconds: Math.round(input.delaySeconds) } : {}),
            ...(hasCron ? { cronExpression: input.cronExpression.trim() } : {}),
            ...(typeof input.maxIterations === "number" && input.maxIterations > 0
                ? { maxIterations: Math.round(input.maxIterations) }
                : {}),
            runCount: 0,
            nextRunAt,
            createdAt,
            ...(input.taskId ? { taskId: input.taskId } : {}),
        };
        this.jobs.set(job.id, job);
        await this.persist();
        this.armNextTick();
        return { ...job };
    }
    list() {
        return Array.from(this.jobs.values())
            .map((j) => ({ ...j }))
            .sort((a, b) => a.nextRunAt - b.nextRunAt);
    }
    async cancel(id) {
        const removed = this.jobs.delete(id);
        if (removed) {
            await this.persist();
            this.armNextTick();
        }
        return removed;
    }
    dispose() {
        this.disposed = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
}
//# sourceMappingURL=ScheduleService.js.map