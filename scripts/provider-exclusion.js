// provider-exclusion.js — which producers' records recall leaves out.
//
// A setting, off by default: CARTOGRAPHER_EXCLUDE_PROVIDERS (comma list, e.g.
// "hermes"), else `recall.exclude_providers` in the user config. The variable
// wins when set, so CARTOGRAPHER_EXCLUDE_PROVIDERS= turns a configured
// exclusion off for one call.
//
// A record is excluded when its `provider` names an excluded producer, or when
// it has no provider and its event_id carries the producer's prefix
// (`hermes-…`, `turn-hermes-…`). On 2026-12-09 every Hermes record in the five
// logs and every Hermes point in Qdrant carried `provider`; the prefix covers
// writers that omit it.
//
// Exclusion is applied where the time window is, before any ladder truncates:
// the keyword pool in hybridSearch and pass 2 of bm25-search.awk. The semantic
// legs ask Qdrant for twice the depth and drop excluded points themselves: a
// must_not clause changed which other points Qdrant returned. IDF is unchanged,
// so a kept record scores what it scored before. Keep the two engines in sync.

import fs from 'node:fs';
import { turboConfigPath } from './turbo-common.js';

const NAME = /^[a-z][a-z0-9_]*$/;

export function parseExcludedProviders(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return new Set(list.map((name) => String(name).trim().toLowerCase()).filter((name) => NAME.test(name)));
}

function configured(env) {
  try {
    const config = JSON.parse(fs.readFileSync(turboConfigPath(env), 'utf8'));
    return config?.recall?.exclude_providers ?? [];
  } catch {
    return [];
  }
}

export function excludedProvidersFromEnv(env = process.env) {
  if (env.CARTOGRAPHER_EXCLUDE_PROVIDERS !== undefined) {
    return parseExcludedProviders(env.CARTOGRAPHER_EXCLUDE_PROVIDERS);
  }
  return parseExcludedProviders(configured(env));
}

export function isExcludedProvider(event, excluded) {
  if (!excluded || excluded.size === 0 || !event) return false;
  const provider = typeof event.provider === 'string' ? event.provider.trim().toLowerCase() : '';
  if (provider) return excluded.has(provider);
  const id = typeof event.event_id === 'string' ? event.event_id : '';
  for (const name of excluded) {
    if (id.startsWith(`${name}-`) || id.startsWith(`turn-${name}-`)) return true;
  }
  return false;
}
