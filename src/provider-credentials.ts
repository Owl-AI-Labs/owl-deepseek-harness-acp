/**
 * Runtime-aware provider credential resolution.
 *
 * DeepSeek Harness provider routes — especially third-party routes created by
 * the Web UI or CC-Switch under `llm-pi-ai` — declare their own `apiKeyEnv`
 * reference (or authenticate via stored credential records / explicit request
 * headers / account grants) rather than following a fixed `<PROVIDER_ID>_API_KEY`
 * naming convention.
 *
 * This module inspects the live composition (`llm.listConfigurableProviders()`,
 * `settings`, `loader`, and the boot-provided `dshAcpProviderProfiles` snapshot)
 * so auth gates, status reporting, login, and logout all target the exact
 * credential each provider actually uses.
 */

import type { Context } from "@deepseek-ai/cordis";
import { credentialRef } from "@deepseek-ai/dsh-credentials";

import {
    credentialBaseUrlName,
    credentialEnvNames,
    isDeepseekRoute,
    primaryCredentialName,
} from "./auth.ts";

const VALID_REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_KEY_SEGMENT = /^[a-z][a-z0-9-]*$/;

const DEEPSEEK_ACCOUNT_PROVIDER = "deepseek-account";
const DEEPSEEK_ACCOUNT_RECORD_KEY = "deepseek-account-platform/default";
const PI_AI_RECORD_SCOPE = "llm-pi-ai";

const AUTH_HEADER_NAMES = new Set([
    "authorization",
    "x-api-key",
    "api-key",
    "x-goog-api-key",
    "x-auth-token",
    "x-dsh-auth-token",
]);

export interface ProviderProfileSnapshot {
    apiKeyEnv?: string;
    baseURL?: string;
    headers?: Record<string, string>;
    hasExplicitProfile?: boolean;
}

interface ConfigurableProviderLike {
    provider: string;
    settingsNs?: string;
    settingsPath?: readonly string[];
    declared?: boolean;
    nativeAuth?: {
        env?: readonly string[];
        oauth?: boolean;
    };
    baseURLEnv?: string;
}

interface CredentialsLike {
    resolve(ref: unknown): Promise<{ value: string; source?: string } | undefined>;
    describe(ref: unknown): Promise<{ configured: boolean; source?: string; writable?: boolean }>;
    readRecord?(key: unknown): Promise<{ kind?: string; payload?: unknown } | undefined>;
}

interface LoaderEntryLike {
    options?: {
        id?: unknown;
        name?: unknown;
        config?: unknown;
    };
}

export interface ProviderCredentialInfo {
    configured: boolean;
    kind?: "api_key" | "environment" | "gateway" | "other";
    label?: string;
    source?: string;
    envName?: string;
}

export function isValidCredentialRefName(name: string): boolean {
    return VALID_REF_NAME.test(name);
}

export function isValidCredentialKeySegment(segment: string): boolean {
    return VALID_KEY_SEGMENT.test(segment);
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
}

function walkPath(root: unknown, path: readonly string[]): unknown {
    let cursor = root;
    for (const segment of path) {
        const record = asPlainObject(cursor);
        if (record === undefined) return undefined;
        cursor = record[segment];
    }
    return cursor;
}

function extractHeaders(raw: unknown): Record<string, string> | undefined {
    const obj = asPlainObject(raw);
    if (obj === undefined) return undefined;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(obj)) {
        if (typeof value === "string" && value.trim().length > 0) {
            headers[key] = value.trim();
        }
    }
    return Object.keys(headers).length > 0 ? headers : undefined;
}

export function hasExplicitAuthHeader(headers: Record<string, string> | undefined): boolean {
    if (headers === undefined) return false;
    for (const [key, value] of Object.entries(headers)) {
        if (AUTH_HEADER_NAMES.has(key.toLowerCase()) && value.trim().length > 0) {
            return true;
        }
    }
    return false;
}

