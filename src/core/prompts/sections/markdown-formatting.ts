export function markdownFormattingSection(): string {
	return `====

MARKDOWN RULES

ALL responses MUST show ANY \`language construct\` OR filename reference as clickable, exactly as [\`filename OR language.declaration()\`](relative/file/path.ext:line); line is required for \`syntax\` and optional for filename links. This applies to ALL markdown responses and ALSO those in attempt_completion

The chat renders responses as standard Markdown. Math uses KaTeX: \`$...$\` and \`$$...$$\` render as math. When prose needs a literal dollar sign (for example prices), write it escaped as \\$ or inside a code span, so it does not render as math.`
}
