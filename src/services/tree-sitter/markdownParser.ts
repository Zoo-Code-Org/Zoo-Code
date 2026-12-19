/**
 * Markdown parser that returns headers and section line ranges
 * This is a special case implementation that doesn't use tree-sitter
 * but is compatible with the parseFile function's capture processing
 */

import { QueryCapture } from "web-tree-sitter"

/**
 * Supported markdown header syntax:
 * - ATX: 1-6 "#" at the start of a line, one or more whitespace characters,
 *   then the header text (trimmed in the capture).
 * - Setext H1: a line of 3 or more "=" (trailing whitespace allowed) after a
 *   valid text line.
 * - Setext H2: a line of 3 or more "-" (trailing whitespace allowed) after a
 *   valid text line.
 * - A valid setext text line is a line of at least two characters where
 *   optional leading whitespace is followed by characters that are not in the
 *   excluded set, except that the final character may be anything. The
 *   excluded set is "#" "<" ">" "!" "[" "]" "`" and tab.
 *
 * Recognition runs once per line with no backtracking so processing work grows
 * linearly with input size (#3127).
 */

/** Regular expression for ATX headers (# Header) */
const atxHeaderRegex = /^(#{1,6})\s+(.+)$/
/** Setext H1 underlines must have at least 3 = characters */
const setextH1Regex = /^={3,}\s*$/
/** Setext H2 underlines must have at least 3 - characters */
const setextH2Regex = /^-{3,}\s*$/

/** Characters that disqualify a line from being setext header text */
const SETEXT_TEXT_EXCLUDED_CHARS = new Set(["#", "<", ">", "!", "[", "]", "`", "\t"])

/** Whitespace that the optional leading run of a setext text line may contain */
const SETEXT_TEXT_WHITESPACE = /\s/

/**
 * Check whether a line can be the text line of a setext header
 * (`Title` above a line of `===` or `---`).
 *
 * The line qualifies when its length is at least two and there is a split
 * point where the leading whitespace run ends and the remaining characters up
 * to (but not including) the final character avoid the excluded set. Checking
 * from the end of the longest whitespace run finds that split in one pass; the
 * equivalent backtracking regex slowed down quadratically on failing lines
 * with long whitespace runs (#3127).
 */
function isValidSetextText(line: string): boolean {
	const length = line.length
	if (length < 2) {
		return false
	}

	// Largest split the leading whitespace run can cover.
	let start = 0
	while (start < length && SETEXT_TEXT_WHITESPACE.test(line[start])) {
		start++
	}

	// The text run must reach the final character, so it starts at most two
	// characters before the end.
	const textStart = Math.min(start, length - 2)
	for (let i = textStart; i < length - 1; i++) {
		if (SETEXT_TEXT_EXCLUDED_CHARS.has(line[i])) {
			return false
		}
	}
	return true
}

/**
 * Interface to mimic tree-sitter node structure
 */
interface MockNode {
	startPosition: {
		row: number
	}
	endPosition: {
		row: number
	}
	text: string
	parent?: MockNode
}

/**
 * Interface to mimic tree-sitter capture structure
 */
interface MockCapture {
	node: MockNode
	name: string
	patternIndex: number
}

/**
 * Parse a markdown file and extract headers and section line ranges
 *
 * @param content - The content of the markdown file
 * @returns An array of mock captures compatible with tree-sitter captures
 */
export function parseMarkdown(content: string): QueryCapture[] {
	if (!content || content.trim() === "") {
		return []
	}

	const lines = content.split("\n")
	const captures: MockCapture[] = []

	// Find all headers in the document
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]

		// Check for ATX headers (# Header)
		const atxMatch = line.match(atxHeaderRegex)
		if (atxMatch) {
			const level = atxMatch[1].length
			const text = atxMatch[2].trim()

			// Create a mock node for this header
			const node: MockNode = {
				startPosition: { row: i },
				endPosition: { row: i },
				text: text,
			}

			// Create a mock capture for this header
			captures.push({
				node,
				name: `name.definition.header.h${level}`,
				patternIndex: 0,
			})

			// Also create a definition capture
			captures.push({
				node,
				name: `definition.header.h${level}`,
				patternIndex: 0,
			})

			continue
		}

		// Check for setext headers (underlined headers)
		if (i > 0) {
			// Check for H1 (======)
			if (setextH1Regex.test(line) && isValidSetextText(lines[i - 1])) {
				const text = lines[i - 1].trim()

				// Create a mock node for this header
				const node: MockNode = {
					startPosition: { row: i - 1 },
					endPosition: { row: i },
					text: text,
				}

				// Create a mock capture for this header
				captures.push({
					node,
					name: "name.definition.header.h1",
					patternIndex: 0,
				})

				// Also create a definition capture
				captures.push({
					node,
					name: "definition.header.h1",
					patternIndex: 0,
				})

				continue
			}

			// Check for H2 (------)
			if (setextH2Regex.test(line) && isValidSetextText(lines[i - 1])) {
				const text = lines[i - 1].trim()

				// Create a mock node for this header
				const node: MockNode = {
					startPosition: { row: i - 1 },
					endPosition: { row: i },
					text: text,
				}

				// Create a mock capture for this header
				captures.push({
					node,
					name: "name.definition.header.h2",
					patternIndex: 0,
				})

				// Also create a definition capture
				captures.push({
					node,
					name: "definition.header.h2",
					patternIndex: 0,
				})

				continue
			}
		}
	}

	// Calculate section ranges
	// Sort captures by their start position
	captures.sort((a, b) => a.node.startPosition.row - b.node.startPosition.row)

	// Group captures by header (name and definition pairs)
	const headerCaptures: MockCapture[][] = []
	for (let i = 0; i < captures.length; i += 2) {
		if (i + 1 < captures.length) {
			headerCaptures.push([captures[i], captures[i + 1]])
		} else {
			headerCaptures.push([captures[i]])
		}
	}

	// Update end positions for section ranges
	for (let i = 0; i < headerCaptures.length; i++) {
		const headerPair = headerCaptures[i]

		if (i < headerCaptures.length - 1) {
			// End position is the start of the next header minus 1
			const nextHeaderStartRow = headerCaptures[i + 1][0].node.startPosition.row
			headerPair.forEach((capture) => {
				capture.node.endPosition.row = nextHeaderStartRow - 1
			})
		} else {
			// Last header extends to the end of the file
			headerPair.forEach((capture) => {
				capture.node.endPosition.row = lines.length - 1
			})
		}
	}

	// Flatten the grouped captures back to a single array
	// Cast to QueryCapture[] since our MockCapture objects provide all the properties
	// that are actually used by the consuming code (node.startPosition, node.endPosition, node.text, node.parent, name)
	return headerCaptures.flat() as QueryCapture[]
}

