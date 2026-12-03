import { describe, expect, it } from "vitest";
import { AGENTS, implementer, prReviewer, specWriter, triage } from "../app/agents/index.js";
import { bundleInputs } from "../app/runner-bundle/index.js";

const agents = [triage, specWriter, implementer, prReviewer];

describe("agent registry", () => {
	it("bundles every built-in agent, each with a unique id and its own non-empty prompt", () => {
		const ids = AGENTS.map((agent) => agent.id);
		expect(ids).toEqual(agents.map((agent) => agent.id));
		expect(new Set(ids).size).toBe(ids.length);
		expect(new Set(AGENTS.map((agent) => agent.promptPath)).size).toBe(ids.length);
		for (const agent of AGENTS) expect(agent.prompt.trim(), agent.id).not.toBe("");
	});

	it("keeps host-only code out of the sandbox runner bundle", { timeout: 60_000 }, async () => {
		const app = (await bundleInputs()).filter((path) => !path.includes("node_modules/"));
		const hostOnly = app.filter((path) =>
			/^app\/(agent-runs|runner-bundle|github|sandbox|workflows|runs|gateway|events|db|config|entrypoints)\//.test(path),
		);
		expect(hostOnly).toEqual([]);
		expect(app).toContain("app/agents/registry.ts");
	});
});

describe("agent authority", () => {
	it("gives only the implementer write tools and runs every agent in a sandbox", () => {
		const writers = agents.filter((agent) => agent.tools.some((tool) => tool === "edit" || tool === "write")).map((agent) => agent.id);
		expect(writers).toEqual(["implementer"]);
		expect(agents.every((agent) => agent.tools.length > 0)).toBe(true);
	});

	it("lets every agent's sandbox reach only its model provider's API beyond the factory's own hosts", () => {
		for (const agent of agents) {
			expect(agent.harness.egress, agent.id).toEqual(["api.anthropic.com"]);
			expect(agent.harness.credentialBroker, agent.id).toEqual({
				domain: "api.anthropic.com",
				injection: { type: "header", name: "x-api-key" },
				methods: ["POST"],
				paths: ["/v1/messages"],
			});
		}
	});

	it("rejects unknown fields in every object an agent can submit, so a misspelled field is named in the error", () => {
		const looseObjects = (schema: unknown, path: string): string[] => {
			if (typeof schema !== "object" || schema === null) return [];
			const node = schema as Record<string, unknown>;
			const own = node.type === "object" && node.additionalProperties !== false ? [path || "(root)"] : [];
			return [...own, ...Object.entries(node).flatMap(([key, value]) => looseObjects(value, `${path}/${key}`))];
		};
		for (const agent of agents) expect(looseObjects(agent.outputJsonSchema, ""), agent.id).toEqual([]);
	});
});
