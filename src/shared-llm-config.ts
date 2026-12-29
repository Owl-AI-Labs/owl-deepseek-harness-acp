/**
 * Shared LLM/provider configuration reader across `$DSH_HOME` profiles.
 *
 * The DSH Web UI (and Desktop app) persist user-configured third-party
 * providers and models into their active profile's `cordis.patch.yml`
 * (`$DSH_HOME/profiles/web/cordis.patch.yml` or
 * `$DSH_HOME/profiles/desktop/cordis.patch.yml`), whereas CC-Switch and manual
 * global overrides typically write to `$DSH_HOME/cordis.patch.yml`.
 *
 * This module selectively extracts ONLY the transport-independent LLM/model
 * rows (`llm-pi-ai`, `llm-deepseek`, `llm-deepseek-account`, and safe
 * `agent-default-model` defaults) from sibling profiles and legacy
 * `settings.yaml`, deep-merging `llm-pi-ai.config.providers` so Web-UI-created
 * providers and home-patch / CC-Switch providers coexist without clobbering
 * each other. UI-only rows (`webserver`, `ui-*`, `hmr`, etc.) are never
 * imported.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { logDebug } from "./log.ts";
import { parseProviderProfile, type ProviderProfileSnapshot } from "./provider-credentials.ts";

export type PatchEntry = {
    id?: unknown;
    name?: unknown;
    disabled?: unknown;
    config?: Record<string, unknown>;
    insert?: unknown;
    [key: string]: unknown;
};

export interface SharedLlmConfig {
    /** Merged `llm-pi-ai` config (with `providers` deep-merged across layers). */
    piAiConfig?: Record<string, unknown>;
    /** Merged `llm-deepseek` config (api-key DeepSeek route). */
    deepseekConfig?: Record<string, unknown>;
    /** Merged `llm-deepseek-account` config. */
    deepseekAccountConfig?: Record<string, unknown>;
    /** Inherited `agent-default-model` selection when not overridden by home patch. */
    defaultModelConfig?: Record<string, unknown>;
    /** Source paths that contributed shared LLM configuration. */
    sources: string[];
}

export interface LoadSharedLlmOptions {
    /** Host patch loader (e.g. `appBoot.loadOptionalPatches`), if available. */
    loadPatch?: (path: string) => PatchEntry[] | undefined;
    /** Whether to include `$DSH_HOME/profiles/acp/cordis.patch.yml` (true in standalone boot). */
    includeAcpProfile?: boolean;
    /** Already-loaded `$DSH_HOME/cordis.patch.yml` rows (highest precedence). */
    homePatches?: readonly PatchEntry[];
}

const BUILTIN_DEFAULT_PROVIDERS = new Set([
    "deepseek-official",
    "deepseek",
    "deepseek-account",
]);

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
}

/**
 * Parse a `cordis.patch.yml` document safely without evaluating `!!js` tags,
 * so UI-only rows carrying JS expressions never block reading plain YAML
 * `llm-pi-ai` / `llm-deepseek` / `agent-default-model` entries.
 */
function parsePatchYamlSafe(path: string): PatchEntry[] | undefined {
    try {
        const raw = readFileSync(path, "utf8");
        const parsed: unknown = parseYaml(raw, {
            customTags: [
                {
                    tag: "tag:yaml.org,2002:js",
                    resolve: () => undefined,
                },
            ],
        });
        if (!Array.isArray(parsed)) return undefined;
        return parsed.filter((item): item is PatchEntry => asPlainObject(item) !== undefined);
    } catch (error: unknown) {
        logDebug(`shared-llm-config: failed to parse ${path}: ${String(error)}`);
        return undefined;
    }
}

function readPatchRows(
    path: string,
    loadPatch?: (path: string) => PatchEntry[] | undefined,
): PatchEntry[] | undefined {
    if (!existsSync(path)) return undefined;
    if (loadPatch !== undefined) {
        try {
            const loaded = loadPatch(path);
            if (Array.isArray(loaded)) return loaded;
        } catch (error: unknown) {
            logDebug(`shared-llm-config: host patch loader failed for ${path}, falling back to safe YAML parser: ${String(error)}`);
        }
    }
    return parsePatchYamlSafe(path);
}

function flattenPatchRows(rows: readonly PatchEntry[]): PatchEntry[] {
    const out: PatchEntry[] = [];
    const visit = (list: readonly unknown[]): void => {
        for (const item of list) {
            const row = asPlainObject(item) as PatchEntry | undefined;
            if (row === undefined) continue;
            out.push(row);
            if (Array.isArray(row.insert)) visit(row.insert);
        }
    };
    visit(rows);
    return out;
}

