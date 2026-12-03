import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RUNTIME = fileURLToPath(new URL("../sandbox/", import.meta.url));
const TOKEN = "ghs_scrubTestToken000000000000000000000";

const FAKE_RUNNER = `
import { existsSync, readFileSync, readSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--self-test")) {
	console.log(JSON.stringify({ ok: true, version: "fake" }));
	process.exit(0);
}
const head = Buffer.alloc(65536);
const first = head.subarray(0, readSync(0, head, 0, head.length, null)).toString("utf8");
if (first.includes('"mode":"no-read"')) process.exit(0);
const text = first + readFileSync(0, "utf8");
const input = JSON.parse(text);
if (input.probe) writeFileSync(input.probe, JSON.stringify({ argv: process.argv, env: process.env }));
const report = { input, args, cwd: process.cwd(), envKeys: Object.keys(process.env).sort() };
console.log(JSON.stringify({ type: "started" }));
console.log(JSON.stringify({ type: "report", report }));
process.stderr.write("fake runner diagnostics\\n");
if (input.mode === "hang") setInterval(() => {}, 1000);
else process.exit(input.mode === "fail" ? 3 : 0);
`;

const TIMEOUT_SHIM = `#!/usr/bin/env bash
while [ "\${1#-}" != "$1" ]; do shift; done
seconds=$1
shift
exec 3<&0
"$@" <&3 3<&- &
pid=$!
(sleep "$seconds" && kill "$pid") >/dev/null 2>&1 &
watcher=$!
wait "$pid"
status=$?
kill "$watcher" 2>/dev/null || exit 124
exit "$status"
`;

const TEE_SHIM = `#!/bin/sh
[ "$1" = -p ] && shift
exec /usr/bin/tee "$@"
`;

let tmp: string;
let env: NodeJS.ProcessEnv;
let root: string;
let app: string;
let repo: string;
let scratch: string;
let commit: string;

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) {
	return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
		const child = execFile(cmd, args, { cwd: opts.cwd, env: { ...env, ...opts.env } }, (err, stdout, stderr) => {
			resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr });
		});
		child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "EPIPE") reject(error);
		});
		child.stdin?.end(opts.input ?? "");
	});
}