export function parseProviderProfile(raw: unknown): ProviderProfileSnapshot | undefined {
    const obj = asPlainObject(raw);
    if (obj === undefined) return undefined;
    const apiKeyEnv =
        typeof obj["apiKeyEnv"] === "string" && obj["apiKeyEnv"].trim().length > 0
            ? obj["apiKeyEnv"].trim()
            : undefined;
    const baseURL =
        typeof obj["baseURL"] === "string" && obj["baseURL"].trim().length > 0
            ? obj["baseURL"].trim()
            : undefined;
    const headers = extractHeaders(obj["headers"]);
    return {
        ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
        ...(baseURL !== undefined ? { baseURL } : {}),
        ...(headers !== undefined ? { headers } : {}),
        hasExplicitProfile: true,
    };
}

function findConfigurableProvider(
    ctx: Context,
    provider: string | undefined,
): ConfigurableProviderLike | undefined {
    if (provider === undefined || provider.length === 0) return undefined;
    try {
        const llm = ctx.get("llm") as
            | { listConfigurableProviders?: () => readonly ConfigurableProviderLike[] }
            | undefined;
        const list = llm?.listConfigurableProviders?.();
        if (!Array.isArray(list)) return undefined;
        return list.find((entry) => entry.provider === provider);
    } catch {
        return undefined;
    }
}

function findProfileInSettings(
    ctx: Context,
    provider: string | undefined,
    configurable: ConfigurableProviderLike | undefined,
): ProviderProfileSnapshot | undefined {
    try {
        const settings = ctx.get("settings") as
            | { describe?: (options?: { redactSecrets?: boolean }) => readonly { ns: string; value: unknown }[] }
            | undefined;
        const namespaces = settings?.describe?.({ redactSecrets: true });
        if (!Array.isArray(namespaces)) return undefined;

        if (configurable?.settingsNs !== undefined) {
            const ns = namespaces.find((entry) => entry.ns === configurable.settingsNs);
            const raw = walkPath(ns?.value, configurable.settingsPath ?? []);
            const parsed = parseProviderProfile(raw);
            if (parsed !== undefined) return parsed;
        }

        if (provider !== undefined && !isDeepseekRoute(provider)) {
            const piAi = namespaces.find((entry) => entry.ns === "llm-pi-ai");
            const raw = walkPath(piAi?.value, ["providers", provider]);
            const parsed = parseProviderProfile(raw);
            if (parsed !== undefined) return parsed;
        }

        if (isDeepseekRoute(provider)) {
            const deepseek = namespaces.find(
                (entry) => entry.ns === "llm-deepseek" || entry.ns === "llm-deepseek-api-key",
            );
            const parsed = parseProviderProfile(deepseek?.value);
            if (parsed !== undefined) return parsed;
        }
    } catch {
        // Optional service or older host.
    }
    return undefined;
}

function entryMatchesPlugin(entry: LoaderEntryLike, id: string, packageToken: string): boolean {
    const optId = entry.options?.id;
    if (optId === id) return true;
    const optName = entry.options?.name;
    return typeof optName === "string" && optName.includes(packageToken);
}

function findProfileInLoader(
    ctx: Context,
    provider: string | undefined,
    configurable: ConfigurableProviderLike | undefined,
): ProviderProfileSnapshot | undefined {
    try {
        const loader = ctx.get("loader") as
            | { entries?: () => Iterable<LoaderEntryLike> }
            | undefined;
        if (typeof loader?.entries !== "function") return undefined;
        const entries = [...loader.entries()];

        if (configurable?.settingsNs !== undefined) {
            for (const entry of entries) {
                if (entry.options?.id !== configurable.settingsNs) continue;
                const raw = walkPath(entry.options?.config, configurable.settingsPath ?? []);
                const parsed = parseProviderProfile(raw);
                if (parsed !== undefined) return parsed;
            }
        }

        if (provider !== undefined && !isDeepseekRoute(provider)) {
            for (const entry of entries) {
                if (!entryMatchesPlugin(entry, "llm-pi-ai", "dsh-llm-pi-ai")) continue;
                const raw = walkPath(entry.options?.config, ["providers", provider]);
                const parsed = parseProviderProfile(raw);
                if (parsed !== undefined) return parsed;
            }
        }

        if (isDeepseekRoute(provider)) {
            for (const entry of entries) {
                if (
                    !entryMatchesPlugin(entry, "llm-deepseek", "dsh-llm-deepseek-api-key") &&
                    !entryMatchesPlugin(entry, "llm-deepseek-api-key", "dsh-llm-deepseek-api-key")
                ) {
                    continue;
                }
                const parsed = parseProviderProfile(entry.options?.config);
                if (parsed !== undefined) return parsed;
            }
        }
    } catch {
        // Optional loader inspection.
    }
    return undefined;
}

