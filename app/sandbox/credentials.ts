import { createHash } from "node:crypto";
import type { RepoContext } from "../config/index.js";
import type { CredentialBrokerRoute } from "../harness/index.js";
import type { BrokerCredential } from "./types.js";

export function githubCredential(repo: RepoContext, value: string): BrokerCredential {
	return {
		id: credentialId("github", repo.fullName),
		domain: "github.com",
		value,
		injection: { type: "basic", template: `x-access-token:\${SECRET}` },
		methods: ["GET", "POST"],
		paths: [`/${repo.owner}/${repo.name}.git/**`],
	};
}

export function modelCredential(credential: string, route: CredentialBrokerRoute, value: string): BrokerCredential {
	return {
		id: credentialId("model", credential),
		domain: route.domain,
		value,
		injection: { ...route.injection },
		...(route.methods ? { methods: [...route.methods] } : {}),
		...(route.paths ? { paths: [...route.paths] } : {}),
	};
}

function credentialId(kind: string, source: string): string {
	return `factory-${kind}-${createHash("sha256").update(source).digest("hex").slice(0, 24)}`;
}
