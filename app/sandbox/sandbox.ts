import { type SandboxNetworkPolicy, SandboxSnapshotNotFoundError, SandboxSnapshotNotReadyError } from "@renderinc/sdk";
import { z } from "zod";
import { config, type RepoContext } from "../config/index.js";
import { errorMessage, SHA } from "../util/index.js";
import { type SandboxClient, sandboxClient } from "./client.js";
import { githubCredential } from "./credentials.js";
import { egressHint, taskEgress } from "./egress.js";
import { ensureSandboxGroup } from "./groups.js";
import { log, SAFE_REF } from "./shell.js";
import {
	asRunner,
	type BuiltSnapshot,
	buildSnapshot,
	computeLockfileHash,
	ensureRunnerPayload,
	readToken,
	resolveBaseHead,
	runInstall,
	type SnapshotDeps,
	snapshotName,
} from "./snapshot.js";
import { APP_DIR, type OpenedSandbox, type Sandbox, type SandboxRef, type SnapshotManifest } from "./types.js";
import { verifySandbox } from "./verify.js";

const SnapshotManifestSchema = z.object({
	repo: z.string(),
	baseBranch: z.string(),
	sha: z.string().regex(SHA),
	lockfileHash: z.string(),
	install: z.string().nullable(),
	createdAt: z.string(),
}) satisfies z.ZodType<SnapshotManifest>;

function connectSandbox(id: string, sandboxGroupId: string, client?: SandboxClient): Sandbox {
	const get = () => client ?? sandboxClient();
	return {
		id,
		async brokerCredential(credential) {
			await get().brokerCredential(sandboxGroupId, credential);
		},
		async exec(command, opts = {}) {
			const c = get();
			const wrapped = opts.asRunner ? asRunner("bash", "-c", command) : command;
			return c.exec(id, wrapped, { timeoutMs: opts.timeoutMs ?? c.t.execTimeoutMs, signal: opts.signal });
		},
		async execStream(command, opts) {
			const c = get();
			return c.execStream(id, command, { ...opts, timeoutMs: opts.timeoutMs ?? c.t.execTimeoutMs });
		},
		async upload(path, data) {
			await get().upload(id, path, data);
		},
		async download(path, signal) {
			return get().download(id, path, signal);
		},
		async close() {
			await get().terminate(id);
		},
	};
}

export interface OpenSandboxDeps extends SnapshotDeps {
	client?: SandboxClient;
	resolveBaseHead?: (repo: RepoContext, deps: SnapshotDeps) => Promise<string>;
	buildSnapshot?: (client: SandboxClient, repo: RepoContext, sha: string, deps: SnapshotDeps) => Promise<BuiltSnapshot>;
}

export async function openSandbox(repo: RepoContext, ref: SandboxRef, deps: OpenSandboxDeps = {}): Promise<OpenedSandbox> {
	checkRef(ref);
	const client = deps.client ?? sandboxClient();
	const egress = taskEgress(repo);
	const sandboxGroupId = await ensureSandboxGroup(client, repo);
	const token = await (deps.readToken ?? readToken)(repo);
	await client.brokerCredential(sandboxGroupId, githubCredential(repo, token));
	const id = await createFromSnapshot(client, repo, sandboxGroupId, egress, deps);
	try {
		await client.waitRunning(id);
		await ensureRunnerPayload(client, id);
		const info = await verifySandbox(client, id);
		if (!info.runnerNonDumpable) throw new Error(`could not confirm the runner is non-dumpable in ${id}`);
		const manifest = SnapshotManifestSchema.parse(JSON.parse((await client.download(id, `${APP_DIR}/manifest.json`)).toString("utf8")));
		if (manifest.repo !== repo.fullName) throw new Error(`snapshot in ${id} is for ${manifest.repo}, not ${repo.fullName}`);

		const headSha = await fetchRef(client, id, repo, ref);
		const install = repo.config.install?.trim() || null;
		if (install) {
			const lockfileHash = await computeLockfileHash(client, id);
			if (lockfileHash !== manifest.lockfileHash || install !== manifest.install) {
				log("info", "reinstalling dependencies", { sandbox: id, repo: repo.fullName, headSha });
				await runInstall(client, id, install, egressHint(repo, egress));
			}
		}
		return { ...connectSandbox(id, sandboxGroupId, client), headSha, manifest };
	} catch (err) {
		await client.terminateQuietly(id);
		throw err;
	}
}

