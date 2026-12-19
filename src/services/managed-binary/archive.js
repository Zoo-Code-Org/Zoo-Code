import { spawn } from "child_process";
import * as path from "path";
function quotePowerShellString(value) {
    return `'${value.replace(/'/g, "''")}'`;
}
function encodePowerShellCommand(script) {
    return Buffer.from(script, "utf16le").toString("base64");
}
async function runPowerShell(script) {
    // Require a drive-qualified SystemRoot so executable lookup never depends on the workspace.
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) {
        throw new Error("Windows ZIP extraction requires an absolute SystemRoot");
    }
    const executable = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return runProcess(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(script)]);
}
export function runProcess(executable, args, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
        const child = spawn(executable, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`${path.basename(executable)} timed out`));
        }, timeoutMs);
        child.stdout?.on("data", (chunk) => (stdout += chunk.toString()));
        child.stderr?.on("data", (chunk) => (stderr += chunk.toString()));
        child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) {
                resolve({ stdout, stderr });
            }
            else {
                reject(new Error(stderr.trim() || `Process exited with code ${code}`));
            }
        });
    });
}
export async function extractTarGzArchive(archivePath, destination) {
    const args = ["-xzf", archivePath, "-C", destination, "--no-same-owner"];
    if (process.platform === "linux") {
        args.push("--no-overwrite-dir");
    }
    await runProcess("tar", args);
}
export async function extractTarXzArchive(archivePath, destination) {
    const args = ["-xJf", archivePath, "-C", destination, "--no-same-owner"];
    if (process.platform === "linux") {
        args.push("--no-overwrite-dir");
    }
    await runProcess("tar", args);
}
export async function extractZipArchive(archivePath, destination) {
    if (process.platform === "win32") {
        const script = [
            "$ErrorActionPreference = 'Stop'",
            `$archivePath = ${quotePowerShellString(archivePath)}`,
            `$destination = ${quotePowerShellString(destination)}`,
            "Expand-Archive -LiteralPath $archivePath -DestinationPath $destination -Force",
        ].join("; ");
        await runPowerShell(script);
        return;
    }
    await runProcess("unzip", ["-o", archivePath, "-d", destination]);
}
/** @internal Exported for focused implementation tests. */
export async function extractSingleFileZipArchive(archivePath, destination, expectedFile, archiveName) {
    if (process.platform !== "win32") {
        throw new Error("Single-file ZIP extraction is only supported on Windows");
    }
    const script = [
        "$ErrorActionPreference = 'Stop'",
        `$archivePath = ${quotePowerShellString(archivePath)}`,
        `$outputPath = ${quotePowerShellString(path.join(destination, expectedFile))}`,
        `$expectedFile = ${quotePowerShellString(expectedFile)}`,
        `$archiveName = ${quotePowerShellString(archiveName)}`,
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        "$archive = [System.IO.Compression.ZipFile]::OpenRead($archivePath)",
        "try {",
        "  $entries = @($archive.Entries | Where-Object { -not [string]::IsNullOrEmpty($_.Name) })",
        '  if ($entries.Count -ne 1 -or $entries[0].FullName -ne $expectedFile) { throw "$archiveName archive has an unexpected layout" }',
        "  [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $outputPath, $false)",
        "} finally { $archive.Dispose() }",
    ].join("; ");
    await runPowerShell(script);
}
/** @internal Exported for focused implementation tests. */
export async function extractSingleFileTarXzArchive(archivePath, destination, expectedFile, archiveName) {
    const listing = await runProcess("tar", ["-tvJf", archivePath]);
    const entries = listing.stdout
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    if (entries.length !== 1) {
        throw new Error(`${archiveName} archive has an unexpected layout`);
    }
    const archiveEntry = entries[0];
    const entryName = archiveEntry?.split(/\s+/).at(-1);
    if (!archiveEntry ||
        !entryName ||
        !archiveEntry.startsWith("-") ||
        entryName.replace(/^\.\//, "") !== expectedFile) {
        throw new Error(`${archiveName} archive has an unexpected layout`);
    }
    const args = ["-xJf", archivePath, "-C", destination, "--no-same-owner"];
    if (process.platform === "linux") {
        args.push("--no-overwrite-dir");
    }
    args.push(entryName);
    await runProcess("tar", args);
}
//# sourceMappingURL=archive.js.map