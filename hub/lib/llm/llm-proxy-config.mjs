// hub.yaml `llm`: the organization's shared model for Ask AI. Validated here (the config schema
// accepts any object) and normalized; the proxy is off when the block is absent or the key's
// environment variable is empty.
//
//   llm:
//     provider: anthropic | openai-compatible     # Azure OpenAI goes through openai-compatible
//     endpoint: https://api.anthropic.com/v1      # base URL; /messages, /chat/completions, /models are appended
//     apiKeyEnv: REDOCS_HUB_LLM_KEY               # env var with the key (default)
//     apiKeyHeader: authorization | x-api-key | api-key   # default: x-api-key (anthropic), authorization (others)
//     models: [claude-sonnet-4-5]                 # allowlist; the first is the default unless defaultModel
//     defaultModel: claude-sonnet-4-5
//     quota: { tokensPerUserPerDay: 200000 }
//     anonymous: { enabled: false, tokensPerIpPerDay: 20000 }

import Ajv2020 from 'ajv/dist/2020.js';
import { HubConfigError } from '../config/load-hub-config.mjs';

export const DEFAULT_LLM_KEY_ENV = 'REDOCS_HUB_LLM_KEY';
export const DEFAULT_TOKENS_PER_USER_PER_DAY = 200000;
export const DEFAULT_TOKENS_PER_IP_PER_DAY = 20000;

const MODEL = { type: 'string', minLength: 1, maxLength: 200 };
const schema = {
  type: 'object',
  required: ['provider', 'endpoint', 'models'],
  additionalProperties: false,
  properties: {
    provider: { enum: ['anthropic', 'openai-compatible'] },
    endpoint: { type: 'string', pattern: '^https?://' },
    apiKeyEnv: { type: 'string', pattern: '^[A-Z_][A-Z0-9_]*$' },
    apiKeyHeader: { enum: ['authorization', 'x-api-key', 'api-key'] },
    models: { type: 'array', minItems: 1, items: MODEL, uniqueItems: true },
    defaultModel: MODEL,
    quota: { type: 'object', additionalProperties: false, properties: { tokensPerUserPerDay: { type: 'integer', minimum: 1 } } },
    anonymous: {
      type: 'object',
      additionalProperties: false,
      properties: { enabled: { type: 'boolean' }, tokensPerIpPerDay: { type: 'integer', minimum: 1 } },
    },
  },
};
const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

/** Base URL without a trailing slash or a pasted operation path. */
function baseUrl(endpoint) {
  return endpoint.replace(/\/+$/, '').replace(/\/(messages|chat\/completions|models)$/, '');
}

/**
 * Normalize `config.llm`.
 * @param {object|null} raw hub.yaml llm block
 * @param {NodeJS.ProcessEnv} env
 * @returns {{config: LlmConfig|null, warning: string|null}} config null = proxy off
 * @throws {HubConfigError} when the block is malformed
 */
export function resolveLlmConfig(raw, env) {
  if (!raw) return { config: null, warning: null };
  if (!validate(raw)) {
    throw new HubConfigError(`hub.yaml llm is invalid: ${validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`);
  }
  const defaultModel = raw.defaultModel || raw.models[0];
  if (!raw.models.includes(defaultModel)) throw new HubConfigError('hub.yaml llm.defaultModel must be one of llm.models');
  const apiKeyEnv = raw.apiKeyEnv || DEFAULT_LLM_KEY_ENV;
  if (!env[apiKeyEnv]) return { config: null, warning: `llm is configured but ${apiKeyEnv} is empty: Ask AI falls back to the reader's own key` };
  return {
    warning: null,
    config: {
      provider: raw.provider,
      endpoint: baseUrl(raw.endpoint),
      apiKeyEnv,
      apiKeyHeader: raw.apiKeyHeader || (raw.provider === 'anthropic' ? 'x-api-key' : 'authorization'),
      models: raw.models,
      defaultModel,
      tokensPerUserPerDay: raw.quota?.tokensPerUserPerDay ?? DEFAULT_TOKENS_PER_USER_PER_DAY,
      anonymous: { enabled: raw.anonymous?.enabled === true, tokensPerIpPerDay: raw.anonymous?.tokensPerIpPerDay ?? DEFAULT_TOKENS_PER_IP_PER_DAY },
    },
  };
}

/**
 * @typedef {object} LlmConfig
 * @property {'anthropic'|'openai-compatible'} provider
 * @property {string} endpoint base URL (no trailing slash)
 * @property {string} apiKeyEnv
 * @property {'authorization'|'x-api-key'|'api-key'} apiKeyHeader
 * @property {string[]} models allowlist
 * @property {string} defaultModel
 * @property {number} tokensPerUserPerDay
 * @property {{enabled: boolean, tokensPerIpPerDay: number}} anonymous
 */