export async function withSandbox<S extends Sandbox, T>(open: () => Promise<S>, fn: (sandbox: S) => Promise<T>): Promise<T> {
	const sandbox = await open();
	try {
		return await fn(sandbox);
	} finally {
		await sandbox.close().catch((err: unknown) => log("warn", "could not close sandbox", { sandbox: sandbox.id, error: errorMessage(err) }));
	}
}

function checkRef(ref: SandboxRef): void {
	if (ref.kind === "branch" && !SAFE_REF.test(ref.name)) throw new Error(`unsupported branch name ${JSON.stringify(ref.name)}`);
	if (ref.kind === "pull") {
		if (!Number.isInteger(ref.number) || ref.number <= 0) throw new Error(`invalid pull request number ${ref.number}`);
		if (!SHA.test(ref.headSha)) throw new Error(`invalid head SHA ${JSON.stringify(ref.headSha)}`);
		if (ref.baseBranch !== undefined && !SAFE_REF.test(ref.baseBranch)) {
			throw new Error(`unsupported base branch name ${JSON.stringify(ref.baseBranch)}`);
		}
	}
}

function isSnapshotUnavailable(err: unknown): boolean {
	return err instanceof SandboxSnapshotNotFoundError || err instanceof SandboxSnapshotNotReadyError;
}

async function createFromSnapshot(
	client: SandboxClient,
	repo: RepoContext,
	sandboxGroupId: string,
	egress: SandboxNetworkPolicy,
	deps: OpenSandboxDeps,
): Promise<string> {
	const name = snapshotName(repo);
	const create = async () =>
		(
			await client.call(() =>
				client.api.create({
					sandboxGroupId,
					snapshotName: name,
					networkPolicy: egress,
					timeoutSeconds: config.sandbox.timeoutSeconds,
				}),
			)
		).id;
	try {
		return await create();
	} catch (err) {
		if (!isSnapshotUnavailable(err)) throw err;
		log("warn", "no available snapshot; building one inline", { repo: repo.fullName, snapshot: name, error: errorMessage(err) });
	}
	const sha = await (deps.resolveBaseHead ?? resolveBaseHead)(repo, deps);
	await (deps.buildSnapshot ?? buildSnapshot)(client, repo, sha, deps);
	try {
		return await create();
	} catch (err) {
		if (isSnapshotUnavailable(err)) {
			throw new Error(`no available snapshot named ${name} even after building one inline: ${errorMessage(err)}`, { cause: err });
		}
		throw err;
	}
}

async function fetchRef(client: SandboxClient, id: string, repo: RepoContext, ref: SandboxRef): Promise<string> {
	const quick = { timeoutMs: client.t.verifyTimeoutMs };
	const source = ref.kind === "branch" ? `refs/heads/${ref.name}` : `refs/pull/${ref.number}/head`;
	const refspecs = [source];
	if (ref.kind === "pull" && ref.baseBranch) refspecs.push(`+refs/heads/${ref.baseBranch}:refs/remotes/origin/${ref.baseBranch}`);
	await client.check(id, asRunner("git", "fetch", "--quiet", "--no-tags", "origin", ...refspecs), {
		timeoutMs: client.t.prepareTimeoutMs,
	});

	const fetched = (await client.check(id, asRunner("git", "rev-parse", "FETCH_HEAD^{commit}"), quick)).trim();
	if (!SHA.test(fetched)) throw new Error(`fetching ${source} gave ${JSON.stringify(fetched.slice(0, 100))}`);
	if (ref.kind === "pull" && fetched !== ref.headSha) {
		throw new Error(`head moved: ${repo.fullName}#${ref.number} is at ${fetched}, expected ${ref.headSha}`);
	}
	await client.check(id, asRunner("git", "checkout", "--quiet", "--detach", fetched), quick);
	return fetched;
}
