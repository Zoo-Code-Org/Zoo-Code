import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { register } from "tsx/cjs/api"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const workflow = fs.readFileSync(path.join(repositoryRoot, ".github/workflows/code-qa.yml"), "utf8")
const extensionTurbo = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "src/turbo.json"), "utf8"))
const coreTurbo = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "packages/core/turbo.json"), "utf8"))

const workflowStep = (name) => {
	const match = workflow.match(new RegExp(`- name: ${name}\\n(?<body>(?:\\s{14,}.*\\n?)*)`))
	assert.ok(match?.groups?.body, `missing workflow step: ${name}`)
	return match.groups.body
}

const parseWorkflowStep = (name) => {
	const body = workflowStep(name)
	const field = (key) => {
		const line = body.split("\n").find((line) => line.trimStart().startsWith(`${key}:`))
		assert.ok(line, `missing ${key} field in workflow step: ${name}`)
		return line.slice(line.indexOf(":") + 1).trim()
	}
	return { if: field("if"), run: field("run") }
}

describe("platform unit-test workflow", () => {
	it("runs the local runner checks on both platforms", () => {
		const job = workflow.slice(workflow.indexOf("\n    unit-test:"))
		assert.match(job, /os: windows-latest/)
		assert.match(job, /os: ubuntu-latest/)
		assert.match(job, /- name: Validate local test runner\n +run: pnpm test:local-runner/)
		assert.doesNotMatch(workflowStep("Validate local test runner"), /if:|continue-on-error/)
		const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"))
		assert.equal(
			manifest.scripts["test:local-runner"],
			"node --test scripts/test-local.test.mjs scripts/test-local.integration.test.mjs",
		)
	})

	it("keeps coverage authoritative on Ubuntu and runs equivalent uninstrumented Windows tests", () => {
		assert.match(workflow, /name: ubuntu-latest[\s\S]*?collect-coverage: true/)
		assert.match(workflow, /name: windows-latest[\s\S]*?collect-coverage: false/)
		assert.ok(!workflow.includes("matrix.upload-coverage"))

		assert.deepEqual(parseWorkflowStep("Run extension coverage lanes"), {
			if: "matrix.collect-coverage",
			run: 'pnpm turbo run test:coverage:api test:coverage:core test:coverage:services test:coverage:misc test:coverage:tree-sitter --filter="zoo-code" --concurrency=2 --log-order grouped --output-logs new-only',
		})

		assert.deepEqual(parseWorkflowStep("Run extension test lanes"), {
			if: "${{ !matrix.collect-coverage }}",
			run: 'pnpm turbo run test:api test:core test:services test:misc test:tree-sitter --filter="zoo-code" --concurrency=2 --log-order grouped --output-logs new-only',
		})

		for (const [coverageStepName, plainStepName, coverageCommand, plainCommand] of [
			[
				"Run non-extension package coverage",
				"Run non-extension package tests",
				'test:coverage --filter="!@roo-code/core" --filter="!zoo-code"',
				'test --filter="!@roo-code/core" --filter="!zoo-code"',
			],
			[
				"Run core unit coverage",
				"Run core unit tests",
				'test:coverage:unit --filter="@roo-code/core"',
				'test:unit --filter="@roo-code/core"',
			],
			[
				"Run core integration coverage",
				"Run core integration tests",
				'test:coverage:integration --filter="@roo-code/core"',
				'test:integration --filter="@roo-code/core"',
			],
		]) {
			const coverageStep = parseWorkflowStep(coverageStepName)
			assert.equal(coverageStep.if, "matrix.collect-coverage")
			assert.ok(coverageStep.run.includes(coverageCommand), `missing command in step: ${coverageStepName}`)

			const plainStep = parseWorkflowStep(plainStepName)
			assert.equal(plainStep.if, "${{ !matrix.collect-coverage }}")
			assert.ok(plainStep.run.includes(plainCommand), `missing command in step: ${plainStepName}`)
			assert.ok(!plainStep.run.includes("--coverage"), `${plainStepName} must not collect coverage on Windows`)
		}

		assert.ok(!workflowStep("Run extension dist smoke test").includes("if:"))
	})

	it("does not run coverage verification or uploads on Windows", () => {
		for (const stepName of [
			"Verify extension coverage contract",
			"Verify extension coverage reports",
			"Merge extension coverage reports",
			"Verify coverage cache inputs",
			"Upload non-core coverage to Codecov",
			"Upload webview JSDOM coverage to Codecov",
			"Upload core unit coverage to Codecov",
			"Upload core integration coverage to Codecov",
			"Upload coverage reports to GitHub",
		]) {
			assert.match(workflowStep(stepName), /if: matrix\.collect-coverage/)
		}
	})

	it("keeps plain extension lanes aligned with coverage cache boundaries", () => {
		for (const lane of ["api", "core", "services", "misc", "tree-sitter"]) {
			const plainTask = extensionTurbo.tasks[`test:${lane}`]
			const coverageTask = extensionTurbo.tasks[`test:coverage:${lane}`]

			assert.deepEqual(plainTask.dependsOn, coverageTask.dependsOn)
			assert.deepEqual(plainTask.inputs, coverageTask.inputs)
		}
	})

	it("keeps plain core tasks aligned with coverage cache boundaries", () => {
		for (const lane of ["unit", "integration"]) {
			const plainTask = coreTurbo.tasks[`test:${lane}`]
			const coverageTask = coreTurbo.tasks[`test:coverage:${lane}`]

			assert.deepEqual(plainTask.dependsOn, coverageTask.dependsOn)
			assert.deepEqual(plainTask.inputs, coverageTask.inputs)
		}
	})
})

