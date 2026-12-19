import * as fs from "fs";
import * as os from "os";
import * as path from "path";
const SENSITIVE_HOME_DIRS = [".ssh", ".gnupg", ".aws", ".kube", ".config/gh", ".config/gcloud", ".azure"];
const SENSITIVE_HOME_FILES = [".netrc"];
const WRITABLE_CACHE_DIRS = [
    ".cache",
    ".npm",
    ".pnpm-store",
    ".local/share/pnpm",
    ".local/state/pnpm",
    ".local/share/uv",
    ".cargo",
    ".rustup",
    ".uv",
    "Library/Caches",
];
const SENSITIVE_CMD_PATTERNS = [
    {
        re: /(?:~|\/home\/[^/\s]+|\/Users\/[^/\s]+|%USERPROFILE%|\$HOME|\$env:USERPROFILE)[/\\]\.(?:ssh|gnupg|aws|kube|netrc|config[/\\](?:gh|gcloud))\b/i,
        reason: "References sensitive credential files outside the workspace",
    },
    {
        re: /(?:^|[\s;|&(])(?:>|>>|tee\s+|cp\s+.*\s+|mv\s+.*\s+|rm\s+[^\n]*)(?:\/etc\/|\/usr\/|\/var\/|\/System\/|C:\\Windows\\|C:\\Program Files)/i,
        reason: "Modifies protected system directories outside the workspace",
    },
    {
        re: /(?:^|[\s;|&(])(?:reg\s+(?:add|delete)|bcdedit|Set-MpPreference|diskpart|format\s+[a-z]:)\b/i,
        reason: "Invokes high-risk system administration utility",
    },
];
const SANDBOX_ERROR_RE = /(read-only file system|erofs|operation not permitted|sandbox-exec:|network is unreachable|temporary failure in name resolution|could not resolve host|eai_again)/i;
const binaryLookupCache = new Map();
function defaultPathExists(targetPath) {
    try {
        fs.accessSync(targetPath, fs.constants.F_OK);
        return true;
    }
    catch {
        return false;
    }
}
function defaultIsDir(targetPath) {
    try {
        return fs.statSync(targetPath).isDirectory();
    }
    catch {
        return false;
    }
}
function findExecutableInPath(binary, envPath, pathExists) {
    const cacheKey = `${binary}::${envPath}`;
    if (pathExists === defaultPathExists) {
        const cached = binaryLookupCache.get(cacheKey);
        if (cached !== undefined) {
            return cached;
        }
    }
    const sep = path.delimiter;
    const dirs = envPath.split(sep).filter(Boolean);
    const found = dirs.some((dir) => pathExists(path.join(dir, binary)));
    if (pathExists === defaultPathExists) {
        binaryLookupCache.set(cacheKey, found);
    }
    return found;
}
export function singleQuoteShell(value) {
    return `'${value.replace(/'/g, "'\\''")}'`;
}
function escapeSbplString(value) {
    return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
function isSameOrAncestor(candidate, target) {
    const rel = path.relative(path.resolve(candidate), path.resolve(target));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
function pickPosixShell(shellPath, pathExists) {
    const base = shellPath ? path.basename(shellPath) : "";
    if (shellPath && (base === "bash" || base === "zsh" || base === "sh") && pathExists(shellPath)) {
        return shellPath;
    }
    return "/bin/sh";
}
export function detectSandboxBackend(platform = process.platform, envPath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", pathExists = defaultPathExists) {
    if (platform === "linux" && findExecutableInPath("bwrap", envPath, pathExists)) {
        return "bwrap";
    }
    if (platform === "darwin" &&
        (pathExists("/usr/bin/sandbox-exec") || findExecutableInPath("sandbox-exec", envPath, pathExists))) {
        return "sandbox-exec";
    }
    return "guard";
}
/**
 * Normalizes configured extra writable paths: absolute, resolved, de-duplicated, and
 * only those that exist as directories. They never override the read-only root bind
 * for sensitive paths (a user explicitly asked for them).
 */
function extraWritablePaths(opts, resolvedCwd) {
    const seen = new Set();
    const result = [];
    for (const raw of opts.writablePaths ?? []) {
        const trimmed = raw?.trim();
        if (!trimmed)
            continue;
        const abs = path.resolve(trimmed);
        if (seen.has(abs) || isSameOrAncestor(abs, resolvedCwd))
            continue;
        if (!opts.isDir(abs))
            continue;
        seen.add(abs);
        result.push(abs);
    }
    return result;
}
function buildLinuxBwrapCommand(command, opts) {
    const resolvedCwd = path.resolve(opts.cwd);
    const args = [
        "bwrap",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--die-with-parent",
        "--bind",
        resolvedCwd,
        resolvedCwd,
        "--chdir",
        resolvedCwd,
    ];
    if (opts.isDir("/tmp")) {
        args.push("--bind", "/tmp", "/tmp");
    }
    else {
        args.push("--tmpfs", "/tmp");
    }
    for (const abs of extraWritablePaths(opts, resolvedCwd)) {
        args.push("--bind", abs, abs);
    }
    if (opts.homeDir) {
        for (const rel of WRITABLE_CACHE_DIRS) {
            const abs = path.join(opts.homeDir, rel);
            if (opts.isDir(abs) && !isSameOrAncestor(abs, resolvedCwd)) {
                args.push("--bind", abs, abs);
            }
        }
        for (const rel of SENSITIVE_HOME_DIRS) {
            const abs = path.join(opts.homeDir, rel);
            if (opts.isDir(abs) && !isSameOrAncestor(abs, resolvedCwd)) {
                args.push("--tmpfs", abs);
            }
        }
        for (const rel of SENSITIVE_HOME_FILES) {
            const abs = path.join(opts.homeDir, rel);
            if (opts.pathExists(abs) && !opts.isDir(abs) && !isSameOrAncestor(abs, resolvedCwd)) {
                args.push("--ro-bind", "/dev/null", abs);
            }
        }
    }
    if (!opts.allowNetwork) {
        args.push("--unshare-net");
    }
    const shell = pickPosixShell(opts.shellPath, opts.pathExists);
    const quotedPrefix = args.map((arg) => (/^[a-zA-Z0-9_./=-]+$/.test(arg) ? arg : singleQuoteShell(arg))).join(" ");
    return `${quotedPrefix} -- ${singleQuoteShell(shell)} -c ${singleQuoteShell(command)}`;
}
function buildDarwinSandboxCommand(command, opts) {
    const resolvedCwd = path.resolve(opts.cwd);
    const writableSubpaths = [resolvedCwd, "/tmp", "/private/tmp", "/private/var/folders", "/dev"];
    writableSubpaths.push(...extraWritablePaths(opts, resolvedCwd));
    if (opts.homeDir) {
        for (const rel of WRITABLE_CACHE_DIRS) {
            const abs = path.join(opts.homeDir, rel);
            if (opts.isDir(abs)) {
                writableSubpaths.push(abs);
            }
        }
    }
    const denyReads = [];
    if (opts.homeDir) {
        for (const rel of [...SENSITIVE_HOME_DIRS, ...SENSITIVE_HOME_FILES]) {
            const abs = path.join(opts.homeDir, rel);
            if (opts.pathExists(abs) && !isSameOrAncestor(abs, resolvedCwd)) {
                denyReads.push(`(subpath "${escapeSbplString(abs)}")`);
            }
        }
    }
    const allowWrites = writableSubpaths.map((p) => `(subpath "${escapeSbplString(p)}")`).join(" ");
    const sbplParts = [
        "(version 1)",
        "(allow default)",
        '(deny file-write* (subpath "/"))',
        `(allow file-write* ${allowWrites})`,
    ];
    if (denyReads.length > 0) {
        sbplParts.push(`(deny file-read* ${denyReads.join(" ")})`);
    }
    if (!opts.allowNetwork) {
        sbplParts.push("(deny network*)");
    }
    const profile = sbplParts.join(" ");
    const shell = pickPosixShell(opts.shellPath, opts.pathExists);
    const execBin = opts.pathExists("/usr/bin/sandbox-exec") ? "/usr/bin/sandbox-exec" : "sandbox-exec";
    return `${execBin} -p ${singleQuoteShell(profile)} ${singleQuoteShell(shell)} -c ${singleQuoteShell(command)}`;
}
const HOST_TOKEN_RE = /(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::\d+)?/gi;
const NETWORK_COMMAND_RE = /\b(curl|wget|nc|ncat|netcat|ssh|scp|rsync|git\s+(?:clone|fetch|pull|push)|pnpm\s+(?:add|install|publish)|npm\s+(?:install|publish)|pip\s+install|docker\s+(?:pull|login|push))\b/i;
function isHostAllowed(host, allowedHosts) {
    const normalized = host.toLowerCase();
    return allowedHosts.some((pattern) => {
        const p = pattern.trim().toLowerCase();
        if (!p)
            return false;
        if (p.startsWith("*.")) {
            return normalized.endsWith(p.slice(1)) && normalized !== p.slice(2);
        }
        return normalized === p;
    });
}
/**
 * When an allowlist of hosts is configured, commands that talk to the network must
 * only name hosts on the list. This applies to the guard/fallback path; the OS
 * sandbox enforces network isolation separately.
 */
function checkAllowedHosts(command, allowedHosts) {
    if (allowedHosts.length === 0)
        return { requiresConfirmation: false };
    if (!NETWORK_COMMAND_RE.test(command))
        return { requiresConfirmation: false };
    const hosts = new Set();
    for (const match of command.matchAll(HOST_TOKEN_RE)) {
        hosts.add(match[1].toLowerCase());
    }
    const disallowed = [...hosts].filter((host) => !isHostAllowed(host, allowedHosts));
    if (disallowed.length > 0) {
        return {
            requiresConfirmation: true,
            confirmationReason: `Network access to host(s) not on the sandbox allowlist: ${disallowed.join(", ")}`,
        };
    }
    return { requiresConfirmation: false };
}
function evaluateGuardFallback(command, allowedHosts = []) {
    for (const rule of SENSITIVE_CMD_PATTERNS) {
        if (rule.re.test(command)) {
            return { requiresConfirmation: true, confirmationReason: rule.reason };
        }
    }
    return checkAllowedHosts(command, allowedHosts);
}
/**
 * Wraps a shell command with an OS-level filesystem/network sandbox when supported
 * (`bwrap` on Linux, `sandbox-exec` on macOS) or applies sensitive-path confirmation
 * guardrails on Windows/unsupported hosts.
 */
export function prepareSandboxedCommand(command, options) {
    if (!options.enabled) {
        return {
            backend: "disabled",
            wrappedCommand: command,
            displayCommand: command,
            requiresConfirmation: false,
        };
    }
    const resolved = {
        allowNetwork: options.allowNetwork,
        cwd: options.cwd,
        writablePaths: options.writablePaths ?? [],
        allowedHosts: options.allowedHosts ?? [],
        platform: options.platform ?? process.platform,
        homeDir: options.homeDir ?? os.homedir(),
        envPath: options.envPath ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        shellPath: options.shellPath ?? process.env.SHELL ?? "/bin/sh",
        pathExists: options.pathExists ?? defaultPathExists,
        isDir: options.isDir ?? defaultIsDir,
    };
    const backend = detectSandboxBackend(resolved.platform, resolved.envPath, resolved.pathExists);
    const guard = evaluateGuardFallback(command, resolved.allowedHosts);
    if (backend === "bwrap") {
        return {
            backend,
            wrappedCommand: buildLinuxBwrapCommand(command, resolved),
            displayCommand: command,
            ...guard,
        };
    }
    if (backend === "sandbox-exec") {
        return {
            backend,
            wrappedCommand: buildDarwinSandboxCommand(command, resolved),
            displayCommand: command,
            ...guard,
        };
    }
    return {
        backend: "guard",
        wrappedCommand: command,
        displayCommand: command,
        ...guard,
    };
}
export function formatSandboxFailureHint(output, backend) {
    if (backend === "disabled" || backend === "guard") {
        return "";
    }
    if (!SANDBOX_ERROR_RE.test(output)) {
        return "";
    }
    return `\n[Terminal Sandbox (${backend}) may have blocked writes outside the workspace or network access. Adjust Terminal Sandbox settings if this command legitimately needs broader access.]`;
}
//# sourceMappingURL=TerminalSandbox.js.map