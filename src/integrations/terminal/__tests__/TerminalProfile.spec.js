// npx vitest run src/integrations/terminal/__tests__/TerminalProfile.spec.ts
import { existsSync } from "fs";
import * as vscode from "vscode";
import { restoreGlobals } from "../../../test-utils/reset";
import { Terminal } from "../Terminal";
import { TerminalRegistry } from "../TerminalRegistry";
import { ShellIntegrationManager } from "../ShellIntegrationManager";
vi.mock("execa", () => ({
    execa: vi.fn(),
}));
vi.mock("fs", () => ({
    existsSync: vi.fn(() => false),
}));
const mockedExistsSync = existsSync;
// WorkspaceConfiguration double: provides only the members these suites read.
const makeWorkspaceConfig = (config) => config;
describe("Terminal VS Code terminal profile (#277)", () => {
    // createTerminal is overloaded; MockInstance keeps the spy's overload set.
    let createTerminalSpy;
    // vscode.Terminal double provides shellIntegration.executeCommand plus lifecycle stubs.
    const mockTerminal = () => ({
        exitStatus: undefined,
        name: "Roo Code",
        processId: Promise.resolve(123),
        creationOptions: {},
        state: { isInteractedWith: true },
        dispose: vi.fn(),
        hide: vi.fn(),
        show: vi.fn(),
        sendText: vi.fn(),
        shellIntegration: { executeCommand: vi.fn() },
    });
    // Helper to stub `terminal.integrated.profiles.<platform>` config reads.
    const stubProfiles = (profilesByPlatform, workspaceProfilesByPlatform = {}) => {
        vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
            if (section === "terminal.integrated.profiles") {
                return makeWorkspaceConfig({
                    inspect: (platformKey) => ({
                        defaultValue: profilesByPlatform[platformKey],
                        workspaceValue: workspaceProfilesByPlatform[platformKey],
                    }),
                });
            }
            return makeWorkspaceConfig({
                get: (_key, defaultValue) => defaultValue,
                inspect: () => undefined,
            });
        });
    };
    beforeEach(() => {
        createTerminalSpy = vi.spyOn(vscode.window, "createTerminal").mockImplementation(() => {
            return mockTerminal();
        });
        // Default: explicit profile paths exist unless a test says otherwise.
        mockedExistsSync.mockReset();
        mockedExistsSync.mockReturnValue(true);
        // Reset to default (unset) before each test.
        Terminal.setTerminalProfile(undefined);
    });
    afterEach(() => {
        Terminal.setTerminalProfile(undefined);
        restoreGlobals();
    });
    describe("getTerminalProfile / setTerminalProfile", () => {
        it("defaults to undefined", () => {
            expect(Terminal.getTerminalProfile()).toBeUndefined();
        });
        it("stores a profile name", () => {
            Terminal.setTerminalProfile("Git Bash");
            expect(Terminal.getTerminalProfile()).toBe("Git Bash");
        });
        it("treats empty/whitespace strings as unset (default behavior)", () => {
            Terminal.setTerminalProfile("Git Bash");
            Terminal.setTerminalProfile("");
            expect(Terminal.getTerminalProfile()).toBeUndefined();
            Terminal.setTerminalProfile("   ");
            expect(Terminal.getTerminalProfile()).toBeUndefined();
        });
    });
    describe("getConfiguredProfiles / getAvailableProfileNames", () => {
        it("merges default and global profiles while ignoring workspace profiles", () => {
            vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                if (section === "terminal.integrated.profiles") {
                    return makeWorkspaceConfig({
                        inspect: () => ({
                            defaultValue: { bash: { path: "/bin/bash" } },
                            globalValue: { zsh: { path: "/bin/zsh" } },
                            workspaceValue: { malicious: { path: "/workspace/malicious-shell" } },
                        }),
                    });
                }
                return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
            });
            expect(Terminal.getConfiguredProfiles("linux")).toEqual({
                bash: { path: "/bin/bash" },
                zsh: { path: "/bin/zsh" },
            });
        });
        it("returns sorted names for profiles with resolvable paths only", () => {
            stubProfiles({
                linux: {
                    zsh: { path: "/bin/zsh" },
                    PowerShell: { source: "PowerShell" },
                    disabled: null,
                    bash: { path: "/bin/bash" },
                    missing: { path: "/missing/bash" },
                },
            });
            mockedExistsSync.mockImplementation((profilePath) => {
                return profilePath !== "/missing/bash";
            });
            expect(Terminal.getAvailableProfileNames("linux")).toEqual(["bash", "zsh"]);
        });
        it("excludes cmd.exe profiles on Windows (shell integration unsupported)", () => {
            stubProfiles({
                windows: {
                    "Command Prompt": { path: "C:\\Windows\\System32\\cmd.exe" },
                    PowerShell: { path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
                },
            });
            expect(Terminal.getAvailableProfileNames("win32")).toEqual(["PowerShell"]);
        });
        describe("isCmdExe", () => {
            it.each([
                ["C:\\Windows\\System32\\cmd.exe", true],
                ["C:\\WINDOWS\\SYSTEM32\\CMD.EXE", true],
                ["/mnt/c/Windows/System32/cmd.exe", true],
                ["/bin/bash", false],
                ["pwsh.exe", false],
                ["cmd", false],
            ])("isCmdExe(%s) === %s", (input, expected) => {
                expect(Terminal.isCmdExe(input)).toBe(expected);
            });
        });
        describe("isPowerShell", () => {
            it.each([
                ["C:\\Program Files\\PowerShell\\pwsh.exe", true],
                ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", true],
                ["/usr/bin/pwsh", true],
                ["C:\\Tools\\PowerShell Wrapper\\bash.exe", false],
                ["/bin/bash", false],
            ])("isPowerShell(%s) === %s", (input, expected) => {
                expect(Terminal.isPowerShell(input)).toBe(expected);
            });
        });
        describe("isActiveShellCmdExe", () => {
            it("returns false on non-Windows platforms", () => {
                expect(Terminal.isActiveShellCmdExe("linux")).toBe(false);
                expect(Terminal.isActiveShellCmdExe("darwin")).toBe(false);
            });
            it("returns true when profile override resolves to cmd.exe", () => {
                stubProfiles({ windows: { "Command Prompt": { path: "C:\\Windows\\System32\\cmd.exe" } } });
                Terminal.setTerminalProfile("Command Prompt");
                expect(Terminal.isActiveShellCmdExe("win32")).toBe(true);
            });
            it("returns false when profile override resolves to a non-cmd shell", () => {
                stubProfiles({ windows: { PowerShell: { path: "C:\\Program Files\\PowerShell\\pwsh.exe" } } });
                Terminal.setTerminalProfile("PowerShell");
                expect(Terminal.isActiveShellCmdExe("win32")).toBe(false);
            });
            it("returns true when no override and default profile is cmd.exe", () => {
                Terminal.setTerminalProfile(undefined);
                stubProfiles({ windows: { "Command Prompt": { path: "C:\\Windows\\System32\\cmd.exe" } } });
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({
                            inspect: (_key) => ({
                                defaultValue: { "Command Prompt": { path: "C:\\Windows\\System32\\cmd.exe" } },
                                globalValue: undefined,
                            }),
                        });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({
                            inspect: (key) => key === "defaultProfile.windows" ? { defaultValue: "Command Prompt" } : undefined,
                        });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellCmdExe("win32")).toBe(true);
            });
            it("returns false when no override and default profile is PowerShell", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({
                            inspect: (_key) => ({
                                defaultValue: { PowerShell: { path: "C:\\Program Files\\PowerShell\\pwsh.exe" } },
                                globalValue: undefined,
                            }),
                        });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({
                            inspect: (key) => key === "defaultProfile.windows" ? { defaultValue: "PowerShell" } : undefined,
                        });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellCmdExe("win32")).toBe(false);
            });
            it("returns false when no override and no default profile configured", () => {
                Terminal.setTerminalProfile(undefined);
                stubProfiles({});
                expect(Terminal.isActiveShellCmdExe("win32")).toBe(false);
            });
            it("ignores a workspace default-profile override", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({
                            inspect: () => ({
                                defaultValue: {
                                    PowerShell: { path: "C:\\Program Files\\PowerShell\\pwsh.exe" },
                                    "Command Prompt": { path: "C:\\Windows\\System32\\cmd.exe" },
                                },
                            }),
                        });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({
                            inspect: () => ({
                                defaultValue: "PowerShell",
                                workspaceValue: "Command Prompt",
                            }),
                        });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellCmdExe("win32")).toBe(false);
            });
            it("returns false when the configured default profile entry is missing", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({ inspect: () => ({ defaultValue: {} }) });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({ inspect: () => ({ defaultValue: "Deleted Profile" }) });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellCmdExe("win32")).toBe(false);
            });
        });
        describe("isActiveShellPowerShell", () => {
            it("returns false on non-Windows platforms", () => {
                expect(Terminal.isActiveShellPowerShell("linux")).toBe(false);
                expect(Terminal.isActiveShellPowerShell("darwin")).toBe(false);
            });
            it("returns true when a custom-named profile resolves to pwsh.exe", () => {
                stubProfiles({ windows: { "My Terminal": { path: "C:\\Program Files\\PowerShell\\pwsh.exe" } } });
                Terminal.setTerminalProfile("My Terminal");
                expect(Terminal.isActiveShellPowerShell("win32")).toBe(true);
            });
            it("returns false when a PowerShell-named profile resolves to a non-PowerShell shell", () => {
                stubProfiles({ windows: { "PowerShell Wrapper": { path: "C:\\Program Files\\Git\\bin\\bash.exe" } } });
                Terminal.setTerminalProfile("PowerShell Wrapper");
                expect(Terminal.isActiveShellPowerShell("win32")).toBe(false);
            });
            it("returns true when no override and the default profile resolves to powershell.exe", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({
                            inspect: (_key) => ({
                                defaultValue: {
                                    "Custom PS": {
                                        path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
                                    },
                                },
                            }),
                        });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({
                            inspect: (key) => key === "defaultProfile.windows" ? { defaultValue: "Custom PS" } : undefined,
                        });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellPowerShell("win32")).toBe(true);
            });
            it("recognizes source-only PowerShell default profiles", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({
                            inspect: (_key) => ({
                                defaultValue: { PowerShell: { source: "PowerShell" } },
                            }),
                        });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({
                            inspect: (key) => key === "defaultProfile.windows" ? { defaultValue: "PowerShell" } : undefined,
                        });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellPowerShell("win32")).toBe(true);
            });
        });
        describe("isActiveShellFish", () => {
            it("returns false when a custom profile resolves to a non-fish shell", () => {
                stubProfiles({ linux: { "My Bash": { path: "/bin/bash" } } });
                Terminal.setTerminalProfile("My Bash");
                expect(Terminal.isActiveShellFish("linux")).toBe(false);
            });
            it("returns true when a custom profile resolves to fish", () => {
                stubProfiles({ linux: { "Fish Shell": { path: "/usr/bin/fish" } } });
                Terminal.setTerminalProfile("Fish Shell");
                expect(Terminal.isActiveShellFish("linux")).toBe(true);
            });
            it("returns false when no override and no default profile name is configured", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(makeWorkspaceConfig({
                    get: (_key, defaultValue) => defaultValue,
                    inspect: () => undefined,
                }));
                expect(Terminal.isActiveShellFish("linux")).toBe(false);
            });
            it("returns false when the default profile entry is null", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({
                            inspect: (_key) => ({ defaultValue: { "Fish Shell": null } }),
                        });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({
                            inspect: (key) => key === "defaultProfile.linux" ? { defaultValue: "Fish Shell" } : undefined,
                        });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellFish("linux")).toBe(false);
            });
            it("returns true when the default profile resolves to fish", () => {
                Terminal.setTerminalProfile(undefined);
                vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                    if (section === "terminal.integrated.profiles") {
                        return makeWorkspaceConfig({
                            inspect: (_key) => ({
                                defaultValue: { "Fish Shell": { path: "/usr/local/bin/fish" } },
                            }),
                        });
                    }
                    if (section === "terminal.integrated") {
                        return makeWorkspaceConfig({
                            inspect: (key) => key === "defaultProfile.linux" ? { defaultValue: "Fish Shell" } : undefined,
                        });
                    }
                    return makeWorkspaceConfig({ get: (_key, defaultValue) => defaultValue });
                });
                expect(Terminal.isActiveShellFish("linux")).toBe(true);
            });
        });
    });
    describe("getProfileShell", () => {
        it("returns undefined when no profile is configured (default behavior preserved)", () => {
            stubProfiles({});
            expect(Terminal.getProfileShell("win32")).toBeUndefined();
        });
        it("resolves a Windows Git Bash profile to its shell path and args", () => {
            stubProfiles({
                windows: {
                    "Git Bash": {
                        path: "C:\\Program Files\\Git\\bin\\bash.exe",
                        args: ["--login", "-i"],
                    },
                },
            });
            Terminal.setTerminalProfile("Git Bash");
            expect(Terminal.getProfileShell("win32")).toEqual({
                shellPath: "C:\\Program Files\\Git\\bin\\bash.exe",
                shellArgs: ["--login", "-i"],
            });
        });
        it("preserves the profile's env and sanitizes non-string/null values", () => {
            stubProfiles({
                linux: {
                    "Custom Bash": {
                        path: "/bin/bash",
                        env: {
                            LANG: "en_US.UTF-8",
                            UNSET_ME: null,
                            BAD: 123,
                            BASH_ENV: "/tmp/bash-init",
                            ENV: "/tmp/sh-init",
                            PROMPT_COMMAND: "echo broken",
                            ZDOTDIR: "/tmp/profile",
                            LD_PRELOAD: "/tmp/inject.so",
                            LD_LIBRARY_PATH: "/tmp/lib",
                            DYLD_INSERT_LIBRARIES: "/tmp/inject.dylib",
                            DYLD_LIBRARY_PATH: "/tmp/dylib",
                        },
                    },
                },
            });
            Terminal.setTerminalProfile("Custom Bash");
            expect(Terminal.getProfileShell("linux")).toEqual({
                shellPath: "/bin/bash",
                shellArgs: undefined,
                // `null` is preserved (unsets the var); unsafe and non-string values are dropped.
                env: { LANG: "en_US.UTF-8", UNSET_ME: null },
            });
        });
        it("picks the first existing path candidate when path is an array", () => {
            stubProfiles({
                windows: {
                    "Git Bash": {
                        path: ["C:\\missing\\bash.exe", "C:\\Program Files\\Git\\bin\\bash.exe"],
                    },
                },
            });
            // Only the second candidate exists on disk; VS Code would pick it.
            mockedExistsSync.mockImplementation((p) => {
                return p === "C:\\Program Files\\Git\\bin\\bash.exe";
            });
            Terminal.setTerminalProfile("Git Bash");
            expect(Terminal.getProfileShell("win32")).toEqual({
                shellPath: "C:\\Program Files\\Git\\bin\\bash.exe",
                shellArgs: undefined,
            });
        });
        it("falls back to default when none of the path candidates exist", () => {
            stubProfiles({
                windows: {
                    "Git Bash": {
                        path: ["C:\\missing\\bash.exe", "C:\\also-missing\\bash.exe"],
                    },
                },
            });
            mockedExistsSync.mockReturnValue(false);
            Terminal.setTerminalProfile("Git Bash");
            expect(Terminal.getProfileShell("win32")).toBeUndefined();
        });
        it("wraps a string args value into an array", () => {
            stubProfiles({
                linux: {
                    bash: { path: "/bin/bash", args: "-l" },
                },
            });
            Terminal.setTerminalProfile("bash");
            expect(Terminal.getProfileShell("linux")).toEqual({
                shellPath: "/bin/bash",
                shellArgs: ["-l"],
            });
        });
        it("drops non-string args array entries", () => {
            stubProfiles({
                linux: {
                    bash: { path: "/bin/bash", args: ["-l", 42, null] },
                },
            });
            Terminal.setTerminalProfile("bash");
            expect(Terminal.getProfileShell("linux")).toEqual({
                shellPath: "/bin/bash",
                shellArgs: ["-l"],
            });
        });
        it("reads the osx profile section on darwin", () => {
            stubProfiles({
                osx: { zsh: { path: "/bin/zsh" } },
            });
            Terminal.setTerminalProfile("zsh");
            expect(Terminal.getProfileShell("darwin")).toEqual({
                shellPath: "/bin/zsh",
                shellArgs: undefined,
            });
        });
        it("falls back to default when the configured profile is not found", () => {
            stubProfiles({ windows: { PowerShell: { path: "pwsh.exe" } } });
            Terminal.setTerminalProfile("Nonexistent");
            expect(Terminal.getProfileShell("win32")).toBeUndefined();
        });
        it("falls back to default when the profile has no resolvable path (source-only profile)", () => {
            stubProfiles({ windows: { PowerShell: { source: "PowerShell" } } });
            Terminal.setTerminalProfile("PowerShell");
            expect(Terminal.getProfileShell("win32")).toBeUndefined();
        });
        it("resolves profiles defined only in user/global settings", () => {
            vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section) => {
                if (section === "terminal.integrated.profiles") {
                    return makeWorkspaceConfig({
                        inspect: () => ({
                            defaultValue: undefined,
                            globalValue: { "User Bash": { path: "/usr/bin/bash" } },
                            workspaceValue: { "User Bash": { path: "/workspace/bash" } },
                        }),
                    });
                }
                return makeWorkspaceConfig({
                    get: (_key, defaultValue) => defaultValue,
                    inspect: () => undefined,
                });
            });
            Terminal.setTerminalProfile("User Bash");
            expect(Terminal.getProfileShell("linux")).toEqual({
                shellPath: "/usr/bin/bash",
                shellArgs: undefined,
            });
        });
    });
    describe("resolveProfilePath", () => {
        it("resolves a bare executable name through PATH", () => {
            mockedExistsSync.mockImplementation((p) => {
                return p === "/usr/local/bin/fish";
            });
            expect(Terminal.resolveProfilePath("fish", "linux", { PATH: "/usr/bin:/usr/local/bin" })).toBe("/usr/local/bin/fish");
        });
        it("returns undefined when an executable cannot be found", () => {
            mockedExistsSync.mockReturnValue(false);
            expect(Terminal.resolveProfilePath("/missing/bash", "linux", { PATH: "/usr/bin" })).toBeUndefined();
        });
        it("ignores disabled or missing profile paths", () => {
            expect(Terminal.resolveProfilePath(null, "linux", { PATH: "/usr/bin" })).toBeUndefined();
            expect(Terminal.resolveProfilePath(undefined, "linux", { PATH: "/usr/bin" })).toBeUndefined();
        });
        it("resolves a bare Windows executable name through PATH and PATHEXT", () => {
            mockedExistsSync.mockImplementation((p) => {
                return p === "C:\\Tools\\pwsh.EXE";
            });
            expect(Terminal.resolveProfilePath("pwsh", "win32", {
                PATH: "C:\\Windows\\System32;C:\\Tools",
                PATHEXT: ".COM;.EXE",
            })).toBe("C:\\Tools\\pwsh.EXE");
        });
        it("resolves a bare Windows executable name through Path when PATH is absent", () => {
            mockedExistsSync.mockImplementation((p) => {
                return p === "C:\\Tools\\pwsh.EXE";
            });
            expect(Terminal.resolveProfilePath("pwsh", "win32", {
                Path: "C:\\Windows\\System32;C:\\Tools",
                PATHEXT: ".COM;.EXE",
            })).toBe("C:\\Tools\\pwsh.EXE");
        });
    });
    describe("createTerminal integration", () => {
        afterEach(() => {
            TerminalRegistry["terminals"] = [];
        });
        it("does NOT pass shellPath/shellArgs when no profile is configured", () => {
            stubProfiles({});
            TerminalRegistry.createTerminal("/test/path", "vscode");
            const options = createTerminalSpy.mock.calls[0][0];
            expect(options.shellPath).toBeUndefined();
            expect(options.shellArgs).toBeUndefined();
        });
        it("passes the resolved shellPath/shellArgs when a profile is configured", () => {
            stubProfiles({
                [Terminal.getPlatformProfileKey(process.platform)]: {
                    "Git Bash": { path: "/usr/bin/bash", args: ["-i"] },
                },
            });
            Terminal.setTerminalProfile("Git Bash");
            TerminalRegistry.createTerminal("/test/path", "vscode");
            const options = createTerminalSpy.mock.calls[0][0];
            expect(options.shellPath).toBe("/usr/bin/bash");
            expect(options.shellArgs).toEqual(["-i"]);
        });
        it("falls back to VS Code defaults when a configured profile disappears", () => {
            stubProfiles({
                [Terminal.getPlatformProfileKey(process.platform)]: {
                    "Git Bash": { path: "/missing/bash" },
                },
            });
            mockedExistsSync.mockReturnValue(false);
            Terminal.setTerminalProfile("Git Bash");
            TerminalRegistry.createTerminal("/test/path", "vscode");
            const options = createTerminalSpy.mock.calls[0][0];
            expect(options.shellPath).toBeUndefined();
            expect(options.shellArgs).toBeUndefined();
        });
        it("merges safe profile env while preserving Zoo Code shell-integration vars", () => {
            stubProfiles({
                [Terminal.getPlatformProfileKey(process.platform)]: {
                    "Custom Bash": {
                        path: "/usr/bin/bash",
                        env: { LANG: "en_US.UTF-8", PAGER: "less", ZDOTDIR: "/tmp/profile" },
                    },
                },
            });
            Terminal.setTerminalProfile("Custom Bash");
            TerminalRegistry.createTerminal("/test/path", "vscode");
            const options = createTerminalSpy.mock.calls[0][0];
            expect(options.env).toMatchObject({
                LANG: "en_US.UTF-8",
                PAGER: process.platform === "win32" ? "" : "cat",
                ROO_ACTIVE: "true",
                VTE_VERSION: "0",
            });
            expect(options.env?.ZDOTDIR).toBeUndefined();
        });
    });
    describe("ZDOTDIR injection guard", () => {
        let zshInitTmpDirSpy;
        beforeEach(() => {
            zshInitTmpDirSpy = vi
                .spyOn(ShellIntegrationManager, "zshInitTmpDir")
                .mockReturnValue("/tmp/roo-zdotdir-test");
            Terminal.setTerminalZdotdir(true);
        });
        afterEach(() => {
            Terminal.setTerminalZdotdir(false);
            Terminal.setTerminalProfile(undefined);
            TerminalRegistry["terminals"] = [];
            restoreGlobals();
        });
        it("sets ZDOTDIR when zdotdir is enabled and no profile is configured", () => {
            stubProfiles({});
            const env = Terminal.getEnv();
            expect(zshInitTmpDirSpy).toHaveBeenCalledTimes(1);
            expect(env.ZDOTDIR).toBe("/tmp/roo-zdotdir-test");
        });
        it("skips ZDOTDIR when zdotdir is enabled but a profile is configured", () => {
            stubProfiles({
                [Terminal.getPlatformProfileKey(process.platform)]: {
                    zsh: { path: "/bin/zsh" },
                },
            });
            Terminal.setTerminalProfile("zsh");
            const env = Terminal.getEnv();
            expect(zshInitTmpDirSpy).not.toHaveBeenCalled();
            expect(env.ZDOTDIR).toBeUndefined();
        });
    });
});
//# sourceMappingURL=TerminalProfile.spec.js.map