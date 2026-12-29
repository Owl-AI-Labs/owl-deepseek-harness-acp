import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
    extractProviderProfilesFromRows,
    loadSharedLlmConfig,
} from "../src/shared-llm-config.ts";

const tempDirs: string[] = [];

function makeHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "dsh-acp-shared-llm-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("loadSharedLlmConfig", () => {
    it("loads Web UI created llm-pi-ai providers and ignores UI-only rows and !!js tags", () => {
        const home = makeHome();
        const webDir = join(home, "profiles", "web");
        mkdirSync(webDir, { recursive: true });
        writeFileSync(
            join(webDir, "cordis.patch.yml"),
            [
                "- id: ui-settings-general",
                "  name: '@deepseek-ai/dsh-client-ui-settings-general'",
                "  config:",
                "    welcomeNoticeVersion: 2026-09-28.1",
                "- id: webserver",
                "  config:",
                "    port: !!js process.env.PORT ?? 3000",
                "- id: llm-pi-ai",
                "  name: '@deepseek-ai/dsh-llm-pi-ai'",
                "  config:",
                "    providers:",
                "      openrouter-web:",
                "        displayName: OpenRouter (Web)",
                "        apiKeyEnv: OPENROUTER_WEB_KEY",
                "        api: openai-completions",
                "        baseURL: https://openrouter.ai/api/v1",
                "        models:",
                "          - id: anthropic/claude-sonnet-4",
                "            name: Claude Sonnet 4",
                "- id: agent-default-model",
                "  name: '@deepseek-ai/dsh-agent-default-model'",
                "  config:",
                "    provider: openrouter-web",
                "    model: anthropic/claude-sonnet-4",
                "    reasoningEffort: high",
                "",
            ].join("\n"),
        );

        const shared = loadSharedLlmConfig(home);
        expect(shared.sources).toEqual([join(webDir, "cordis.patch.yml")]);
        expect(shared.piAiConfig).toEqual({
            providers: {
                "openrouter-web": {
                    displayName: "OpenRouter (Web)",
                    apiKeyEnv: "OPENROUTER_WEB_KEY",
                    api: "openai-completions",
                    baseURL: "https://openrouter.ai/api/v1",
                    models: [{ id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4" }],
                },
            },
        });
        expect(shared.defaultModelConfig).toEqual({
            provider: "openrouter-web",
            model: "anthropic/claude-sonnet-4",
            reasoningEffort: "high",
        });
    });

    it("deep-merges Web UI providers with home cordis.patch.yml CC-Switch providers, home winning conflicts", () => {
        const home = makeHome();
        const webDir = join(home, "profiles", "web");
        mkdirSync(webDir, { recursive: true });
        writeFileSync(
            join(webDir, "cordis.patch.yml"),
            [
                "- id: llm-pi-ai",
                "  config:",
                "    providers:",
                "      web-only:",
                "        apiKeyEnv: WEB_ONLY_KEY",
                "        api: openai-completions",
                "        baseURL: https://web.example.com/v1",
                "      shared-route:",
                "        apiKeyEnv: WEB_SHARED_KEY",
                "        api: openai-completions",
                "        baseURL: https://old.example.com/v1",
                "",
            ].join("\n"),
        );

        const homePatches = [
            {
                id: "llm-pi-ai",
                config: {
                    providers: {
                        "cc-switch-only": {
                            apiKeyEnv: "CC_SWITCH_KEY",
                            api: "anthropic-messages",
                            baseURL: "https://cc.example.com",
                        },
                        "shared-route": {
                            apiKeyEnv: "HOME_SHARED_KEY",
                            api: "openai-completions",
                            baseURL: "https://new.example.com/v1",
                        },
                    },
                },
            },
        ];

        const shared = loadSharedLlmConfig(home, { homePatches });
        const providers = shared.piAiConfig?.["providers"] as Record<string, { apiKeyEnv?: string }>;
        expect(Object.keys(providers).sort()).toEqual(["cc-switch-only", "shared-route", "web-only"]);
        expect(providers["web-only"]?.apiKeyEnv).toBe("WEB_ONLY_KEY");
        expect(providers["cc-switch-only"]?.apiKeyEnv).toBe("CC_SWITCH_KEY");
        expect(providers["shared-route"]?.apiKeyEnv).toBe("HOME_SHARED_KEY");
    });

    it("orders desktop and web profiles by mtime and does not inherit unknown plugin default providers", () => {
        const home = makeHome();
        const webDir = join(home, "profiles", "web");
        const desktopDir = join(home, "profiles", "desktop");
        mkdirSync(webDir, { recursive: true });
        mkdirSync(desktopDir, { recursive: true });

        const webPatch = join(webDir, "cordis.patch.yml");
        const desktopPatch = join(desktopDir, "cordis.patch.yml");

        writeFileSync(
            webPatch,
            [
                "- id: llm-pi-ai",
                "  config:",
                "    providers:",
                "      relay:",
                "        apiKeyEnv: OLD_WEB_KEY",
                "- id: agent-default-model",
                "  config:",
                "    provider: uninstalled-web-plugin",
                "    model: mystery-model",
                "",
            ].join("\n"),
        );
        writeFileSync(
            desktopPatch,
            [
                "- id: llm-pi-ai",
                "  config:",
                "    providers:",
                "      relay:",
                "        apiKeyEnv: NEWER_DESKTOP_KEY",
                "",
            ].join("\n"),
        );

        const older = new Date("2026-01-01T00:00:00Z");
        const newer = new Date("2026-06-01T00:00:00Z");
        utimesSync(webPatch, older, older);
        utimesSync(desktopPatch, newer, newer);

        const shared = loadSharedLlmConfig(home);
        const providers = shared.piAiConfig?.["providers"] as Record<string, { apiKeyEnv?: string }>;
        expect(providers["relay"]?.apiKeyEnv).toBe("NEWER_DESKTOP_KEY");
        expect(shared.defaultModelConfig).toBeUndefined();
    });

    it("excludes providers separately mounted under custom-id dsh-llm-pi-ai home rows", () => {
        const home = makeHome();
        const webDir = join(home, "profiles", "web");
        mkdirSync(webDir, { recursive: true });
        writeFileSync(
            join(webDir, "cordis.patch.yml"),
            [
                "- id: llm-pi-ai",
                "  config:",
                "    providers:",
                "      dup-route:",
                "        apiKeyEnv: WEB_KEY",
                "      web-route:",
                "        apiKeyEnv: WEB_ONLY_KEY",
                "",
            ].join("\n"),
        );

        const homePatches = [
            {
                insert: [
                    {
                        id: "cc-switch-pi-ai",
                        name: "@deepseek-ai/dsh-llm-pi-ai",
                        config: {
                            providers: {
                                "dup-route": { apiKeyEnv: "CC_SWITCH_KEY" },
                            },
                        },
                    },
                ],
            },
        ];

        const shared = loadSharedLlmConfig(home, { homePatches });
        const providers = shared.piAiConfig?.["providers"] as Record<string, unknown>;
        expect(Object.keys(providers)).toEqual(["web-route"]);

        const profiles = extractProviderProfilesFromRows([
            ...homePatches,
            ...(shared.piAiConfig !== undefined ? [{ id: "llm-pi-ai", config: shared.piAiConfig }] : []),
        ]);
        expect(profiles["dup-route"]?.apiKeyEnv).toBe("CC_SWITCH_KEY");
        expect(profiles["web-route"]?.apiKeyEnv).toBe("WEB_ONLY_KEY");
    });
});