/**
 * Format markdown captures into the same string format as parseFile
 * This is used for backward compatibility
 *
 * @param captures - The array of query captures
 * @param minSectionLines - Minimum number of lines for a section to be included
 * @returns A formatted string with headers and section line ranges
 *
 * @internal
 */
export function formatMarkdownCaptures(captures: QueryCapture[], minSectionLines: number = 4): string | null {
	if (captures.length === 0) {
		return null
	}

	let formattedOutput = ""

	// Process only the definition captures (every other capture)
	for (let i = 1; i < captures.length; i += 2) {
		const capture = captures[i]
		const startLine = capture.node.startPosition.row
		const endLine = capture.node.endPosition.row

		// Only include sections that span at least minSectionLines lines
		const sectionLength = endLine - startLine + 1
		if (sectionLength >= minSectionLines) {
			// Extract header level from the name
			let headerLevel = 1

			// Check if the name contains a header level (e.g., 'definition.header.h2')
			const headerMatch = capture.name.match(/\.h(\d)$/)
			if (headerMatch && headerMatch[1]) {
				headerLevel = parseInt(headerMatch[1])
			}

			const headerPrefix = "#".repeat(headerLevel)

			// Format: startLine--endLine | # Header Text
			formattedOutput += `${startLine}--${endLine} | ${headerPrefix} ${capture.node.text}\n`
		}
	}

	return formattedOutput.length > 0 ? formattedOutput : null
}