// ExtensionCiChecksCurrent: extension CI runs ESLint directly without its file cache.
describe("lint cache policy", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"))

	it("uses a separate content cache for staged extension files", () => {
		const commands = manifest["lint-staged"]["src/**/*.ts"]
		assert.equal(commands.length, 1)
		const command = commands[0]
		assert.match(command, /^pnpm --dir src exec eslint /)
		for (const option of ["--max-warnings=0", "--no-warn-ignored", "--cache", "--cache-strategy content"]) {
			assert.ok(command.split(" ").includes(option) || command.includes(`${option} `), `missing ${option}`)
		}
		assert.match(command, /--cache-location node_modules\/\.cache\/eslint\/\.eslintcache-staged$/)
	})

	it("runs extension CI lint directly without an ESLint cache", () => {
		const command = manifest.scripts["lint:ci"]
		assert.equal(typeof command, "string")
		const [otherPackages, extension] = command.split(" && ")
		assert.match(otherPackages, /^pnpm lint /)
		assert.ok(otherPackages.split(" ").includes("--force"))
		assert.ok(otherPackages.split(" ").includes("--filter=!zoo-code"))
		assert.equal(extension, "pnpm --dir src lint:ci")
		const extensionManifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "src/package.json"), "utf8"))
		const freshCommand = extensionManifest.scripts["lint:ci"].split(" ")
		assert.equal(freshCommand[0], "eslint")
		assert.ok(freshCommand.includes("."))
		assert.ok(freshCommand.includes("--max-warnings=0"))
		assert.ok(freshCommand.includes("--no-cache"))
		assert.ok(!freshCommand.some((option) => option === "--cache" || option.startsWith("--cache-")))
		assert.match(workflowStep("Lint"), /run: pnpm lint:ci\s*$/)
		assert.doesNotMatch(workflowStep("Lint"), /continue-on-error|if:/)
	})
})

describe("Knip quality gate", () => {
	it("runs analyzer challenge tests and both dependency graphs without allowing failure", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"))
		assert.equal(manifest.scripts.knip, "knip --treat-config-hints-as-errors")
		assert.equal(manifest.scripts["knip:production"], "knip --production --treat-config-hints-as-errors")
		assert.equal(manifest.scripts["test:knip-policy"], "node --test scripts/knip-policy.test.mjs")
		for (const [stepName, command] of [
			["Verify Knip guardrails", "pnpm test:knip-policy"],
			["Run knip checks", "pnpm knip"],
			["Run production Knip checks", "pnpm knip:production"],
		]) {
			assert.match(workflowStep(stepName), new RegExp(`run: ${command}\\s*$`))
			assert.doesNotMatch(workflowStep(stepName), /continue-on-error|if:/)
		}
		const job = workflow.match(/\n {4}knip:\n(?<body>[\s\S]*?)\n {4}compile:/)?.groups?.body
		assert.ok(job, "missing knip job")
		assert.doesNotMatch(job, /continue-on-error|if:/)
	})
})

describe("Code QA dependency install", () => {
	it("installs every job with a frozen lockfile", () => {
		const setups = workflow.match(/uses: \.\/\.github\/actions\/setup-node-pnpm\n/g) ?? []
		const frozen =
			workflow.match(
				/uses: \.\/\.github\/actions\/setup-node-pnpm\n\s+with:\n\s+install-args: "--frozen-lockfile"\n/g,
			) ?? []
		assert.ok(setups.length > 0, "missing setup-node-pnpm steps")
		assert.equal(frozen.length, setups.length)
	})
})