async function git(args: string[], cwd?: string): Promise<string> {
	const ident = ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"];
	const res = await run("git", [...ident, ...args], { cwd });
	if (res.code !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
	return res.stdout.trim();
}

const bash = (script: string, args: string[] = [], extra: NodeJS.ProcessEnv = {}) => run("bash", [script, ...args], { env: extra });

beforeAll(async () => {
	tmp = await realpath(await mkdtemp(join(tmpdir(), "factory-scripts-")));
	const shim = join(tmp, "shim");
	await mkdir(join(tmp, "home"), { recursive: true });
	await mkdir(shim);
	await writeFile(join(shim, "timeout"), TIMEOUT_SHIM, { mode: 0o755 });
	await writeFile(join(shim, "tee"), TEE_SHIM, { mode: 0o755 });
	await writeFile(join(shim, "rg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	env = {
		PATH: `${shim}:${dirname(process.execPath)}:${process.env.PATH}`,
		HOME: join(tmp, "home"),
		GIT_CONFIG_GLOBAL: join(tmp, "home/.gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		DATABASE_URL: "postgres://must-not-leak",
	};

	const work = join(tmp, "work");
	await mkdir(work);
	await git(["init", "-q", "-b", "main"], work);
	await writeFile(join(work, "README.md"), "# widget\n");
	await writeFile(join(work, "package-lock.json"), '{"lockfileVersion":3}\n');
	await git(["add", "-A"], work);
	await git(["commit", "-q", "-m", "init"], work);
	commit = await git(["rev-parse", "HEAD"], work);
	await git(["clone", "-q", "--bare", work, join(tmp, "remote.git")]);

	root = join(tmp, "factory");
	app = join(root, "app");
	repo = join(root, "repo");
	scratch = join(root, "scratch");
	await mkdir(join(app, "runner"), { recursive: true });
	await mkdir(scratch, { recursive: true });
	await cp(RUNTIME, app, { recursive: true });
	await writeFile(join(app, "runner/runner.mjs"), FAKE_RUNNER);
	await writeFile(join(app, "gitconfig"), "[core]\n\tfsmonitor = false\n");
	const lines = {
		FACTORY_ROOT: root,
		FACTORY_APP_DIR: app,
		FACTORY_REPO_DIR: repo,
		FACTORY_SCRATCH_DIR: scratch,
		FACTORY_RUN_AS: userInfo().username,
		FACTORY_NODE: process.execPath,
		FACTORY_RUNNER_NODE: process.execPath,
		FACTORY_PATH: `${shim}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
	};
	await writeFile(
		join(app, "env"),
		Object.entries(lines)
			.map(([k, v]) => `${k}=${v}\n`)
			.join(""),
	);
	await git(["clone", "-q", "--single-branch", "--branch", "main", join(tmp, "remote.git"), repo]);
	await git(["-C", repo, "checkout", "-q", "-B", "main", commit]);
	await writeFile(
		join(app, "manifest.json"),
		JSON.stringify({ repo: "acme/widget", baseBranch: "main", sha: commit, lockfileHash: "", install: null, createdAt: "" }),
	);
});

afterAll(async () => {
	await rm(tmp, { recursive: true, force: true });
});

describe("verify.sh", { timeout: 30_000 }, () => {
	it("passes on a well-formed layout and describes the sandbox (non-root: no dumpability probe)", async () => {
		const res = await bash(join(app, "verify.sh"));
		expect(res.stderr).toBe("");
		expect(res.code).toBe(0);
		expect(JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "")).toMatchObject({
			runAs: userInfo().username,
			runnerNonDumpable: false,
			selfTest: { ok: true },
		});
		expect(await git(["-C", repo, "status", "--porcelain"])).toBe("");
	});

	it("fails when the prepared checkout has tracked modifications", async () => {
		await writeFile(join(repo, "README.md"), "changed\n");
		try {
			const res = await bash(join(app, "verify.sh"));
			expect(res.code).toBe(1);
			expect(res.stderr).toContain("tracked files modified");
		} finally {
			await git(["-C", repo, "checkout", "--", "README.md"]);
		}
	});

	it("fails when the remote URL carries credentials", async () => {
		const url = await git(["-C", repo, "config", "remote.origin.url"]);
		await git(["-C", repo, "config", "remote.origin.url", `https://x-access-token:${TOKEN}@github.com/acme/widget.git`]);
		try {
			const res = await bash(join(app, "verify.sh"));
			expect(res.code).toBe(1);
			expect(res.stderr).toContain("remote URL carries credentials");
			expect(res.stderr).not.toContain(TOKEN);
		} finally {
			await git(["-C", repo, "config", "remote.origin.url", url]);
		}
	});
});

describe("run-agent.sh", { timeout: 30_000 }, () => {
	async function runDir(name: string, input: object): Promise<string> {
		const dir = join(tmp, "runs", name);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(join(dir, "input.json"), JSON.stringify({ ...input, probe: `${dir}.probe` }));
		return dir;
	}

	const reportOf = (jsonl: string) => {
		const lines = jsonl
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		return lines.find((l) => l.type === "report").report;
	};

	it("feeds only the task input to a runner configured for brokered credentials", async () => {
		const dir = await runDir("run-ok", { mode: "ok", task: "hello" });
		const res = await bash(join(app, "run-agent.sh"), [dir, "30"]);
		expect(res.code).toBe(0);
		expect(res.stderr).toContain("fake runner diagnostics");
		expect(await readFile(`${dir}.exit`, "utf8")).toBe("0\n");
		expect(await readFile(`${dir}.pid`, "utf8")).toMatch(/^[1-9]\d*\n$/);
		const jsonl = await readFile(`${dir}.jsonl`, "utf8");
		expect(res.stdout).toBe(jsonl);
		const report = reportOf(jsonl);
		expect(report).toMatchObject({ input: { task: "hello" }, args: ["--brokered-key"], cwd: repo });
		expect(report.envKeys).not.toContain("DATABASE_URL");
		expect(report.envKeys).toEqual(expect.arrayContaining(["HOME", "PATH", "TMPDIR", "GIT_CONFIG_GLOBAL"]));
	});

	it.each([
		["fails", "fail", "30", 3],
		["times out", "hang", "1", 124],
	])("writes the same output to stdout and the file and keeps the runner's status when the runner %s", async (_, mode, seconds, status) => {
		const dir = await runDir(`run-${mode}`, { mode });
		const res = await bash(join(app, "run-agent.sh"), [dir, seconds]);
		expect(res.code).toBe(status);
		expect(await readFile(`${dir}.exit`, "utf8")).toBe(`${status}\n`);
		const jsonl = await readFile(`${dir}.jsonl`, "utf8");
		expect(jsonl).toContain('"type":"report"');
		expect(res.stdout).toBe(jsonl);
	});
});
