import { ClineProvider } from "../../core/webview/ClineProvider";
import { TaskRegistry } from "../../core/task/TaskRegistry";
/**
 * Augments a plain stub object with the instance fields and bound methods that
 * ClineProvider methods read from `this` (runDelegationTransition,
 * cancelledDelegationChildIds and taskHistoryStore),
 * so tests can call private ClineProvider methods against a plain object
 * without instantiating a real ClineProvider.
 *
 * Pass `tasks` (array of Task mocks) to pre-seed the registry in stack order.
 * The legacy `clineStack` key is accepted and converted automatically.
 */
export function makeProviderStub(stub) {
    const s = stub;
    const proto = ClineProvider.prototype;
    s.cancelledDelegationChildIds ??= new Set();
    s.log ??= vi.fn();
    s.taskHistoryStore ??= { get: () => undefined };
    s.taskHistoryStore.invalidate ??= async () => { };
    s.taskScheduler ??= { schedule: async (_task, run) => run() };
    // Convert legacy clineStack array into a TaskRegistry
    if (!s.taskRegistry) {
        const registry = new TaskRegistry();
        const seed = s.clineStack ?? s.tasks ?? [];
        for (const t of seed)
            registry.push(t);
        s.taskRegistry = registry;
    }
    delete s.clineStack;
    s.runDelegationTransition ??= proto.runDelegationTransition.bind(s);
    s.removeClineFromStack ??= proto.removeClineFromStack.bind(s);
    s.evictCurrentTask ??= proto.evictCurrentTask.bind(s);
    return s;
}
//# sourceMappingURL=provider-stub.js.map