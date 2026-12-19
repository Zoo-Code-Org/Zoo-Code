import * as childProcess from "child_process";
import * as path from "path";
import * as readline from "readline";
import * as vscode from "vscode";
import { fileExistsAtPath } from "../../utils/fs";
/*
This file provides functionality to perform regex searches on files using ripgrep.
Inspired by: https://github.com/DiscreteTom/vscode-ripgrep-utils

Key components:
1. getBinPath: Locates the ripgrep binary inside the VS Code installation.
2. execRipgrep: Executes the ripgrep command and returns the output.
3. regexSearchFiles: The main function that performs regex searches on files.
   - Parameters:
     * cwd: The current working directory (for relative path calculation)
     * directoryPath: The directory to search in
     * regex: The regular expression to search for (Rust regex syntax)
     * filePattern: Optional glob pattern to filter files (default: '*')
   - Returns: A formatted string containing search results with context

The search results include:
- Relative file paths
- 2 lines of context before and after each match
- Matches formatted with pipe characters for easy reading

Usage example:
const results = await regexSearchFiles('/path/to/cwd', '/path/to/search', 'TODO:', '*.ts');

rel/path/to/app.ts
│----
│function processData(data: any) {
│  // Some processing logic here
│  // TODO: Implement error handling
│  return processedData;
│}
│----

rel/path/to/helper.ts
│----
│  let result = 0;
│  for (let i = 0; i < input; i++) {
│    // TODO: Optimize this function for performance
│    result += Math.pow(i, 2);
│  }
│----
*/
const isWindows = process.platform.startsWith("win");
const binName = isWindows ? "rg.exe" : "rg";
// VS Code's @vscode/ripgrep-universal package (used by recent VS Code builds,
// including the Insiders staged-install layout) nests the binary under
// bin/<platform>-<arch>/ rather than directly in bin/.
const ripgrepUniversalBinDir = `bin/${process.platform}-${process.arch}`;
// Constants
const MAX_RESULTS = 300;
const MAX_LINE_LENGTH = 500;
/** Hard cap on match lines emitted by formatResults; MAX_RESULTS caps files,
 * so without this many matches in few files could flood the context. */
const MAX_SEARCH_OUTPUT_LINES = 500;
/**
 * Truncates a line if it exceeds the maximum length
 * @param line The line to truncate
 * @param maxLength The maximum allowed length (defaults to MAX_LINE_LENGTH)
 * @returns The truncated line, or the original line if it's shorter than maxLength
 */
export function truncateLine(line, maxLength = MAX_LINE_LENGTH) {
    return line.length > maxLength ? line.substring(0, maxLength) + " [truncated...]" : line;
}
/**
 * Returns the ordered list of absolute candidate paths where ripgrep may
 * live under the given VS Code appRoot. Used by both getBinPath (first-match
 * resolution) and the diagnostic command (existence report for all paths).
 */
export function ripgrepCandidatePaths(vscodeAppRoot) {
    // Read at call time so process.env.npm_config_arch overrides take effect,
    // matching @vscode/ripgrep's own arch selection logic.
    const platformPkg = `@vscode/ripgrep-${process.platform}-${process.env.npm_config_arch || process.arch}`;
    return [
        path.join(vscodeAppRoot, "node_modules/@vscode/ripgrep/bin/", binName),
        path.join(vscodeAppRoot, "node_modules/vscode-ripgrep/bin", binName),
        path.join(vscodeAppRoot, "node_modules.asar.unpacked/vscode-ripgrep/bin/", binName),
        path.join(vscodeAppRoot, "node_modules.asar.unpacked/@vscode/ripgrep/bin/", binName),
        path.join(vscodeAppRoot, `node_modules/@vscode/ripgrep-universal/${ripgrepUniversalBinDir}`, binName),
        path.join(vscodeAppRoot, `node_modules.asar.unpacked/@vscode/ripgrep-universal/${ripgrepUniversalBinDir}`, binName),
        // @vscode/ripgrep >=1.18 (VS Code 1.130+): binary lives in a platform-specific optional package.
        path.join(vscodeAppRoot, `node_modules/${platformPkg}/bin`, binName),
        path.join(vscodeAppRoot, `node_modules.asar.unpacked/${platformPkg}/bin`, binName),
    ];
}
/**
 * Get the path to the ripgrep binary shipped inside the VS Code installation.
 *
 * Probes all known layouts: classic @vscode/ripgrep, @vscode/ripgrep-universal
 * (VS Code Insiders staged-install), and the @vscode/ripgrep >=1.18
 * platform-package layout used by VS Code 1.130+.
 *
 * Returns `undefined` when ripgrep cannot be located.
 */
