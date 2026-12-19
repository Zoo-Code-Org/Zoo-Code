import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { API } from "../api";
import { Terminal } from "../../integrations/terminal/Terminal";
import { TerminalRegistry } from "../../integrations/terminal/TerminalRegistry";
import { makeClineProviderFactory } from "../../test-utils/provider";
vi.mock("@roo-code/ipc", () => ({
    IpcServer: class {
    },
}));
describe("API - terminal profile", () => {
    let api;
    beforeEach(() => {
        const outputChannel = { appendLine: vi.fn() };
        const provider = {
            context: {},
            on: vi.fn(),
        };
        Terminal.setTerminalProfile(undefined);
        api = new API(outputChannel, provider, makeClineProviderFactory());
    });
    afterEach(() => {
        Terminal.setTerminalProfile(undefined);
        vi.restoreAllMocks();
    });
    it("closes idle terminals only when the normalized profile changes", () => {
        const closeIdleTerminalsSpy = vi
            .spyOn(TerminalRegistry, "closeIdleTerminals")
            .mockImplementation(function () { });
        api.setTerminalProfile(" Git Bash ");
        api.setTerminalProfile("Git Bash");
        expect(Terminal.getTerminalProfile()).toBe("Git Bash");
        expect(closeIdleTerminalsSpy).toHaveBeenCalledTimes(1);
    });
});
//# sourceMappingURL=api-terminal-profile.spec.js.map