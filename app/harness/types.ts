import type { HarnessRuntime } from "../runner/index.js";

export interface CredentialBrokerRoute {
	readonly domain: string;
	readonly injection: {
		readonly type: "header" | "basic" | "cookie" | "query";
		readonly name?: string;
		readonly template?: string;
	};
	readonly methods?: readonly string[];
	readonly paths?: readonly string[];
}

export interface Harness extends HarnessRuntime {
	readonly label: string;
	readonly credential: string;
	readonly credentialBroker: CredentialBrokerRoute;
	readonly egress: readonly string[];
}
