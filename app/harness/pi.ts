import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import { piDriver, type ThinkingLevel } from "../runner/index.js";
import type { CredentialBrokerRoute, Harness } from "./types.js";

export type { ThinkingLevel };

export const PI_PROVIDER_KEY_ENV: Readonly<Record<string, string>> = {
	anthropic: "ANTHROPIC_API_KEY",
	google: "GEMINI_API_KEY",
	openai: "OPENAI_API_KEY",
};

export interface PiOptions {
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	models?: () => MutableModels;
	credential?: string;
	credentialBroker?: CredentialBrokerRoute;
	egress?: string[];
}

export function pi(opts: PiOptions): Harness {
	const { provider, id } = opts.model;
	const credential = opts.credential ?? PI_PROVIDER_KEY_ENV[provider];
	if (!credential) {
		throw new Error(`pi: no default key for provider "${provider}"; pass credential, or use one of ${Object.keys(PI_PROVIDER_KEY_ENV).join(", ")}`);
	}
	const credentialBroker = opts.credentialBroker ?? defaultCredentialBroker(opts.model);
	if (!credentialBroker) throw new Error(`pi: no default credential broker route for API "${opts.model.api}"; pass credentialBroker`);
	const modelHost = new URL(opts.model.baseUrl).hostname;
	if (credentialBroker.domain !== modelHost) {
		throw new Error(`pi: credential broker domain "${credentialBroker.domain}" does not match model host "${modelHost}"`);
	}
	if (!credentialBroker.methods?.length || !credentialBroker.paths?.length) {
		throw new Error("pi: credentialBroker must restrict both methods and paths");
	}
	const thinkingLevel = opts.thinkingLevel ?? "medium";
	return {
		name: "pi",
		label: `${provider}/${id}`,
		credential,
		credentialBroker,
		egress: opts.egress ?? [modelHost],
		driver: piDriver({ model: opts.model, thinkingLevel, models: opts.models }),
	};
}

function defaultCredentialBroker(model: Model<Api>): CredentialBrokerRoute | undefined {
	const url = new URL(model.baseUrl);
	const route = (path: string, injection: CredentialBrokerRoute["injection"]): CredentialBrokerRoute => ({
		domain: url.hostname,
		injection,
		methods: ["POST"],
		paths: [`${url.pathname.replace(/\/+$/, "")}${path}`],
	});
	if (model.api === "anthropic-messages") return route("/v1/messages", { type: "header", name: "x-api-key" });
	if (model.api === "openai-responses") return route("/responses", { type: "header", name: "Authorization", template: `Bearer \${SECRET}` });
	if (model.api === "openai-completions")
		return route("/chat/completions", { type: "header", name: "Authorization", template: `Bearer \${SECRET}` });
	if (model.api === "google-generative-ai") return route("/models/*", { type: "header", name: "x-goog-api-key" });
}