function findProfileInBootSnapshot(
    ctx: Context,
    provider: string | undefined,
): ProviderProfileSnapshot | undefined {
    const snapshot = ctx.get("dshAcpProviderProfiles") as
        | Record<string, ProviderProfileSnapshot>
        | undefined;
    if (snapshot === undefined || typeof snapshot !== "object") return undefined;
    if (provider !== undefined && snapshot[provider] !== undefined) return snapshot[provider];
    if (isDeepseekRoute(provider)) {
        return snapshot["deepseek-official"] ?? snapshot["deepseek"];
    }
    return undefined;
}

export function resolveProviderProfile(
    ctx: Context,
    provider: string | undefined,
): {
    profile: ProviderProfileSnapshot | undefined;
    configurable: ConfigurableProviderLike | undefined;
} {
    const configurable = findConfigurableProvider(ctx, provider);
    const profile =
        findProfileInSettings(ctx, provider, configurable) ??
        findProfileInLoader(ctx, provider, configurable) ??
        findProfileInBootSnapshot(ctx, provider);
    return { profile, configurable };
}

/**
 * Resolve the ordered, deduplicated API-key credential env ref names for a
 * provider route.
 *
 * When the provider's live config declares an explicit `apiKeyEnv` (e.g.
 * CC-Switch or a custom Web UI provider), that reference is authoritative and
 * replaces the synthesized `<PROVIDER>_API_KEY` guess.
 */
export function resolveProviderCredentialEnvNames(
    ctx: Context,
    provider: string | undefined,
): string[] {
    if (provider === DEEPSEEK_ACCOUNT_PROVIDER) return [];
    const { profile, configurable } = resolveProviderProfile(ctx, provider);
    if (profile?.apiKeyEnv !== undefined) {
        return [profile.apiKeyEnv];
    }

    const candidates: string[] = [];
    const push = (name: string | undefined): void => {
        if (name === undefined) return;
        const trimmed = name.trim();
        if (trimmed.length === 0 || trimmed.endsWith("_BASE_URL")) return;
        if (!candidates.includes(trimmed)) candidates.push(trimmed);
    };

    for (const envName of configurable?.nativeAuth?.env ?? []) {
        push(envName);
    }
    for (const envName of credentialEnvNames(provider)) {
        push(envName);
    }
    return candidates;
}

export function primaryCredentialNameFor(ctx: Context, provider: string | undefined): string {
    return resolveProviderCredentialEnvNames(ctx, provider)[0] ?? primaryCredentialName(provider);
}

export function credentialBaseUrlNameFor(ctx: Context, provider: string | undefined): string {
    const { configurable } = resolveProviderProfile(ctx, provider);
    if (typeof configurable?.baseURLEnv === "string" && configurable.baseURLEnv.trim().length > 0) {
        return configurable.baseURLEnv.trim();
    }
    return credentialBaseUrlName(provider);
}

async function hasDeepseekAccountGrant(
    ctx: Context,
    credentials: CredentialsLike,
): Promise<boolean> {
    try {
        const account = ctx.get("deepseekAccount") as
            | { getState?: () => Promise<{ status?: string }> }
            | undefined;
        if (typeof account?.getState === "function") {
            const state = await account.getState();
            if (state?.status === "credential-stored") return true;
        }
    } catch {
        // Fall through to credential record check.
    }
    try {
        if (typeof credentials.readRecord === "function") {
            const record = await credentials.readRecord(DEEPSEEK_ACCOUNT_RECORD_KEY);
            if (record !== undefined) return true;
        }
    } catch {
        // Missing or unsupported record store.
    }
    return false;
}

async function readPiAiCredentialRecord(
    credentials: CredentialsLike,
    provider: string | undefined,
): Promise<{ kind?: string } | undefined> {
    if (provider === undefined || !isValidCredentialKeySegment(provider)) return undefined;
    if (typeof credentials.readRecord !== "function") return undefined;
    try {
        return await credentials.readRecord(`${PI_AI_RECORD_SCOPE}/${provider}`);
    } catch {
        return undefined;
    }
}

