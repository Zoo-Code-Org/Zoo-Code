import { describe, expect, it } from "vitest";
import { computeNextCronRun, parseCronExpression, ScheduleService } from "../ScheduleService";
function createMemoryStore(initial = []) {
    const map = new Map([["zooCode.schedules.v1", initial]]);
    return {
        get(key, defaultValue) {
            return (map.has(key) ? map.get(key) : defaultValue);
        },
        update(key, value) {
            map.set(key, value);
        },
    };
}
describe("ScheduleService", () => {
    it("parses valid 5-field cron expressions and rejects malformed ones", () => {
        const parsed = parseCronExpression("*/15 9-17 * 1,6 0,7");
        expect(parsed.minutes.has(0)).toBe(true);
        expect(parsed.minutes.has(15)).toBe(true);
        expect(parsed.hours.has(9)).toBe(true);
        expect(parsed.hours.has(18)).toBe(false);
        expect(parsed.daysOfWeek.has(0)).toBe(true);
        expect(() => parseCronExpression("* * *")).toThrow(/5-field/);
        expect(() => parseCronExpression("99 * * * *")).toThrow(/out of bounds/);
    });
    it("computes next cron execution strictly after current time", () => {
        const base = new Date(2026, 11, 14, 10, 12, 30).getTime();
        const next = computeNextCronRun("15 10 * * *", base);
        const d = new Date(next);
        expect(d.getHours()).toBe(10);
        expect(d.getMinutes()).toBe(15);
    });
    it("fires one-shot timers, enforces maxIterations on crons, and persists across reloads", async () => {
        let now = 1_700_000_000_000;
        const store = createMemoryStore();
        const triggered = [];
        const service = new ScheduleService(store, (job) => {
            triggered.push(`${job.id}:${job.prompt}:${job.runCount}`);
        }, () => now);
        const timerJob = await service.create({ prompt: "Check build", delaySeconds: 30 });
        const cronJob = await service.create({
            prompt: "Hourly digest",
            cronExpression: "* * * * *",
            maxIterations: 2,
        });
        expect(service.list()).toHaveLength(2);
        now += 65_000;
        await service.processDueJobs();
        expect(triggered.some((entry) => entry.includes("Check build:1"))).toBe(true);
        expect(triggered.some((entry) => entry.includes("Hourly digest:1"))).toBe(true);
        expect(service.list().map((j) => j.id)).toEqual([cronJob.id]);
        // Second instance reloads persisted cron job cleanly.
        service.dispose();
        const reloaded = new ScheduleService(store, (job) => {
            triggered.push(`reloaded:${job.id}:${job.runCount}`);
        }, () => now);
        expect(reloaded.list()).toHaveLength(1);
        expect(reloaded.list()[0].id).toBe(cronJob.id);
        now += 65_000;
        await reloaded.processDueJobs();
        expect(reloaded.list()).toHaveLength(0); // maxIterations=2 reached and removed
        expect(timerJob.kind).toBe("timer");
        reloaded.dispose();
    });
});
//# sourceMappingURL=ScheduleService.spec.js.map