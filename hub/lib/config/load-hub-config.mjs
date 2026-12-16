// Read and validate hub.yaml, then fill defaults so the rest of the hub never re-derives them.
// Emails are lowercased here: identity comparison everywhere else is a plain string equality.

import Ajv2020 from 'ajv/dist/2020.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_LATEST_REFS } from '../ci-identity/latest-alias-ref-policy.mjs';

const schema = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'hub-config.schema.json'), 'utf8'));
const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

const GITHUB_CLOUD_ISSUER = 'https://token.actions.githubusercontent.com';

export const DEFAULT_LIMITS = Object.freeze({ maxUploadBytes: 200 * 1024 * 1024, maxUnpackedBytes: 1024 * 1024 * 1024, maxEntries: 20000 });
export const DEFAULT_ENTRA_SECRET_ENV = 'REDOCS_HUB_ENTRA_CLIENT_SECRET';
export const DEFAULT_RETENTION = Object.freeze({ prPreviewDays: 30, unaliasedVersionDays: 7 });
export const DEFAULT_BACKUP_KEEP = 7;

/** Thrown for a missing, unparsable or invalid hub.yaml. */
export class HubConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HubConfigError';
  }
}

const origin = (url) => new URL(url).origin;
const lower = (list) => [...new Set((list || []).map((e) => e.trim().toLowerCase()))];
const trimSlash = (url) => url.replace(/\/+$/, '');

/** Repo-key host for an issuer: github.com for GitHub cloud, else the issuer's host. */
function issuerHost(entry) {
  if (entry.host) return entry.host.toLowerCase();
  if (entry.kind === 'github' && trimSlash(entry.issuer) === GITHUB_CLOUD_ISSUER) return 'github.com';
  return new URL(entry.issuer).host.toLowerCase();
}

/**
 * Validate a parsed hub.yaml object and return the normalized config.
 * @param {unknown} raw parsed YAML
 * @param {{file?: string, dataDir?: string}} [overrides]
 * @returns {HubConfig}
 * @throws {HubConfigError}
 */
export function normalizeHubConfig(raw, overrides = {}) {
  const where = overrides.file || 'hub.yaml';
  if (!validate(raw)) {
    const problems = validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
    throw new HubConfigError(`${where} is invalid: ${problems}`);
  }
  const mode = raw.auth?.mode || 'entra';
  const entraRaw = raw.auth?.entra;
  if (mode === 'entra' && !entraRaw) throw new HubConfigError(`${where}: auth.mode is "entra" but auth.entra { tenantId, clientId } is missing`);
  const entra = mode === 'entra' ? {
    tenantId: entraRaw.tenantId,
    clientId: entraRaw.clientId,
    clientSecretEnv: entraRaw.clientSecretEnv || DEFAULT_ENTRA_SECRET_ENV,
    authority: trimSlash(entraRaw.authority || `https://login.microsoftonline.com/${encodeURIComponent(entraRaw.tenantId)}/v2.0`),
  } : null;
  const teams = {};
  for (const [name, members] of Object.entries(raw.teams || {})) teams[name] = lower(members);
  const publicUrl = origin(raw.publicUrl);
  const booksHost = raw.booksHost ? origin(raw.booksHost) : null;
  if (booksHost === publicUrl) throw new HubConfigError(`${where}: booksHost must differ from publicUrl`);
  const dataDir = path.resolve(overrides.dataDir || raw.dataDir || '/data');
  return {
    file: overrides.file || null,
    publicUrl,
    booksHost,
    title: raw.title || 'Documentation',
    dataDir,
    listen: { host: raw.listen?.host || '0.0.0.0', port: raw.listen?.port ?? 8080 },
    // Off by default: X-Forwarded-* from an untrusted client would spoof the IP the anonymous LLM
    // quota is keyed on. Fastify takes the value as is (boolean, hop count or address list).
    trustProxy: raw.trustProxy ?? false,
    auth: { mode, entra },
    admins: lower(raw.admins),
    teams,
    ci: {
      trustedIssuers: (raw.ci?.trustedIssuers || []).map((entry) => ({
        kind: entry.kind,
        issuer: trimSlash(entry.issuer),
        host: issuerHost(entry),
        jwksUri: entry.jwksUri || null,
        namespaces: (entry.namespaces || []).map((ns) => ns.toLowerCase()),
      })),
      latestRefs: raw.ci?.latestRefs ? [...raw.ci.latestRefs] : [...DEFAULT_LATEST_REFS],
    },
    autoRegister: raw.autoRegister ?? true,
    limits: { ...DEFAULT_LIMITS, ...(raw.limits || {}) },
    llm: raw.llm || null,
    retention: { ...DEFAULT_RETENTION, ...(raw.retention || {}) },
    backup: {
      dir: path.resolve(dataDir, raw.backup?.dir || 'backups'),
      intervalHours: raw.backup?.intervalHours ?? null,
      keep: raw.backup?.keep ?? DEFAULT_BACKUP_KEEP,
    },
  };
}

/**
 * Read hub.yaml from disk.
 * @param {string} file
 * @param {{dataDir?: string}} [overrides] CLI overrides that win over the file
 * @returns {HubConfig}
 */
export function loadHubConfig(file, overrides = {}) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new HubConfigError(`Cannot read ${file}: ${error.code || error.message}`);
  }
  let raw;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new HubConfigError(`${file} is not valid YAML: ${error.message}`);
  }
  return normalizeHubConfig(raw ?? {}, { ...overrides, file });
}

/**
 * @typedef {object} HubConfig
 * @property {string|null} file
 * @property {string} publicUrl origin, no trailing slash
 * @property {string|null} booksHost origin serving /b/* when set
 * @property {string} title portal title
 * @property {string} dataDir
 * @property {{host: string, port: number}} listen
 * @property {boolean|number|string[]} trustProxy Fastify trustProxy (restart to change)
 * @property {{mode: 'entra'|'none', entra: {tenantId: string, clientId: string, clientSecretEnv: string, authority: string}|null}} auth
 * @property {string[]} admins lowercased emails
 * @property {Record<string, string[]>} teams team name -> lowercased emails
 * @property {{trustedIssuers: {kind: 'github'|'gitlab', issuer: string, host: string, jwksUri: string|null, namespaces: string[]}[], latestRefs: string[]}} ci
 * @property {boolean} autoRegister
 * @property {{maxUploadBytes: number, maxUnpackedBytes: number, maxEntries: number}} limits
 * @property {object|null} llm raw block; see lib/llm/llm-proxy-config.mjs
 * @property {{prPreviewDays: number, unaliasedVersionDays: number}} retention
 * @property {{dir: string, intervalHours: number|null, keep: number}} backup
 */