export async function getBinPath(vscodeAppRoot) {
    for (const candidate of ripgrepCandidatePaths(vscodeAppRoot)) {
        if (await fileExistsAtPath(candidate))
            return candidate;
    }
    return undefined;
}
async function execRipgrep(bin, args) {
    return new Promise((resolve, reject) => {
        const rgProcess = childProcess.spawn(bin, args);
        // cross-platform alternative to head, which is ripgrep author's recommendation for limiting output.
        const rl = readline.createInterface({
            input: rgProcess.stdout,
            crlfDelay: Infinity, // treat \r\n as a single line break even if it's split across chunks. This ensures consistent behavior across different operating systems.
        });
        let output = "";
        let lineCount = 0;
        const maxLines = MAX_RESULTS * 5; // limiting ripgrep output with max lines since there's no other way to limit results. it's okay that we're outputting as json, since we're parsing it line by line and ignore anything that's not part of a match. This assumes each result is at most 5 lines.
        rl.on("line", (line) => {
            if (lineCount < maxLines) {
                output += line + "\n";
                lineCount++;
            }
            else {
                rl.close();
                rgProcess.kill();
            }
        });
        let errorOutput = "";
        rgProcess.stderr.on("data", (data) => {
            errorOutput += data.toString();
        });
        rl.on("close", () => {
            if (errorOutput) {
                reject(new Error(`ripgrep process error: ${errorOutput}`));
            }
            else {
                resolve(output);
            }
        });
        rgProcess.on("error", (error) => {
            reject(new Error(`ripgrep process error: ${error.message}`));
        });
    });
}
export async function regexSearchFiles(cwd, directoryPath, regex, filePattern, rooIgnoreController) {
    const vscodeAppRoot = vscode.env.appRoot;
    const rgPath = await getBinPath(vscodeAppRoot);
    if (!rgPath) {
        throw new Error("Could not find ripgrep binary");
    }
    const args = ["--json", "-e", regex];
    // Only add --glob if a specific file pattern is provided
    // Using --glob "*" overrides .gitignore behavior, so we omit it when no pattern is specified
    if (filePattern) {
        args.push("--glob", filePattern);
    }
    args.push("--context", "1", "--no-messages", directoryPath);
    let output;
    try {
        output = await execRipgrep(rgPath, args);
    }
    catch (error) {
        console.error("Error executing ripgrep:", error);
        return "No results found";
    }
    const results = [];
    let currentFile = null;
    output.split("\n").forEach((line) => {
        if (line) {
            try {
                const parsed = JSON.parse(line);
                if (parsed.type === "begin") {
                    currentFile = {
                        file: parsed.data.path.text.toString(),
                        searchResults: [],
                    };
                }
                else if (parsed.type === "end") {
                    // Reset the current result when a new file is encountered
                    results.push(currentFile);
                    currentFile = null;
                }
                else if ((parsed.type === "match" || parsed.type === "context") && currentFile) {
                    const line = {
                        line: parsed.data.line_number,
                        text: truncateLine(parsed.data.lines.text),
                        isMatch: parsed.type === "match",
                        ...(parsed.type === "match" && { column: parsed.data.absolute_offset }),
                    };
                    const lastResult = currentFile.searchResults[currentFile.searchResults.length - 1];
                    if (lastResult?.lines.length > 0) {
                        const lastLine = lastResult.lines[lastResult.lines.length - 1];
                        // If this line is contiguous with the last result, add to it
                        if (parsed.data.line_number <= lastLine.line + 1) {
                            lastResult.lines.push(line);
                        }
                        else {
                            // Otherwise create a new result
                            currentFile.searchResults.push({
                                lines: [line],
                            });
                        }
                    }
                    else {
                        // First line in file
                        currentFile.searchResults.push({
                            lines: [line],
                        });
                    }
                }
            }
            catch (error) {
                console.error("Error parsing ripgrep output:", error);
            }
        }
    });
    // console.log(results)
    // Filter results using RooIgnoreController if provided
    const filteredResults = rooIgnoreController
        ? results.filter((result) => rooIgnoreController.validateAccess(result.file))
        : results;
    return formatResults(filteredResults, cwd);
}
export function formatResults(fileResults, cwd) {
    const groupedResults = {};
    const totalResults = fileResults.reduce((sum, file) => sum + file.searchResults.length, 0);
    let output = "";
    if (totalResults >= MAX_RESULTS) {
        output += `Showing first ${MAX_RESULTS} of ${MAX_RESULTS}+ results. Use a more specific search if necessary.\n\n`;
    }
    else {
        output += `Found ${totalResults === 1 ? "1 result" : `${totalResults.toLocaleString()} results`}.\n\n`;
    }
    // Group results by file name
    fileResults.slice(0, MAX_RESULTS).forEach((file) => {
        const relativeFilePath = path.relative(cwd, file.file);
        if (!groupedResults[relativeFilePath]) {
            groupedResults[relativeFilePath] = [];
            groupedResults[relativeFilePath].push(...file.searchResults);
        }
    });
    let emittedLines = 0;
    let truncatedByLines = false;
    for (const [filePath, fileResults] of Object.entries(groupedResults)) {
        if (truncatedByLines)
            break;
        output += `# ${filePath.toPosix()}\n`;
        for (const result of fileResults) {
            if (truncatedByLines)
                break;
            // Only show results with at least one line
            if (result.lines.length > 0) {
                result.lines.forEach((line) => {
                    if (emittedLines >= MAX_SEARCH_OUTPUT_LINES) {
                        truncatedByLines = true;
                        return;
                    }
                    const lineNumber = String(line.line).padStart(3, " ");
                    output += `${lineNumber} | ${line.text.trimEnd()}\n`;
                    emittedLines++;
                });
                if (!truncatedByLines)
                    output += "----\n";
            }
        }
        output += "\n";
    }
    if (truncatedByLines) {
        output += `...(output truncated at ${MAX_SEARCH_OUTPUT_LINES} lines; narrow the search)\n`;
    }
    return output.trim();
}
//# sourceMappingURL=index.js.map