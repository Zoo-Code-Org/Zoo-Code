import crypto from "crypto"
import { todoStatusSchema, type TodoItem, type TodoStatus } from "@roo-code/types"

const MAX_TODO_ITEMS = 100
const MAX_TODO_CONTENT_LENGTH = 12_000
const MAX_TODO_INPUT_LENGTH = 100_000

export const TODO_ARGUMENT_EXAMPLE = '{"todos":"[x] Finished task\\n[-] Current task\\n[ ] Next task"}'
export const TODO_FORMAT_HELP = `Call the tool with JSON arguments, for example ${TODO_ARGUMENT_EXAMPLE}. The todos field should be a string containing the full checklist. Use [ ], [-], or [x] for each item. Use an empty string only to intentionally clear the list.`

const checklistLine = /^(?:[-*+]\s*)?\[\s*([ xX\-~])\s*\]\s+(.+)$/

function todoItem(content: string, status: TodoStatus, occurrences: Map<string, number>): TodoItem {
	const base = crypto
		.createHash("md5")
		.update(content + status)
		.digest("hex")
	const ordinal = occurrences.get(base) ?? 0
	occurrences.set(base, ordinal + 1)
	return {
		id: ordinal === 0 ? base : base + "-" + ordinal,
		content,
		status,
	}
}

/** Lenient preview/legacy reader; completed tool calls use parseTodoListInput instead. */
export function parseMarkdownChecklist(md: unknown): TodoItem[] {
	if (typeof md !== "string") return []
	const occurrences = new Map<string, number>()
	return md.split(/\r?\n/).flatMap((line) => {
		const match = line.trim().match(checklistLine)
		if (!match) return []
		const status = /[xX]/.test(match[1]) ? "completed" : /[-~]/.test(match[1]) ? "in_progress" : "pending"
		return [todoItem(match[2], status, occurrences)]
	})
}

export function parseTodoListPreview(value: unknown): TodoItem[] {
	if (typeof value !== "string" || value.length > MAX_TODO_INPUT_LENGTH) return []
	const todos = parseMarkdownChecklist(value)
	const contentLength = todos.reduce((length, item) => length + item.content.length, 0)
	return todos.length <= MAX_TODO_ITEMS && contentLength <= MAX_TODO_CONTENT_LENGTH ? todos : []
}

function enforceTodoListLimits(itemCount: number, contentLength: number): void {
	if (itemCount <= MAX_TODO_ITEMS && contentLength <= MAX_TODO_CONTENT_LENGTH) return
	throw new Error(
		`Keep the checklist to ${MAX_TODO_ITEMS} items and ${MAX_TODO_CONTENT_LENGTH} content characters. ${TODO_FORMAT_HELP}`,
	)
}

/** Validate the entire replacement before touching the saved list. */
export function parseTodoListInput(value: unknown): TodoItem[] {
	if (typeof value === "string") {
		const text = value.trim()
		if (!text) return []
		if (text.length > MAX_TODO_INPUT_LENGTH) enforceTodoListLimits(0, text.length)
		// Some local providers do not enforce the native schema, and models also
		// serialize JSON task arrays inside the string field. Accept either without
		// requiring a different tool schema on strict providers.
		if (text.startsWith("[")) {
			let decoded: unknown
			try {
				decoded = JSON.parse(text)
			} catch {
				/* A Markdown checkbox also starts with [. */
			}
			if (Array.isArray(decoded)) return parseTodoListInput(decoded)
		}
		const lines = text.split(/\r?\n/).filter((line) => line.trim())
		enforceTodoListLimits(lines.length, 0)
		const invalidLine = lines.findIndex((line) => !checklistLine.test(line.trim()))
		if (invalidLine !== -1)
			throw new Error(`Checklist line ${invalidLine + 1} must start with [ ], [-], or [x]. ${TODO_FORMAT_HELP}`)
		const todos = parseMarkdownChecklist(text)
		enforceTodoListLimits(
			todos.length,
			todos.reduce((length, item) => length + item.content.length, 0),
		)
		return todos
	}
	if (!Array.isArray(value)) throw new Error(`The todos field is missing or has the wrong type. ${TODO_FORMAT_HELP}`)
	enforceTodoListLimits(value.length, 0)
	if (value.every((item) => typeof item === "string")) {
		if (value.some((item) => !item.trim()))
			throw new Error(`Checklist entries must not be empty. ${TODO_FORMAT_HELP}`)
		const inputLength = value.reduce((length, item) => length + item.length + 1, 0)
		if (inputLength > MAX_TODO_INPUT_LENGTH) enforceTodoListLimits(value.length, inputLength)
		return parseTodoListInput(value.join("\n"))
	}
	let contentLength = 0
	const occurrences = new Map<string, number>()
	return value.map((item: unknown, index) => {
		const fail = (detail: string): never => {
			throw new Error(`Todo item ${index + 1}: ${detail}. ${TODO_FORMAT_HELP}`)
		}
		if (!item || typeof item !== "object" || Array.isArray(item))
			return fail("expected an object with content and status")
		if (!("content" in item) || typeof item.content !== "string" || !item.content.trim())
			return fail("content must be nonempty text")
		if (/[\r\n]/.test(item.content)) return fail("content must fit on one line")
		const content = item.content.trim()
		contentLength += content.length
		enforceTodoListLimits(value.length, contentLength)
		const status = todoStatusSchema.safeParse("status" in item ? item.status : "pending")
		if (!status.success) return fail("status must be pending, in_progress, or completed")
		// Match the markdown path. Approval compares IDs, so callers cannot supply them.
		return todoItem(content, status.data, occurrences)
	})
}