interface ExtractedLayer {
    source: string;
    piAiConfig?: Record<string, unknown>;
    piAiDisabled?: boolean;
    /** Provider keys mounted by separate custom-id `dsh-llm-pi-ai` rows (to avoid duplicate routes). */
    separatePiAiProviders: Set<string>;
    deepseekConfig?: Record<string, unknown>;
    deepseekAccountConfig?: Record<string, unknown>;
    defaultModelConfig?: Record<string, unknown>;
}

function extractFromPatchRows(
    source: string,
    rows: readonly PatchEntry[],
    options: { separateCustomPiAiIds?: boolean } = {},
): ExtractedLayer {
    const layer: ExtractedLayer = { source, separatePiAiProviders: new Set() };
    for (const row of flattenPatchRows(rows)) {
        const id = typeof row.id === "string" ? row.id : undefined;
        const name = typeof row.name === "string" ? row.name : undefined;
        const config = asPlainObject(row.config);

        const isCanonicalPiAi = id === "llm-pi-ai";
        const isPiAiPackage =
            name === "@deepseek-ai/dsh-llm-pi-ai" ||
            (name !== undefined && name.includes("dsh-llm-pi-ai"));
        if (isCanonicalPiAi || isPiAiPackage) {
            if (options.separateCustomPiAiIds === true && !isCanonicalPiAi && id !== undefined) {
                if (row.disabled !== true && config !== undefined) {
                    const providers = asPlainObject(config["providers"]);
                    if (providers !== undefined) {
                        for (const key of Object.keys(providers)) {
                            layer.separatePiAiProviders.add(key);
                        }
                    }
                }
                continue;
            }
            if (row.disabled === true) {
                layer.piAiDisabled = true;
            } else if (row.disabled === false) {
                layer.piAiDisabled = false;
            }
            if (config !== undefined) {
                const merged = mergePiAiConfigs(layer.piAiConfig, config);
                if (merged !== undefined) layer.piAiConfig = merged;
            }
            continue;
        }

        const isDeepseek =
            id === "llm-deepseek" ||
            id === "llm-deepseek-api-key" ||
            name === "@deepseek-ai/dsh-llm-deepseek-api-key" ||
            name === "@deepseek-ai/dsh-llm-deepseek";
        if (isDeepseek && config !== undefined && row.disabled !== true) {
            layer.deepseekConfig = { ...(layer.deepseekConfig ?? {}), ...structuredClone(config) };
            continue;
        }

        const isDeepseekAccount =
            id === "llm-deepseek-account" ||
            name === "@deepseek-ai/dsh-llm-deepseek-account";
        if (isDeepseekAccount && config !== undefined && row.disabled !== true) {
            layer.deepseekAccountConfig = {
                ...(layer.deepseekAccountConfig ?? {}),
                ...structuredClone(config),
            };
            continue;
        }

        const isDefaultModel =
            id === "agent-default-model" ||
            name === "@deepseek-ai/dsh-agent-default-model";
        if (isDefaultModel && config !== undefined && row.disabled !== true) {
            layer.defaultModelConfig = {
                ...(layer.defaultModelConfig ?? {}),
                ...structuredClone(config),
            };
        }
    }
    return layer;
}

function extractFromLegacySettings(home: string): ExtractedLayer | undefined {
    const settingsPath = join(home, "settings.yaml");
    if (!existsSync(settingsPath)) return undefined;
    try {
        const parsed = asPlainObject(parseYaml(readFileSync(settingsPath, "utf8")));
        if (parsed === undefined) return undefined;
        const layer: ExtractedLayer = { source: settingsPath, separatePiAiProviders: new Set() };
        const piAi = asPlainObject(parsed["llm-pi-ai"]);
        if (piAi !== undefined) layer.piAiConfig = structuredClone(piAi);
        const deepseek = asPlainObject(parsed["llm-deepseek"] ?? parsed["llm-deepseek-api-key"]);
        if (deepseek !== undefined) layer.deepseekConfig = structuredClone(deepseek);
        const deepseekAccount = asPlainObject(parsed["llm-deepseek-account"]);
        if (deepseekAccount !== undefined) layer.deepseekAccountConfig = structuredClone(deepseekAccount);
        const defaultModel = asPlainObject(parsed["agent-default-model"]);
        if (defaultModel !== undefined) layer.defaultModelConfig = structuredClone(defaultModel);
        return layer;
    } catch (error: unknown) {
        logDebug(`shared-llm-config: failed to parse ${settingsPath}: ${String(error)}`);
        return undefined;
    }
}

