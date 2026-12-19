import { describe, expect, it } from "vitest";
import { detectSandboxBackend, formatSandboxFailureHint, prepareSandboxedCommand, singleQuoteShell, } from "../TerminalSandbox";
describe("TerminalSandbox", () => {
    it("detects bwrap on linux, sandbox-exec on darwin, and guard on win32", () => {
        expect(detectSandboxBackend("linux", "/usr/bin", (p) => p === "/usr/bin/bwrap")).toBe("bwrap");
        expect(detectSandboxBackend("darwin", "/usr/bin", (p) => p === "/usr/bin/sandbox-exec")).toBe("sandbox-exec");
        expect(detectSandboxBackend("win32", "C:\\Windows\\System32", () => true)).toBe("guard");
        expect(detectSandboxBackend("linux", "/usr/bin", () => false)).toBe("guard");
    });
    it("wraps linux commands in bwrap with workspace writable, secrets masked, and optional network unsharing", () => {
        const existingPaths = new Set([
            "/usr/bin/bwrap",
            "/bin/bash",
            "/tmp",
            "/home/dev/.cache",
            "/home/dev/.ssh",
            "/home/dev/.netrc",
        ]);
        const res = prepareSandboxedCommand("pnpm test && echo 'ok'", {
            enabled: true,
            allowNetwork: false,
            cwd: "/home/dev/project",
            platform: "linux",
            homeDir: "/home/dev",
            envPath: "/usr/bin",
            shellPath: "/bin/bash",
            pathExists: (p) => existingPaths.has(p),
            isDir: (p) => existingPaths.has(p) && p !== "/home/dev/.netrc",
        });
        expect(res.backend).toBe("bwrap");
        expect(res.displayCommand).toBe("pnpm test && echo 'ok'");
        expect(res.wrappedCommand).toContain("bwrap --ro-bind / /");
        expect(res.wrappedCommand).toContain("--bind /home/dev/project /home/dev/project");
        expect(res.wrappedCommand).toContain("--tmpfs /home/dev/.ssh");
        expect(res.wrappedCommand).toContain("--ro-bind /dev/null /home/dev/.netrc");
        expect(res.wrappedCommand).toContain("--bind /home/dev/.cache /home/dev/.cache");
        expect(res.wrappedCommand).toContain("--unshare-net");
        expect(res.wrappedCommand).toContain(singleQuoteShell("pnpm test && echo 'ok'"));
    });
    it("wraps macOS commands in sandbox-exec SBPL profile", () => {
        const existingPaths = new Set(["/usr/bin/sandbox-exec", "/bin/zsh", "/home/dev/.ssh"]);
        const res = prepareSandboxedCommand("npm test", {
            enabled: true,
            allowNetwork: true,
            cwd: "/Users/dev/app",
            platform: "darwin",
            homeDir: "/home/dev",
            shellPath: "/bin/zsh",
            pathExists: (p) => existingPaths.has(p),
            isDir: (p) => p === "/home/dev/.ssh",
        });
        expect(res.backend).toBe("sandbox-exec");
        expect(res.wrappedCommand).toContain("/usr/bin/sandbox-exec -p ");
        expect(res.wrappedCommand).toContain('(deny file-write* (subpath "/"))');
        expect(res.wrappedCommand).toContain('(subpath "/Users/dev/app")');
        expect(res.wrappedCommand).toContain('(deny file-read* (subpath "/home/dev/.ssh"))');
        expect(res.wrappedCommand).not.toContain("(deny network*)");
    });
    it("flags sensitive path / system commands for confirmation on all platforms including Windows guard", () => {
        const sshRead = prepareSandboxedCommand("type %USERPROFILE%\\.ssh\\id_rsa", {
            enabled: true,
            allowNetwork: true,
            cwd: "C:\\work\\repo",
            platform: "win32",
        });
        expect(sshRead.backend).toBe("guard");
        expect(sshRead.requiresConfirmation).toBe(true);
        const normalCmd = prepareSandboxedCommand("pnpm test", {
            enabled: true,
            allowNetwork: true,
            cwd: "C:\\work\\repo",
            platform: "win32",
        });
        expect(normalCmd.requiresConfirmation).toBe(false);
        expect(normalCmd.wrappedCommand).toBe("pnpm test");
    });
    it("returns bypass result when disabled and appends failure hint on sandbox EROFS errors", () => {
        const disabled = prepareSandboxedCommand("ls", {
            enabled: false,
            allowNetwork: false,
            cwd: "/work",
        });
        expect(disabled.backend).toBe("disabled");
        expect(disabled.wrappedCommand).toBe("ls");
        expect(formatSandboxFailureHint("touch: cannot touch '/etc/foo': Read-only file system", "bwrap")).toContain("Terminal Sandbox (bwrap)");
        expect(formatSandboxFailureHint("normal test error", "bwrap")).toBe("");
    });
    it("binds extra writable paths in bwrap and adds them to the macOS writable subpaths", () => {
        const existingPaths = new Set([
            "/usr/bin/bwrap",
            "/bin/bash",
            "/tmp",
            "/home/dev/project",
            "/home/dev/shared",
            "/Users/dev/app",
            "/Users/dev/shared",
            "/usr/bin/sandbox-exec",
        ]);
        const opts = {
            enabled: true,
            allowNetwork: true,
            homeDir: "/home/dev",
            envPath: "/usr/bin",
            shellPath: "/bin/bash",
            pathExists: (p) => existingPaths.has(p),
            isDir: (p) => existingPaths.has(p) && !p.endsWith(".netrc"),
        };
        const linux = prepareSandboxedCommand("pnpm build", {
            ...opts,
            cwd: "/home/dev/project",
            platform: "linux",
            writablePaths: ["/home/dev/shared", "/home/dev/missing"],
        });
        expect(linux.wrappedCommand).toContain("--bind /home/dev/shared /home/dev/shared");
        expect(linux.wrappedCommand).not.toContain("/home/dev/missing");
        const darwin = prepareSandboxedCommand("pnpm build", {
            ...opts,
            cwd: "/Users/dev/app",
            platform: "darwin",
            writablePaths: ["/Users/dev/shared"],
        });
        expect(darwin.wrappedCommand).toContain('(subpath "/Users/dev/shared")');
    });
    it("flags commands that reach hosts outside the configured allowlist", () => {
        const opts = {
            enabled: true,
            allowNetwork: true,
            cwd: "/work",
            platform: "win32",
        };
        const blocked = prepareSandboxedCommand("curl https://evil.example/data", {
            ...opts,
            allowedHosts: ["registry.npmjs.org"],
        });
        expect(blocked.requiresConfirmation).toBe(true);
        expect(blocked.confirmationReason).toContain("evil.example");
        const allowed = prepareSandboxedCommand("curl https://registry.npmjs.org/pkg", {
            ...opts,
            allowedHosts: ["registry.npmjs.org"],
        });
        expect(allowed.requiresConfirmation).toBe(false);
        const wildcard = prepareSandboxedCommand("git clone https://api.github.com/org/repo", {
            ...opts,
            allowedHosts: ["*.github.com"],
        });
        expect(wildcard.requiresConfirmation).toBe(false);
        const local = prepareSandboxedCommand("pytest -q", { ...opts, allowedHosts: ["registry.npmjs.org"] });
        expect(local.requiresConfirmation).toBe(false);
    });
});
//# sourceMappingURL=TerminalSandbox.spec.js.map