// The Code QA workflow must keep both runner tests in its command.
it("runs the runner contract and strict-environment integration tests in CI", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"))
	const command = manifest.scripts["test:code-qa-ci"].split(" ")
	for (const file of [
		"scripts/code-qa-workflow.test.mjs",
		"scripts/test-local.test.mjs",
		"scripts/test-local.integration.test.mjs",
	]) {
		assert.ok(command.includes(file), `CI must execute ${file}`)
	}
	assert.match(workflowStep("Validate Code QA workflow"), /run: pnpm test:code-qa-ci\s*$/)
	assert.doesNotMatch(workflowStep("Validate Code QA workflow"), /if:|continue-on-error/)
})

describe("draft pull request runner use", () => {
	const heavyJobs = {
		"code-qa": ["compile", "build-vsix", "unit-test"],
		e2e: ["e2e-mock"],
		"visual-regression": ["webview-visual", "extension-host-visual"],
		codeql: ["analyze"],
	}

	for (const [name, jobs] of Object.entries(heavyJobs)) {
		it(`${name} skips heavy jobs for drafts and runs them when the PR is ready`, () => {
			const config = fs.readFileSync(path.join(repositoryRoot, `.github/workflows/${name}.yml`), "utf8")
			const events = config.split("\nconcurrency:")[0]
			assert.match(events, /^ {4}pull_request:\n {8}types: \[opened, reopened, ready_for_review, synchronize\]$/m)
			assert.doesNotMatch(events, /^ {8}paths(?:-ignore)?:/m)
			if (name !== "codeql") {
				assert.match(events, /^ {4}merge_group:$/m)
			}

			for (const job of jobs) {
				const body = config.match(new RegExp(`^    ${job}:\\n((?:^ {8,}.*\\n|^\\n)*)`, "m"))?.[1]
				assert.ok(body, `missing job: ${job}`)
				const guard = body.match(/^ {8}if: (.+)$/m)?.[1]
				assert.equal(
					guard,
					job === "build-vsix"
						? "github.event_name == 'pull_request' && github.event.pull_request.draft == false"
						: "github.event_name != 'pull_request' || github.event.pull_request.draft == false",
					job,
				)
			}
		})
	}
})

describe("Extension Host visual test plan", () => {
	it("uses the fast plan only for pull requests and runs the step on merge groups", () => {
		const config = fs.readFileSync(path.join(repositoryRoot, ".github/workflows/visual-regression.yml"), "utf8")
		assert.match(config, /^ {4}merge_group:\n {8}types: \[checks_requested\]$/m)
		const job = config.split("\n    extension-host-visual:\n")[1]
		assert.ok(job, "missing extension-host-visual job")
		assert.match(
			job,
			/^ {8}if: github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.draft == false$/m,
		)

		const step = job.match(/^ {12}- name: Run Extension Host visual tests\n((?:^ {14,}.*\n)*)/m)?.[1]
		assert.equal(
			step,
			[
				"              env:",
				"                  VISUAL_PR_FAST: ${{ github.event_name == 'pull_request' && '1' || '' }}",
				"              run: xvfb-run -a pnpm --filter @roo-code/vscode-e2e test:visual:electron",
				"",
			].join("\n"),
		)
	})

	for (const [label, ci, flag, workers, visualRepeats, heartbeat] of [
		["full CI", "1", "", 2, 3, { fullyParallel: true, dependencies: ["visual"] }],
		["pull request CI", "1", "1", 1, 1, undefined],
		["local", "", "", 1, 1, { fullyParallel: false, dependencies: [] }],
	]) {
		it(`loads the expected projects and workers for ${label}`, () => {
			const { CI, VISUAL_PR_FAST } = process.env
			const loader = register({ namespace: `extension-host-visual-${label}` })
			try {
				process.env.CI = ci
				process.env.VISUAL_PR_FAST = flag
				const config = loader.require(
					"../apps/vscode-e2e/playwright-electron.config.ts",
					import.meta.url,
				).default
				assert.equal(config.workers, workers)
				assert.equal(config.fullyParallel, false)
				assert.deepEqual(config.projects, [
					{ name: "visual", testMatch: "electron.visual.ts", repeatEach: visualRepeats, workers: 1 },
					...(heartbeat
						? [{ name: "heartbeat", testMatch: "heartbeat.electron.ts", repeatEach: 1, ...heartbeat }]
						: []),
				])
			} finally {
				loader.unregister()
				if (CI === undefined) delete process.env.CI
				else process.env.CI = CI
				if (VISUAL_PR_FAST === undefined) delete process.env.VISUAL_PR_FAST
				else process.env.VISUAL_PR_FAST = VISUAL_PR_FAST
			}
		})
	}
})