export function mergePiAiConfigs(
    base: Record<string, unknown> | undefined,
    overlay: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
    if (base === undefined) return overlay === undefined ? undefined : structuredClone(overlay);
    if (overlay === undefined) return structuredClone(base);
    const merged: Record<string, unknown> = {
        ...structuredClone(base),
        ...structuredClone(overlay),
    };
    const baseProviders = asPlainObject(base["providers"]);
    const overlayProviders = asPlainObject(overlay["providers"]);
    if (baseProviders !== undefined || overlayProviders !== undefined) {
        merged["providers"] = {
            ...(baseProviders !== undefined ? structuredClone(baseProviders) : {}),
            ...(overlayProviders !== undefined ? structuredClone(overlayProviders) : {}),
        };
    }
    return merged;
}

function orderedSiblingProfilePatchPaths(home: string, includeAcpProfile: boolean): string[] {
    const uiCandidates: { path: string; mtimeMs: number; rank: number }[] = [];
    const defs: [string, number][] = [
        ["desktop", 0],
        ["web", 1],
    ];
    for (const [profileName, rank] of defs) {
        const patchPath = join(home, "profiles", profileName, "cordis.patch.yml");
        if (!existsSync(patchPath)) continue;
        let mtimeMs = 0;
        try {
            mtimeMs = statSync(patchPath).mtimeMs;
        } catch {
            mtimeMs = 0;
        }
        uiCandidates.push({ path: patchPath, mtimeMs, rank });
    }
    // Older UI profile first, most recently edited UI profile last (wins conflicts);
    // on equal mtime, `web` wins over `desktop`.
    uiCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.rank - b.rank);
    const paths = uiCandidates.map((item) => item.path);

    if (includeAcpProfile) {
        const acpPatch = join(home, "profiles", "acp", "cordis.patch.yml");
        if (existsSync(acpPatch)) paths.push(acpPatch);
    }
    return paths;
}

function hasAnyProviderEntries(config: Record<string, unknown> | undefined): boolean {
    const providers = asPlainObject(config?.["providers"]);
    return providers !== undefined && Object.keys(providers).length > 0;
}

/**
 * Load and merge shared LLM/model configuration from `$DSH_HOME/settings.yaml`,
 * sibling profiles (`desktop`, `web`, optionally `acp`), and optional
 * `homePatches` (`$DSH_HOME/cordis.patch.yml`, highest precedence).
 */
