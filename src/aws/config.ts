// The Worker's `env`, assembled on AWS: the same non-secret settings as wrangler.jsonc `vars` (the
// build copies them, so there is one place to change a setting), Lambda environment overrides, and
// secrets from SSM Parameter Store (SecureString under SSM_PREFIX). The decrypted values are kept
// in the container and re-read only when a parameter's version changes (infra#49: every decrypted
// read is one KMS Decrypt call per parameter, and the 2-minute cron made this the account's largest
// KMS caller). Checking versions reads the parameters without decryption, which calls no KMS.
import { GetParametersByPathCommand, SSMClient } from "@aws-sdk/client-ssm";
import { dashboardAuthMode } from "../auth";
import type { Secrets } from "../types";

/** Secrets the app reads, and the only parameter names under SSM_PREFIX that are loaded. */
export const SECRET_KEYS = [
  "GH_APP_PRIVATE_KEY",
  "GH_PAT",
  "DASHBOARD_ADMIN_USER",
  "DASHBOARD_ADMIN_PASSWORD_HASH",
  "SESSION_SIGNING_KEY",
  "ORIGIN_SECRET",
  "DASHBOARD_USER",
  "DASHBOARD_PASSWORD",
  "TELEMETRY_TOKEN",
  "ALERT_WEBHOOK_URL",
] as const;

/** Non-secret settings the Lambda environment may set on top of wrangler.jsonc's vars. */
export const SETTING_KEYS = ["GH_APP_ID", "GH_APP_INSTALLATION_ID", "TELEMETRY_MIN_WRITE_SECONDS"] as const;

/**
 * Without these the app's auth checks would compare against empty strings: refuse instead. The
 * dashboard login is checked separately (auth.ts dashboardAuthMode): the login page's three
 * values, or, until they exist, the legacy DASHBOARD_USER/DASHBOARD_PASSWORD.
 */
export const REQUIRED_SECRETS = ["TELEMETRY_TOKEN"] as const;

/** How often a warm container checks whether a secret changed (the check itself decrypts nothing). */
const SECRETS_CHECK_MS = 10 * 60_000;

export type Settings = Record<string, string>;

export function settingsFrom(vars: Settings, processEnv: Record<string, string | undefined>): Settings {
  const out: Settings = { ...vars };
  for (const k of [...Object.keys(vars), ...SETTING_KEYS]) {
    const v = processEnv[k];
    if (v !== undefined && v !== "") out[k] = v;
  }
  return out;
}

export type SecretLoader = () => Promise<Partial<Secrets>>;

/** The SSM calls the loader makes: `ssm.send` with GetParametersByPath, nothing else. */
export interface SsmLike {
  send(command: GetParametersByPathCommand): Promise<{ Parameters?: { Name?: string; Value?: string; Version?: number }[]; NextToken?: string }>;
}

async function readByPath(ssm: SsmLike, path: string, decrypt: boolean): Promise<{ values: Record<string, string>; versions: string }> {
  const values: Record<string, string> = {};
  const versions: string[] = [];
  let next: string | undefined;
  do {
    const res = await ssm.send(new GetParametersByPathCommand({ Path: path, WithDecryption: decrypt, Recursive: false, NextToken: next }));
    for (const p of res.Parameters ?? []) {
      const name = p.Name?.slice(path.length) ?? "";
      if (!(SECRET_KEYS as readonly string[]).includes(name)) continue;
      versions.push(`${name}@${p.Version ?? "?"}`);
      if (p.Value) values[name] = p.Value;
    }
    next = res.NextToken;
  } while (next);
  return { values, versions: versions.sort().join(",") };
}

/**
 * Loads the secrets under `prefix`, decrypted, and keeps them. At most every `checkMs` it lists the
 * parameters WITHOUT decryption (no KMS call) and decrypts again only when one was added, removed
 * or given a new version, so a rotation still reaches a warm container within `checkMs`.
 */
export function ssmSecretLoader(prefix: string, ssm: SsmLike = new SSMClient({}), checkMs = SECRETS_CHECK_MS, now = () => Date.now()): SecretLoader {
  const path = prefix.endsWith("/") ? prefix : `${prefix}/`;
  let cache: { checkedAt: number; versions: string; value: Partial<Secrets> } | null = null;
  return async () => {
    if (cache && now() - cache.checkedAt < checkMs) return cache.value;
    if (cache) {
      const { versions } = await readByPath(ssm, path, false);
      if (versions === cache.versions) {
        cache.checkedAt = now();
        return cache.value;
      }
    }
    const { values, versions } = await readByPath(ssm, path, true);
    cache = { checkedAt: now(), versions, value: values as Partial<Secrets> };
    return cache.value;
  };
}

/** Settings a deployment must supply (its fleet config or the Lambda environment): no org defaults. */
export const REQUIRED_SETTINGS = ["POLL_SCOPES"] as const;

export function missingSettings(settings: Settings): string[] {
  return REQUIRED_SETTINGS.filter((k) => !settings[k]?.trim());
}

export function missingRequired(secrets: Partial<Secrets>): string[] {
  const missing: string[] = REQUIRED_SECRETS.filter((k) => !secrets[k]);
  if (dashboardAuthMode(secrets) === "unconfigured") {
    missing.push("DASHBOARD_ADMIN_USER + DASHBOARD_ADMIN_PASSWORD_HASH + SESSION_SIGNING_KEY (or the legacy DASHBOARD_USER + DASHBOARD_PASSWORD)");
  }
  return missing;
}
