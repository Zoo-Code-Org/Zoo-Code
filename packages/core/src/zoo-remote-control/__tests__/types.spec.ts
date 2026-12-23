import { describe, expect, it } from "vitest"

import { MAX_REMOTE_COMMAND_BATCH } from "../bridgeHelpers.js"
import {
	REMOTE_COMMAND_IMAGE_MAX_CHARS,
	REMOTE_COMMAND_IMAGE_MAX_COUNT,
	REMOTE_COMMAND_TEXT_MAX_CHARS,
	zooRemoteCommandAckSchema,
	zooRemoteCommandSchema,
	zooRemoteEventSchema,
	zooRemotePresenceSchema,
	zooRemoteSnapshotSchema,
} from "../types.js"
import { MAX_RESPONSE_BYTES } from "../ZooRemoteControlClient.js"

const accepts = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) =>
	schema.safeParse(value).success

describe("remote control wire schemas", () => {
	it("accepts only command ids that are safe in a URL path", () => {
		const command = (commandId: string) => ({ commandId, type: "message", payload: { text: "hi" } })
		for (const id of ["c1", "0f8fad5b-d9cb-469f-a165-70867728950e", "a_b-C", "x".repeat(200)]) {
			expect(accepts(zooRemoteCommandSchema, command(id))).toBe(true)
			expect(accepts(zooRemoteCommandAckSchema, { commandId: id, status: "acked" })).toBe(true)
		}
		for (const id of ["", ".", "..", "a/b", "a?b", "a b", "x".repeat(201)]) {
			expect(accepts(zooRemoteCommandSchema, command(id))).toBe(false)
			expect(accepts(zooRemoteCommandAckSchema, { commandId: id, status: "acked" })).toBe(false)
		}
	})

	it("limits command payloads", () => {
		const command = (payload: Record<string, unknown>) => ({ commandId: "c1", type: "message", payload })
		const image = "data:image/png;base64,iVBORw0KGgo="
		expect(accepts(zooRemoteCommandSchema, command({ images: Array.from({ length: 8 }, () => image) }))).toBe(true)
		expect(accepts(zooRemoteCommandSchema, command({ images: Array.from({ length: 9 }, () => image) }))).toBe(false)
		expect(accepts(zooRemoteCommandSchema, command({ mode: "m".repeat(64) }))).toBe(true)
		expect(accepts(zooRemoteCommandSchema, command({ mode: "m".repeat(65) }))).toBe(false)
		expect(accepts(zooRemoteCommandSchema, command({ terminalOperation: "abort" }))).toBe(true)
		expect(accepts(zooRemoteCommandSchema, command({ terminalOperation: "kill" }))).toBe(false)
		expect(accepts(zooRemoteCommandSchema, { commandId: "c1", type: "teleport" })).toBe(false)
	})

	it("accepts only base64 PNG, JPEG, GIF and WebP data URLs that start with their file signature, up to the image size limit", () => {
		const command = (images: string[]) => ({ commandId: "c1", type: "message", payload: { images } })
		const header = (type: string, bytes: string) =>
			`data:image/${type};base64,${Buffer.from(bytes, "latin1").toString("base64")}`
		const prefix = "data:image/png;base64,iVBORw0KGgo"
		const largest = prefix + "A".repeat(REMOTE_COMMAND_IMAGE_MAX_CHARS - prefix.length)
		for (const image of [
			"data:image/jpeg;base64,/9j/4AAQ",
			header("gif", "GIF87a"),
			header("gif", "GIF89a"),
			// The size field sits between RIFF and WEBP and can hold any bytes.
			header("webp", "RIFF\x00\x00\x00\x00WEBP"),
			header("webp", "RIFF\xff\xff\xff\xffWEBP"),
			header("webp", "RIFF\x22\x5a\x81\xc3WEBPVP8 "),
			largest,
		]) {
			expect(accepts(zooRemoteCommandSchema, command([image]))).toBe(true)
		}
		for (const image of [
			largest + "A",
			"https://example.com/a.png",
			"data:text/plain;base64,aGk=",
			// A task refuses these types, so the command must fail before it replaces the current task.
			"data:image/svg+xml;base64,PHN2Zz4=",
			"data:image/jpg;base64,/9j/4AAQ",
			"data:image/bmp;base64,Qk0=",
			"data:image/png,raw",
			// Empty, or not the labelled format.
			"data:image/png;base64,",
			"data:image/png;base64,/9j/4AAQ",
			"data:image/jpeg;base64,AAAA",
			"data:image/gif;base64,iVBORw0KGgo=",
			"data:image/webp;base64,R0lGOD==",
			header("gif", "GIF88a"),
			header("gif", "GIF8"),
			header("webp", "RIFF"),
			header("webp", "RIFD\x22\x00\x00\x00WEBP"),
			header("webp", "RIFF\x22\x00\x00\x00WAVE"),
			header("webp", "RIFF\x22\x00\x00\x00WEB"),
			header("webp", "RIFF\x22\x00\x00\x00VEBP"),
			"data:image/png;base64,iVBORw0KGgoé",
			'data:image/png;base64,iVBORw0KGgo"',
			"data:image/png;base64,iVBORw0KGgo=\n",
		]) {
			expect(accepts(zooRemoteCommandSchema, command([image]))).toBe(false)
		}
	})

	it("keeps the largest poll of valid commands under the client's response limit", () => {
		// Text can escape to six bytes a code unit (\u0000); images are ASCII with "/" left unescaped. 2,000 bytes covers ids and keys.
		const largestCommandBytes =
			REMOTE_COMMAND_IMAGE_MAX_COUNT * (REMOTE_COMMAND_IMAGE_MAX_CHARS + 3) +
			6 * REMOTE_COMMAND_TEXT_MAX_CHARS +
			2_000
		expect(MAX_REMOTE_COMMAND_BATCH * largestCommandBytes).toBeLessThan(MAX_RESPONSE_BYTES)
	})

	it("validates events", () => {
		const event = { type: "task_idle", taskId: "t1", timestamp: 1, seq: 0 }
		expect(accepts(zooRemoteEventSchema, event)).toBe(true)
		expect(accepts(zooRemoteEventSchema, { ...event, seq: -1 })).toBe(false)
		expect(accepts(zooRemoteEventSchema, { ...event, seq: 1.5 })).toBe(false)
		expect(accepts(zooRemoteEventSchema, { ...event, taskId: "" })).toBe(false)
		const { timestamp: _timestamp, ...withoutTimestamp } = event
		expect(accepts(zooRemoteEventSchema, withoutTimestamp)).toBe(false)
	})

	it("validates presence, acks and snapshots", () => {
		const presence = { instanceId: "i1", apiProvider: "zoo", online: true }
		expect(accepts(zooRemotePresenceSchema, presence)).toBe(true)
		expect(accepts(zooRemotePresenceSchema, { apiProvider: "zoo", online: true })).toBe(false)
		expect(accepts(zooRemotePresenceSchema, { instanceId: "i1", apiProvider: "zoo" })).toBe(false)

		expect(accepts(zooRemoteCommandAckSchema, { commandId: "c1", status: "failed", errorCode: "x" })).toBe(true)
		expect(accepts(zooRemoteCommandAckSchema, { commandId: "c1", status: "done" })).toBe(false)

		const message = { ts: 1, type: "say", say: "text", text: "hi" }
		const snapshot = (count: number) => ({
			instanceId: "i1",
			taskId: "t1",
			messages: Array.from({ length: count }, () => message),
		})
		expect(accepts(zooRemoteSnapshotSchema, snapshot(500))).toBe(true)
		expect(accepts(zooRemoteSnapshotSchema, snapshot(501))).toBe(false)
	})
})