function isKeylessCustomEndpoint(
    profile: ProviderProfileSnapshot | undefined,
    configurable: ConfigurableProviderLike | undefined,
): boolean {
    if (profile?.hasExplicitProfile !== true) return false;
    if (profile.apiKeyEnv !== undefined) return false;
    if (profile.baseURL === undefined) return false;
    const nativeEnvCount = configurable?.nativeAuth?.env?.length ?? 0;
    if (nativeEnvCount > 0 || configurable?.nativeAuth?.oauth === true) return false;
    return true;
}

/**
 * Check whether the provider currently has a usable credential (used by the
 * ACP auth gate). Uses `credentials.resolve` for env references, plus record /
 * header / account-grant / keyless-custom-endpoint checks.
 */
export async function isProviderCredentialPresent(
    ctx: Context,
    credentials: CredentialsLike,
    provider: string | undefined,
    onLookupError?: (error: unknown) => void,
): Promise<boolean> {
    if (provider === DEEPSEEK_ACCOUNT_PROVIDER) {
        return await hasDeepseekAccountGrant(ctx, credentials);
    }

    const { profile, configurable } = resolveProviderProfile(ctx, provider);
    const names = resolveProviderCredentialEnvNames(ctx, provider);
    for (const name of names) {
        if (!isValidCredentialRefName(name)) continue;
        try {
            if ((await credentials.resolve(credentialRef(name))) !== undefined) return true;
        } catch (error: unknown) {
            onLookupError?.(error);
        }
    }

    // When `apiKeyEnv` is explicitly configured on the profile, llm-pi-ai /
    // llm-deepseek strictly requires that reference and throws MISSING_CREDENTIAL
    // if absent. Do not mask a missing explicit apiKeyEnv with unrelated auth.
    if (profile?.apiKeyEnv !== undefined) return false;

    if ((await readPiAiCredentialRecord(credentials, provider)) !== undefined) return true;
    if (hasExplicitAuthHeader(profile?.headers)) return true;
    if (isKeylessCustomEndpoint(profile, configurable)) return true;

    return false;
}

/**
 * Inspect how a provider is authenticated (for `/status` and `_auth/status_update`)
 * without returning secret values.
 */
export async function inspectProviderCredential(
    ctx: Context,
    credentials: CredentialsLike,
    provider: string | undefined,
    onLookupError?: (error: unknown) => void,
): Promise<ProviderCredentialInfo> {
    if (provider === DEEPSEEK_ACCOUNT_PROVIDER) {
        if (await hasDeepseekAccountGrant(ctx, credentials)) {
            return {
                configured: true,
                kind: "other",
                label: "DeepSeek Account",
                source: "DeepSeek Account",
            };
        }
        return { configured: false };
    }

    const { profile, configurable } = resolveProviderProfile(ctx, provider);
    const names = resolveProviderCredentialEnvNames(ctx, provider);
    for (const name of names) {
        if (!isValidCredentialRefName(name)) continue;
        try {
            const info = await credentials.describe(credentialRef(name));
            if (info.configured) {
                return {
                    configured: true,
                    kind: info.source === "env" ? "environment" : "api_key",
                    label: name,
                    source: info.source ?? "credential store",
                    envName: name,
                };
            }
        } catch (error: unknown) {
            onLookupError?.(error);
        }
    }

    if (profile?.apiKeyEnv !== undefined) return { configured: false };

    const record = await readPiAiCredentialRecord(credentials, provider);
    if (record !== undefined) {
        return {
            configured: true,
            kind: record.kind === "api-key" ? "api_key" : "other",
            label: record.kind === "api-key" ? "Stored API key" : "OAuth login",
            source: "credential store",
        };
    }

    if (hasExplicitAuthHeader(profile?.headers)) {
        return {
            configured: true,
            kind: "gateway",
            label: "Custom header",
            source: "profile headers",
        };
    }

    if (isKeylessCustomEndpoint(profile, configurable)) {
        return {
            configured: true,
            kind: "gateway",
            label: "Custom endpoint",
            source: "profile config",
        };
    }

    return { configured: false };
}
