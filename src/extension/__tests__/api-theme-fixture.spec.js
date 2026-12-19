import { describe, expect, it, vi } from "vitest";
import { API } from "../api";
import { makeClineProviderFactory } from "../../test-utils/provider";
vi.mock("@roo-code/ipc", () => ({
    IpcServer: class {
    },
}));
describe("API - theme fixture probe", () => {
    it("delegates capture to the sidebar provider", async () => {
        const fixture = {
            themeId: "Default Dark Modern",
            bodyClass: "vscode-dark",
            variables: { "--vscode-foreground": "#cccccc" },
        };
        const requestWebviewThemeFixture = vi.fn().mockResolvedValue(fixture);
        const provider = {
            context: {},
            on: vi.fn(),
            requestWebviewThemeFixture,
        };
        const outputChannel = { appendLine: vi.fn() };
        const api = new API(outputChannel, provider, makeClineProviderFactory());
        await expect(api.captureWebviewThemeFixture()).resolves.toEqual(fixture);
        expect(requestWebviewThemeFixture).toHaveBeenCalledOnce();
    });
    it("exposes the current announcement id for deterministic test setup", () => {
        const provider = {
            context: {},
            on: vi.fn(),
            latestAnnouncementId: "current-announcement",
        };
        const outputChannel = { appendLine: vi.fn() };
        const api = new API(outputChannel, provider, makeClineProviderFactory());
        expect(api.getLatestAnnouncementId()).toBe("current-announcement");
    });
});
//# sourceMappingURL=api-theme-fixture.spec.js.map