import fs from "node:fs/promises"
import path from "node:path"
import { digestValue, sha256Hex } from "./coding-digest.ts"
import { comparePins, type SidePins } from "./coding-pins.ts"
import {
	loadBaseline,
	validateBaselineRecord,
	validateIndex,
	writeBaselineProposal,
	type BaselineIndex,
	type LoadedBaseline,
} from "./release-baselines.ts"

export interface BaselineProposal {
	version: 1
	repository: string
	baseCommit: string
	runId: string
	runAttempt: string
	kind: "product" | "measurement" | "both"
	beforeIndex: BaselineIndex
	baseline: LoadedBaseline
}
const object = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
function text(value: unknown, pattern: RegExp): asserts value is string {
	if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid baseline proposal identity")
}

// EvalBaselines.ProposalBound: bytes come from the approved artifact, not the Discord message.
export function parseBaselineProposal(content: string, expectedDigest: string): BaselineProposal {
	text(expectedDigest, /^[0-9a-f]{64}$/)
	if (sha256Hex(content) !== expectedDigest) throw new Error("Baseline proposal digest differs")
	const value: unknown = JSON.parse(content)
	if (!object(value) || value.version !== 1 || !object(value.baseline)) throw new Error("Invalid baseline proposal")
	text(value.repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
	text(value.baseCommit, /^[0-9a-f]{40}$/)
	text(value.runId, /^[1-9]\d*$/)
	text(value.runAttempt, /^[1-9]\d*$/)
	text(value.baseline.id, /^[0-9a-f]{64}$/)
	if (value.kind !== "product" && value.kind !== "measurement" && value.kind !== "both")
		throw new Error("Invalid baseline kind")
	const baseline = validateBaselineRecord(value.baseline.record, value.baseline.id)
	if (
		baseline.record.evidence.repository !== value.repository ||
		baseline.record.approved.promotionRunId !== value.runId
	)
		throw new Error("Baseline proposal provenance differs")
	return {
		version: 1,
		repository: value.repository,
		baseCommit: value.baseCommit,
		runId: value.runId,
		runAttempt: value.runAttempt,
		kind: value.kind,
		beforeIndex: validateIndex(value.beforeIndex),
		baseline,
	}
}

// A webhook is a notification. Only a completed, protected-main promotion run authorizes the handoff.
export function validateHandoffSource(value: unknown, repository: string): string {
	if (
		!object(value) ||
		value.event !== "workflow_dispatch" ||
		value.head_branch !== "main" ||
		typeof value.head_sha !== "string" ||
		!/^[0-9a-f]{40}$/.test(value.head_sha) ||
		value.path !== ".github/workflows/agent-evals-promote.yml" ||
		value.conclusion !== "success" ||
		!object(value.repository) ||
		value.repository.full_name !== repository
	)
		throw new Error("Baseline handoff source rejected")
	return value.head_sha
}

// EvalBaselines.ProductMeasured: only an explicit measurement promotion may change the measurement inputs.
export async function requireCompatibleMeasurement(root: string, index: BaselineIndex, pins: SidePins): Promise<void> {
	if (!index.measurement) throw new Error("Establish a measurement baseline first")
	const measurement = await loadBaseline(root, index.measurement)
	if (!comparePins(measurement.record.evidence.result.pins, pins).compatible)
		throw new Error("A new measurement baseline needs explicit approval")
}

// EvalBaselines.ProposalBound: unrelated main changes are safe; changed baseline pointers require a new proposal.
export async function applyBaselineProposal(root: string, proposal: BaselineProposal): Promise<void> {
	const current = validateIndex(JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")))
	if (digestValue(current) !== digestValue(proposal.beforeIndex))
		throw new Error("Baseline index changed; request a new proposal")
	if (proposal.kind === "product")
		await requireCompatibleMeasurement(root, current, proposal.baseline.record.evidence.result.pins)
	await writeBaselineProposal(
		root,
		proposal.baseline,
		current,
		proposal.kind === "both" ? ["product", "measurement"] : [proposal.kind],
	)
}
