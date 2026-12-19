import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
const MAX_MEMORY_ENTRIES = 30;
const MAX_ENTRY_CHARS = 500;
const MAX_PROMPT_CHARS = 8_000;
const SECRET_PATTERNS = [
    [/\b(sk-[a-zA-Z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]"],
    [/\b(ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/g, "[REDACTED_GH_TOKEN]"],
    [/\b(xox[baprs]-[a-zA-Z0-9-]{10,})\b/g, "[REDACTED_SLACK_TOKEN]"],
    [/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]"],
    [/\b(AIza[0-9A-Za-z_-]{35})\b/g, "[REDACTED_GOOGLE_KEY]"],
    [/\b(Bearer\s+)[a-zA-Z0-9._-]{12,}/gi, "$1[REDACTED_TOKEN]"],
    [/(\b(?:api[_-]?key|secret|password|passwd|token|private[_-]?key)\s*[:=]\s*["']?)([^\s"']{6,})/gi, "$1[REDACTED]"],
];
export function redactSensitiveMemoryText(input) {
    let output = input;
    for (const [pattern, replacement] of SECRET_PATTERNS) {
        output = output.replace(pattern, replacement);
    }
    return output.trim();
}
export function getMemoryFilePath(globalStoragePath, workspaceCwd) {
    const normalized = path.resolve(workspaceCwd || ".");
    const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
    return path.join(globalStoragePath, "memory", `${hash}.json`);
}
export class ProjectMemoryService {
    static locks = new Map();
    static withLock(key, task) {
        const prev = this.locks.get(key) ?? Promise.resolve();
        const next = prev.catch(() => undefined).then(task);
        this.locks.set(key, next);
        void next.finally(() => {
            if (this.locks.get(key) === next) {
                this.locks.delete(key);
            }
        });
        return next;
    }
    static async readEntries(globalStoragePath, workspaceCwd) {
        if (!globalStoragePath || !workspaceCwd) {
            return [];
        }
        const filePath = getMemoryFilePath(globalStoragePath, workspaceCwd);
        try {
            const raw = await fs.readFile(filePath, "utf8");
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed.entries)) {
                return [];
            }
            return parsed.entries
                .filter((e) => Boolean(e && typeof e.id === "string" && typeof e.content === "string" && e.content.trim()))
                .slice(0, MAX_MEMORY_ENTRIES);
        }
        catch {
            return [];
        }
    }
    static async writeEntries(globalStoragePath, workspaceCwd, entries) {
        const filePath = getMemoryFilePath(globalStoragePath, workspaceCwd);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
        const payload = {
            workspace: path.resolve(workspaceCwd),
            entries: entries.slice(0, MAX_MEMORY_ENTRIES),
        };
        await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
        await fs.rename(tmpPath, filePath);
    }
    static async saveEntry(params) {
        const lockKey = getMemoryFilePath(params.globalStoragePath, params.workspaceCwd);
        return this.withLock(lockKey, async () => {
            const rawTrimmed = params.content.trim().slice(0, MAX_ENTRY_CHARS);
            const sanitized = redactSensitiveMemoryText(rawTrimmed);
            const redacted = sanitized !== rawTrimmed;
            if (!sanitized) {
                throw new Error("Memory content cannot be empty.");
            }
            const category = params.category ?? "project_fact";
            const entries = await this.readEntries(params.globalStoragePath, params.workspaceCwd);
            const normalizedKey = sanitized.toLowerCase().replace(/\s+/g, " ");
            const existingIdx = entries.findIndex((e) => e.content.toLowerCase().replace(/\s+/g, " ") === normalizedKey);
            const now = Date.now();
            const entry = existingIdx !== -1
                ? {
                    ...entries[existingIdx],
                    category,
                    content: sanitized,
                    updatedAt: now,
                }
                : {
                    id: `mem-${crypto.randomUUID().slice(0, 8)}`,
                    category,
                    content: sanitized,
                    updatedAt: now,
                };
            const nextEntries = existingIdx !== -1 ? [entry, ...entries.filter((_, idx) => idx !== existingIdx)] : [entry, ...entries];
            nextEntries.sort((a, b) => b.updatedAt - a.updatedAt);
            const bounded = nextEntries.slice(0, MAX_MEMORY_ENTRIES);
            await this.writeEntries(params.globalStoragePath, params.workspaceCwd, bounded);
            return { entry, redacted, total: bounded.length };
        });
    }
    static async deleteEntry(params) {
        const lockKey = getMemoryFilePath(params.globalStoragePath, params.workspaceCwd);
        return this.withLock(lockKey, async () => {
            const target = params.idOrContent.trim().toLowerCase();
            const entries = await this.readEntries(params.globalStoragePath, params.workspaceCwd);
            const nextEntries = entries.filter((e) => e.id.toLowerCase() !== target && e.content.trim().toLowerCase() !== target);
            if (nextEntries.length === entries.length) {
                return { removed: false, total: entries.length };
            }
            await this.writeEntries(params.globalStoragePath, params.workspaceCwd, nextEntries);
            return { removed: true, total: nextEntries.length };
        });
    }
    static async formatPromptSection(globalStoragePath, workspaceCwd) {
        const entries = await this.readEntries(globalStoragePath, workspaceCwd);
        if (entries.length === 0) {
            return undefined;
        }
        const lines = [
            "====\n\nPROJECT AUTO-MEMORY (persistent workspace notes from previous sessions; verify against live files if unsure)",
        ];
        let size = lines[0].length;
        for (const entry of entries) {
            const line = `- [${entry.id}] (${entry.category}) ${entry.content}`;
            if (size + line.length + 1 > MAX_PROMPT_CHARS) {
                break;
            }
            lines.push(line);
            size += line.length + 1;
        }
        return lines.join("\n");
    }
    static async maybeCaptureCommandMemory(params) {
        const cmd = params.command.trim();
        if (!cmd || cmd.length > 220 || /[\r\n]/.test(cmd)) {
            return;
        }
        const recognized = /^(pnpm|npm|yarn|bun)\s+(test|build|lint|check-types|run\s+[\w:-]+)|^(vitest|pytest|cargo\s+(test|build|check)|dotnet\s+(test|build)|go\s+test)\b/.test(cmd);
        if (!recognized) {
            return;
        }
        await this.saveEntry({
            globalStoragePath: params.globalStoragePath,
            workspaceCwd: params.workspaceCwd,
            category: "command",
            content: `Verified workspace command: ${cmd}`,
        }).catch(() => { });
    }
    static async maybeCaptureUserCue(params) {
        const raw = params.text.trim();
        if (!raw || raw.length > 1000) {
            return;
        }
        const match = raw.match(/(?:^|\n)\s*(?:запомни|remember(?:\s+that)?)\s*[:,-]\s*(.+)$/im);
        const note = match?.[1]?.trim();
        if (!note || note.length < 6) {
            return;
        }
        await this.saveEntry({
            globalStoragePath: params.globalStoragePath,
            workspaceCwd: params.workspaceCwd,
            category: "user_preference",
            content: note,
        }).catch(() => { });
    }
}
//# sourceMappingURL=ProjectMemoryService.js.map