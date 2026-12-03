import { createHash } from "node:crypto";
import { ClientError } from "@renderinc/sdk";
import type { RepoContext } from "../config/index.js";
import { type SandboxClient, TRANSIENT } from "./client.js";

function sandboxGroupName(repo: Pick<RepoContext, "owner" | "name" | "fullName">): string {
	const suffix = createHash("sha256").update(repo.fullName).digest("hex").slice(0, 24);
	return `factory-${repo.owner}-${repo.name}-${suffix}`.replace(/[^A-Za-z0-9_.-]/g, "-");
}

export async function ensureSandboxGroup(client: SandboxClient, repo: RepoContext): Promise<string> {
	const name = sandboxGroupName(repo);
	const existing = await findSandboxGroup(client, name);
	if (existing) return existing;
	try {
		return (await client.call(() => client.api.createGroup({ name }), { retryOn: TRANSIENT })).id;
	} catch (err) {
		if (!(err instanceof ClientError) || err.statusCode !== 409) throw err;
		const raced = await findSandboxGroup(client, name);
		if (raced) return raced;
		throw err;
	}
}

async function findSandboxGroup(client: SandboxClient, name: string): Promise<string | undefined> {
	for (let cursor: string | undefined; ; ) {
		const page = await client.call(() => client.api.listGroups({ cursor, limit: 100 }), { retryOn: TRANSIENT });
		const match = page.find(({ sandboxGroup }) => sandboxGroup.name === name);
		if (match) return match.sandboxGroup.id;
		cursor = page.at(-1)?.cursor;
		if (page.length < 100 || !cursor) return undefined;
	}
}
