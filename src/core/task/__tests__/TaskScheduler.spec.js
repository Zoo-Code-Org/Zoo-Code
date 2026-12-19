import { TaskScheduler } from "../TaskScheduler";
const stubTask = () => ({});
describe("TaskScheduler", () => {
    it("runs a task immediately when a permit is available", async () => {
        const scheduler = new TaskScheduler(1);
        let ran = false;
        await scheduler.schedule(stubTask(), async () => {
            ran = true;
        });
        expect(ran).toBe(true);
    });
    it("queues a second task at maxConcurrency=1 until the first completes", async () => {
        const scheduler = new TaskScheduler(1);
        const order = [];
        let resolveFirst;
        const first = scheduler.schedule(stubTask(), () => new Promise((res) => (resolveFirst = res)));
        // Give the microtask queue a chance to acquire the permit.
        await Promise.resolve();
        expect(scheduler.waiting).toBe(0);
        const second = scheduler.schedule(stubTask(), async () => {
            order.push(2);
        });
        await Promise.resolve();
        expect(scheduler.waiting).toBe(1);
        order.push(1);
        resolveFirst();
        await first;
        await second;
        expect(order).toEqual([1, 2]);
    });
    it("allows two tasks in parallel at maxConcurrency=2", async () => {
        const scheduler = new TaskScheduler(2);
        const running = [];
        let resolveA;
        let resolveB;
        const a = scheduler.schedule(stubTask(), () => new Promise((res) => (resolveA = res)));
        const b = scheduler.schedule(stubTask(), () => new Promise((res) => (resolveB = res)));
        // Two microtask ticks: one for sem.acquire() in each schedule() call.
        await Promise.resolve();
        await Promise.resolve();
        expect(scheduler.waiting).toBe(0);
        expect(resolveA).toBeDefined();
        expect(resolveB).toBeDefined();
        running.push(1, 2);
        resolveA();
        resolveB();
        await Promise.all([a, b]);
        expect(running).toEqual([1, 2]);
    });
    it("releases the permit even when the run function throws", async () => {
        const scheduler = new TaskScheduler(1);
        await expect(scheduler.schedule(stubTask(), async () => {
            throw new Error("boom");
        })).rejects.toThrow("boom");
        // Permit must have been released — next task should run immediately.
        let ran = false;
        await scheduler.schedule(stubTask(), async () => {
            ran = true;
        });
        expect(ran).toBe(true);
    });
    it("cancelQueued() rejects waiting tasks without affecting the running one", async () => {
        const scheduler = new TaskScheduler(1);
        let resolveRunning;
        const running = scheduler.schedule(stubTask(), () => new Promise((res) => (resolveRunning = res)));
        await Promise.resolve();
        const errors = [];
        const queued = scheduler.schedule(stubTask(), async () => { }).catch((e) => errors.push(e));
        await Promise.resolve();
        expect(scheduler.waiting).toBe(1);
        scheduler.cancelQueued();
        expect(scheduler.waiting).toBe(0);
        await queued;
        expect(errors).toHaveLength(1);
        // Running task is unaffected.
        resolveRunning();
        await expect(running).resolves.toBeUndefined();
    });
    it("skips run() and releases permit when task is aborted before admission", async () => {
        const scheduler = new TaskScheduler(1);
        let resolveFirst;
        const first = scheduler.schedule(stubTask(), () => new Promise((res) => (resolveFirst = res)));
        await Promise.resolve();
        const abortedTask = { abort: true, abandoned: false };
        let ran = false;
        const queued = scheduler.schedule(abortedTask, async () => {
            ran = true;
        });
        await Promise.resolve();
        expect(scheduler.waiting).toBe(1);
        resolveFirst();
        await Promise.all([first, queued]);
        expect(ran).toBe(false);
        // Permit must be released — a subsequent task can run immediately.
        let next = false;
        await scheduler.schedule(stubTask(), async () => {
            next = true;
        });
        expect(next).toBe(true);
    });
    it("skips run() and releases permit when task is abandoned before admission", async () => {
        const scheduler = new TaskScheduler(1);
        let resolveFirst;
        const first = scheduler.schedule(stubTask(), () => new Promise((res) => (resolveFirst = res)));
        await Promise.resolve();
        const abandonedTask = { abort: false, abandoned: true };
        let ran = false;
        const queued = scheduler.schedule(abandonedTask, async () => {
            ran = true;
        });
        await Promise.resolve();
        resolveFirst();
        await Promise.all([first, queued]);
        expect(ran).toBe(false);
    });
    it("defaults to maxConcurrency=1", async () => {
        const scheduler = new TaskScheduler();
        let resolveFirst;
        const first = scheduler.schedule(stubTask(), () => new Promise((res) => (resolveFirst = res)));
        await Promise.resolve();
        const second = scheduler.schedule(stubTask(), async () => { });
        await Promise.resolve();
        expect(scheduler.waiting).toBe(1);
        resolveFirst();
        await Promise.all([first, second]);
    });
});
//# sourceMappingURL=TaskScheduler.spec.js.map