export function loadSharedLlmConfig(
    home: string,
    options: LoadSharedLlmOptions = {},
): SharedLlmConfig {
    const siblingLayers: ExtractedLayer[] = [];

    const legacy = extractFromLegacySettings(home);
    if (legacy !== undefined) siblingLayers.push(legacy);

    const siblingPaths = orderedSiblingProfilePatchPaths(home, options.includeAcpProfile !== false);
    for (const patchPath of siblingPaths) {
        const rows = readPatchRows(patchPath, options.loadPatch);
        if (rows === undefined || rows.length === 0) continue;
        siblingLayers.push(extractFromPatchRows(patchPath, rows));
    }

    const homeLayer =
        options.homePatches !== undefined && options.homePatches.length > 0
            ? extractFromPatchRows(join(home, "cordis.patch.yml"), options.homePatches, {
                  separateCustomPiAiIds: true,
              })
            : undefined;

    let piAiConfig: Record<string, unknown> | undefined;
    let deepseekConfig: Record<string, unknown> | undefined;
    let deepseekAccountConfig: Record<string, unknown> | undefined;
    let siblingDefaultModel: Record<string, unknown> | undefined;
    const sources: string[] = [];

    const recordSource = (source: string): void => {
        if (!sources.includes(source)) sources.push(source);
    };

    for (const layer of siblingLayers) {
        if (layer.piAiConfig !== undefined && hasAnyProviderEntries(layer.piAiConfig)) {
            piAiConfig = mergePiAiConfigs(piAiConfig, layer.piAiConfig);
            recordSource(layer.source);
        }
        if (layer.deepseekConfig !== undefined && Object.keys(layer.deepseekConfig).length > 0) {
            deepseekConfig = { ...(deepseekConfig ?? {}), ...structuredClone(layer.deepseekConfig) };
            recordSource(layer.source);
        }
        if (layer.deepseekAccountConfig !== undefined && Object.keys(layer.deepseekAccountConfig).length > 0) {
            deepseekAccountConfig = {
                ...(deepseekAccountConfig ?? {}),
                ...structuredClone(layer.deepseekAccountConfig),
            };
            recordSource(layer.source);
        }
        if (layer.defaultModelConfig !== undefined && Object.keys(layer.defaultModelConfig).length > 0) {
            siblingDefaultModel = {
                ...(siblingDefaultModel ?? {}),
                ...structuredClone(layer.defaultModelConfig),
            };
            recordSource(layer.source);
        }
    }

    // Nothing from sibling profiles or legacy settings — let homePatches stand untouched.
    if (sources.length === 0) {
        return { sources: [] };
    }

    // Apply homePatches on top with highest precedence so home-level overrides
    // (such as CC-Switch) win per provider key without wiping out Web UI providers.
    if (homeLayer !== undefined) {
        if (homeLayer.piAiDisabled === true) {
            piAiConfig = undefined;
        } else if (homeLayer.piAiConfig !== undefined) {
            piAiConfig = mergePiAiConfigs(piAiConfig, homeLayer.piAiConfig);
        }
        if (piAiConfig !== undefined && homeLayer.separatePiAiProviders.size > 0) {
            const providers = asPlainObject(piAiConfig["providers"]);
            if (providers !== undefined) {
                const filtered = Object.fromEntries(
                    Object.entries(providers).filter(
                        ([key]) => !homeLayer.separatePiAiProviders.has(key),
                    ),
                );
                piAiConfig = { ...piAiConfig, providers: filtered };
            }
        }
        if (homeLayer.deepseekConfig !== undefined) {
            deepseekConfig =
                deepseekConfig === undefined
                    ? undefined
                    : { ...deepseekConfig, ...structuredClone(homeLayer.deepseekConfig) };
        }
        if (homeLayer.deepseekAccountConfig !== undefined) {
            deepseekAccountConfig =
                deepseekAccountConfig === undefined
                    ? undefined
                    : { ...deepseekAccountConfig, ...structuredClone(homeLayer.deepseekAccountConfig) };
        }
        if (homeLayer.defaultModelConfig !== undefined) {
            // Home patch explicitly owns agent-default-model; do not emit an overlay for it.
            siblingDefaultModel = undefined;
        }
    }

    // Guard inherited defaultModelConfig: only inherit when its provider is one
    // the ACP composition actually provides (built-in DeepSeek routes or a
    // provider present in the merged llm-pi-ai map).
    if (siblingDefaultModel !== undefined) {
        const provider = siblingDefaultModel["provider"];
        const mergedProviders = asPlainObject(piAiConfig?.["providers"]);
        const validProvider =
            provider === undefined ||
            provider === "" ||
            (typeof provider === "string" &&
                (BUILTIN_DEFAULT_PROVIDERS.has(provider) ||
                    homeLayer?.separatePiAiProviders.has(provider) === true ||
                    (mergedProviders !== undefined && Object.hasOwn(mergedProviders, provider))));
        if (!validProvider) {
            siblingDefaultModel = undefined;
        }
    }

    return {
        ...(piAiConfig !== undefined ? { piAiConfig } : {}),
        ...(deepseekConfig !== undefined ? { deepseekConfig } : {}),
        ...(deepseekAccountConfig !== undefined ? { deepseekAccountConfig } : {}),
        ...(siblingDefaultModel !== undefined ? { defaultModelConfig: siblingDefaultModel } : {}),
        sources,
    };
}

/**
 * Extract provider profile snapshots (apiKeyEnv, baseURL, headers) from
 * composed loader rows so credential checks stay accurate even when `settings`
 * is disabled or an older host's loader omits raw entry options.
 */
export function extractProviderProfilesFromRows(
    rows: Iterable<PatchEntry>,
): Record<string, ProviderProfileSnapshot> {
    const profiles: Record<string, ProviderProfileSnapshot> = {};
    for (const row of flattenPatchRows([...rows])) {
        if (row.disabled === true) continue;
        const id = typeof row.id === "string" ? row.id : undefined;
        const name = typeof row.name === "string" ? row.name : undefined;
        const config = asPlainObject(row.config);
        if (config === undefined) continue;

        const isPiAi =
            id === "llm-pi-ai" ||
            (name !== undefined && name.includes("dsh-llm-pi-ai"));
        if (isPiAi) {
            const providers = asPlainObject(config["providers"]);
            if (providers === undefined) continue;
            for (const [providerId, rawProfile] of Object.entries(providers)) {
                const parsed = parseProviderProfile(rawProfile);
                if (parsed !== undefined) {
                    profiles[providerId] = parsed;
                }
            }
            continue;
        }

        const isDeepseek =
            id === "llm-deepseek" ||
            id === "llm-deepseek-api-key" ||
            name === "@deepseek-ai/dsh-llm-deepseek-api-key" ||
            name === "@deepseek-ai/dsh-llm-deepseek";
        if (isDeepseek) {
            const parsed = parseProviderProfile(config);
            if (parsed !== undefined) {
                profiles["deepseek-official"] = parsed;
                profiles["deepseek"] = parsed;
            }
        }
    }
    return profiles;
}
