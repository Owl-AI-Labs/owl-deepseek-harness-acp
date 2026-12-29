import { describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import * as bridge from "../src/bridge/index.ts";
import { selfHarness } from "../src/bridge/self-harness.ts";
import {
    credentialBaseUrlNameFor,
    inspectProviderCredential,
    isProviderCredentialPresent,
    primaryCredentialNameFor,
    resolveProviderCredentialEnvNames,
} from "../src/provider-credentials.ts";

function makeCredentials() {
    const refs = new Map<string, { value: string; source: string }>();
    const records = new Map<string, { kind: string; payload?: unknown }>();
    const service = {
        resolve: async (ref: unknown) => {
            const hit = refs.get(String(ref));
            return hit === undefined ? undefined : { value: hit.value, source: hit.source };
        },
        describe: async (ref: unknown) => {
            const hit = refs.get(String(ref));
            return hit === undefined
                ? { configured: false }
                : { configured: true, source: hit.source, writable: hit.source !== "env" };
        },
        set: async (ref: unknown, value: string) => {
            refs.set(String(ref), { value, source: "file" });
        },
        unset: async (ref: unknown) => {
            refs.delete(String(ref));
        },
        readRecord: async (key: unknown) => records.get(String(key)),
    };
    return { refs, records, service };
}

describe("provider-credentials", () => {
    it("resolves CC-Switch custom apiKeyEnv from loader llm-pi-ai entry instead of guessing <ID>_API_KEY", async () => {
        const ctx = new Context();
        const creds = makeCredentials();
        creds.refs.set("CC_SWITCH_ANTHROPIC_TOKEN", { value: "sk-cc-123", source: "file" });

        ctx.provide("loader", {
            entries: () => [
                {
                    options: {
                        id: "llm-pi-ai",
                        name: "@deepseek-ai/dsh-llm-pi-ai",
                        config: {
                            providers: {
                                "openai-cc-switch": {
                                    displayName: "CC Switch Relay",
                                    apiKeyEnv: "CC_SWITCH_ANTHROPIC_TOKEN",
                                    api: "openai-completions",
                                    baseURL: "https://relay.example.com/v1",
                                },
                            },
                        },
                    },
                },
            ],
        });

        expect(resolveProviderCredentialEnvNames(ctx, "openai-cc-switch")).toEqual([
            "CC_SWITCH_ANTHROPIC_TOKEN",
        ]);
        expect(primaryCredentialNameFor(ctx, "openai-cc-switch")).toBe("CC_SWITCH_ANTHROPIC_TOKEN");
        expect(await isProviderCredentialPresent(ctx, creds.service, "openai-cc-switch")).toBe(true);
        expect(await inspectProviderCredential(ctx, creds.service, "openai-cc-switch")).toEqual({
            configured: true,
            kind: "api_key",
            label: "CC_SWITCH_ANTHROPIC_TOKEN",
            source: "file",
            envName: "CC_SWITCH_ANTHROPIC_TOKEN",
        });

        // A missing explicit apiKeyEnv must NOT be masked by an unrelated OPENAI_API_KEY.
        creds.refs.delete("CC_SWITCH_ANTHROPIC_TOKEN");
        creds.refs.set("OPENAI_API_KEY", { value: "sk-other", source: "env" });
        expect(await isProviderCredentialPresent(ctx, creds.service, "openai-cc-switch")).toBe(false);
    });

    it("resolves custom apiKeyEnv from settings service and boot snapshot", async () => {
        const ctxSettings = new Context();
        const creds = makeCredentials();
        creds.refs.set("MY_WEB_PROVIDER_KEY", { value: "sk-web", source: "env" });

        ctxSettings.provide("llm", {
            listConfigurableProviders: () => [
                {
                    provider: "web-relay",
                    settingsNs: "llm-pi-ai",
                    settingsPath: ["providers", "web-relay"],
                    baseURLEnv: "MY_WEB_BASE_URL",
                },
            ],
        });
        ctxSettings.provide("settings", {
            describe: () => [
                {
                    ns: "llm-pi-ai",
                    value: {
                        providers: {
                            "web-relay": { apiKeyEnv: "MY_WEB_PROVIDER_KEY" },
                        },
                    },
                },
            ],
        });

        expect(primaryCredentialNameFor(ctxSettings, "web-relay")).toBe("MY_WEB_PROVIDER_KEY");
        expect(credentialBaseUrlNameFor(ctxSettings, "web-relay")).toBe("MY_WEB_BASE_URL");
        expect(await isProviderCredentialPresent(ctxSettings, creds.service, "web-relay")).toBe(true);
        expect(await inspectProviderCredential(ctxSettings, creds.service, "web-relay")).toMatchObject({
            configured: true,
            kind: "environment",
            label: "MY_WEB_PROVIDER_KEY",
        });

        const ctxSnapshot = new Context();
        ctxSnapshot.provide("dshAcpProviderProfiles", {
            "cc-custom": { apiKeyEnv: "MY_WEB_PROVIDER_KEY", hasExplicitProfile: true },
        });
        expect(primaryCredentialNameFor(ctxSnapshot, "cc-custom")).toBe("MY_WEB_PROVIDER_KEY");
        expect(await isProviderCredentialPresent(ctxSnapshot, creds.service, "cc-custom")).toBe(true);
    });

    it("supports stored llm-pi-ai records, explicit auth headers, keyless local endpoints, nativeAuth env, and deepseek-account grants", async () => {
        const creds = makeCredentials();

        // 1. Stored llm-pi-ai OAuth record when apiKeyEnv is omitted
        const ctxRecord = new Context();
        creds.records.set("llm-pi-ai/openai-codex", { kind: "grant", payload: { access: "tok" } });
        expect(await isProviderCredentialPresent(ctxRecord, creds.service, "openai-codex")).toBe(true);
        expect(await inspectProviderCredential(ctxRecord, creds.service, "openai-codex")).toMatchObject({
            configured: true,
            kind: "other",
            label: "OAuth login",
        });

        // 2. Explicit auth header on custom profile
        const ctxHeader = new Context();
        ctxHeader.provide("dshAcpProviderProfiles", {
            "header-relay": {
                headers: { Authorization: "Bearer inline-token" },
                hasExplicitProfile: true,
            },
        });
        expect(await isProviderCredentialPresent(ctxHeader, creds.service, "header-relay")).toBe(true);
        expect(await inspectProviderCredential(ctxHeader, creds.service, "header-relay")).toMatchObject({
            configured: true,
            kind: "gateway",
            label: "Custom header",
        });

        // 3. Keyless local endpoint (e.g. Ollama)
        const ctxLocal = new Context();
        ctxLocal.provide("dshAcpProviderProfiles", {
            ollama: {
                baseURL: "http://localhost:11434/v1",
                hasExplicitProfile: true,
            },
        });
        expect(await isProviderCredentialPresent(ctxLocal, creds.service, "ollama")).toBe(true);

        // 4. Catalog nativeAuth env (e.g. google -> GEMINI_API_KEY)
        const ctxNative = new Context();
        creds.refs.set("GEMINI_API_KEY", { value: "AIza-test", source: "file" });
        ctxNative.provide("llm", {
            listConfigurableProviders: () => [
                { provider: "google", nativeAuth: { env: ["GEMINI_API_KEY"], oauth: false } },
            ],
        });
        expect(resolveProviderCredentialEnvNames(ctxNative, "google")[0]).toBe("GEMINI_API_KEY");
        expect(await isProviderCredentialPresent(ctxNative, creds.service, "google")).toBe(true);

        // 5. deepseek-account stored platform grant
        const ctxAccount = new Context();
        expect(await isProviderCredentialPresent(ctxAccount, creds.service, "deepseek-account")).toBe(false);
        creds.records.set("deepseek-account-platform/default", { kind: "grant", payload: { token: "t" } });
        expect(await isProviderCredentialPresent(ctxAccount, creds.service, "deepseek-account")).toBe(true);
        expect(await inspectProviderCredential(ctxAccount, creds.service, "deepseek-account")).toMatchObject({
            configured: true,
            kind: "other",
            label: "DeepSeek Account",
        });

        // 6. Numeric-prefixed provider id without apiKeyEnv must not throw TypeError in credentialRef
        const ctxNumeric = new Context();
        expect(await isProviderCredentialPresent(ctxNumeric, creds.service, "302ai")).toBe(false);
    });

    it("authenticates, opens sessions, saves keys, and logs out a CC-Switch provider through the ACP bridge", async () => {
        const ctx = new Context();
        for (const serviceName of bridge.inject) ctx.provide(serviceName, {});
        const creds = makeCredentials();
        creds.refs.set("CC_SWITCH_CUSTOM_KEY", { value: "sk-cc-switch", source: "file" });

        ctx.provide("dshAcpProviderProfiles", {
            "cc-switch-1": {
                apiKeyEnv: "CC_SWITCH_CUSTOM_KEY",
                baseURL: "https://cc.example.com/v1",
                hasExplicitProfile: true,
            },
        });
        const followup = vi.fn();
        ctx.set("agents", {
            create: vi.fn(async (opts: { sessionId: string; meta?: { cwd?: string } }) => ({
                agent: {
                    id: String(opts.sessionId),
                    session: {
                        id: String(opts.sessionId),
                        header: { id: String(opts.sessionId), cwd: opts.meta?.cwd ?? "/ws" },
                        snapshotEvents: () => [],
                    },
                    ctx: new Context(),
                    options: {},
                    cancel: vi.fn(),
                    followup,
                    steer: vi.fn(),
                    whenIdle: async () => {},
                },
                dispose: async () => {},
            })),
            get: () => undefined,
            resume: vi.fn(),
        });
        ctx.set("credentials", creds.service);
        ctx.set("llm", {
            listProviders: () => [{ id: "cc-switch-1", name: "CC Switch" }],
            listModels: async () => [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
            resolveModelInfo: async () => ({}),
        });
        ctx.set("agentDefaultModel", {
            currentSelection: () => ({ provider: "cc-switch-1", model: "claude-sonnet-4" }),
            saveSelection: async () => {},
        });
        ctx.set("permissionPresets", {
            names: [],
            defaultPreset: "read-only",
            resolve: (name: string) => ({ sandbox: name, approval: "ask", name, description: "" }),
            current: () => undefined,
            apply: () => {},
        });
        ctx.set("commands", { list: () => [], execute: async () => undefined });
        ctx.set("agentPresets", {
            resolve: async (id?: string) => ({ id: id ?? "standard" }),
            list: async () => [],
            mount: async () => {},
        });
        ctx.set("skills", { list: async () => [] });
        ctx.set("subagents", { drainContinuableDescendants: async () => {} });
        ctx.set("userQuestions", { registerProvider: () => () => {} });

        const input = new TransformStream();
        const output = new TransformStream();
        const writer = input.writable.getWriter();
        const reader = output.readable.getReader();
        const harness = selfHarness();
        delete harness.installModelSelection;

        await ctx.plugin(bridge, {
            stream: { readable: input.readable, writable: output.writable },
            harness,
            env: { NODE_ENV: "production" },
        });

        const messages: Record<string, unknown>[] = [];
        void (async () => {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) return;
                messages.push(value as Record<string, unknown>);
            }
        })();
        const call = async (id: number, method: string, params: unknown) => {
            await writer.write({ jsonrpc: "2.0", id, method, params });
            for (let attempt = 0; attempt < 200; attempt += 1) {
                const idx = messages.findIndex((m) => m["id"] === id);
                if (idx >= 0) return messages.splice(idx, 1)[0]!;
                await new Promise((r) => setTimeout(r, 10));
            }
            throw new Error(`timeout waiting for response ${id} (${method})`);
        };

        try {
            await call(1, "initialize", { protocolVersion: 1 });
            const created = await call(2, "session/new", { cwd: "/ws", mcpServers: [] });
            expect(created["error"]).toBeUndefined();
            expect((created["result"] as { sessionId?: string }).sessionId).toBeTruthy();

            // Authenticate saves to CC_SWITCH_CUSTOM_KEY, not CC_SWITCH_1_API_KEY
            const authRes = await call(3, "authenticate", {
                methodId: "api-key:cc-switch-1",
                _meta: { "api-key": { apiKey: "sk-updated" } },
            });
            expect(authRes["error"]).toBeUndefined();
            expect(creds.refs.get("CC_SWITCH_CUSTOM_KEY")?.value).toBe("sk-updated");
            expect(creds.refs.has("CC_SWITCH_1_API_KEY")).toBe(false);

            // Logout clears CC_SWITCH_CUSTOM_KEY
            const logoutRes = await call(4, "logout", { _meta: { provider: "cc-switch-1" } });
            expect(logoutRes["error"]).toBeUndefined();
            expect(creds.refs.has("CC_SWITCH_CUSTOM_KEY")).toBe(false);
        } finally {
            await ctx.fiber.dispose();
        }
    });
});
