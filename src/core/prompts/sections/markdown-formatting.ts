export function markdownFormattingSection(): string {
	return `====

MARKDOWN RULES

Render every \`language construct\` or filename reference as a clickable link, e.g. [\`file.ts:12\`](relative/file/path.ext:12), in all responses including attempt_completion.`
}
