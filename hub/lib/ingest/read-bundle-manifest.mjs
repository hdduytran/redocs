// Find the site root inside an extracted bundle and read its redocs-bundle.json. Bundles made by
// `redocs pack` wrap everything in one `<id>-book/` folder; bare zips are accepted too. A bundle
// without a manifest (an older `pack`) gets a minimal one derived from _redocs/build.json, with
// the default visibility `org`.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  BUNDLE_MANIFEST, DEFAULT_VISIBILITY, readBuildStamp, validateBundleManifest,
} from '../../../skill/redocs/lib/collection-bundle-manifest.mjs';
import { HubHttpError } from '../http/hub-http-error.mjs';

const invalid = (message) => new HubHttpError(400, 'ERR_BUNDLE_INVALID', message);
const MILESTONE_ID = /^[a-z0-9][a-z0-9-]*$/;
const NOT_MILESTONES = new Set(['_redocs', 'assets', 'artifacts']);

/** The folder holding index.html: the extract dir itself, or its single top-level folder. */
export function locateSiteRoot(extractDir) {
  if (existsSync(path.join(extractDir, 'index.html'))) return extractDir;
  const names = readdirSync(extractDir);
  if (names.length === 1 && statSync(path.join(extractDir, names[0])).isDirectory()) {
    const inner = path.join(extractDir, names[0]);
    if (existsSync(path.join(inner, 'index.html'))) return inner;
  }
  throw invalid('Bundle has no index.html at its root or inside a single top-level folder');
}

/** Milestones of a built site: folders with an index.html; current = the one index.html redirects to. */
function deriveMilestones(siteDir) {
  const ids = readdirSync(siteDir)
    .filter((name) => !NOT_MILESTONES.has(name) && MILESTONE_ID.test(name) && existsSync(path.join(siteDir, name, 'index.html')))
    .sort();
  const redirect = /url=([a-z0-9][a-z0-9-]*)\//i.exec(readFileSync(path.join(siteDir, 'index.html'), 'utf8'))?.[1];
  const current = ids.includes(redirect) ? redirect : ids[0];
  return ids.length ? ids.map((id) => ({ id, current: id === current })) : [{ id: 'main', current: true }];
}

function parseJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw invalid(`${path.basename(file)} is not valid JSON: ${error.message}`);
  }
}

/**
 * Read (or derive) and validate the manifest of an extracted site.
 * @param {string} siteDir
 * @param {{id: string}} expected book id from the URL (used when deriving)
 * @returns {{manifest: object, derived: boolean}}
 * @throws {HubHttpError} 400 when the manifest is invalid or the site was never built
 */
export function readBundleManifest(siteDir, { id }) {
  const file = path.join(siteDir, BUNDLE_MANIFEST);
  let stamp = null;
  try {
    stamp = readBuildStamp(siteDir);
  } catch (error) {
    if (!existsSync(file)) throw invalid(`Bundle has neither ${BUNDLE_MANIFEST} nor a usable _redocs/build.json (${error.message})`);
  }
  let manifest;
  const derived = !existsSync(file);
  if (derived) {
    manifest = {
      schema: 'redocs/bundle',
      id,
      title: id,
      redocsVersion: /^\d+\.\d+\.\d+$/.test(stamp.redocsVersion || '') ? stamp.redocsVersion : '0.0.0',
      sourceHash: stamp.sourceHash,
      milestones: deriveMilestones(siteDir),
      collection: { access: { visibility: DEFAULT_VISIBILITY } },
      entities: [],
    };
  } else {
    manifest = parseJsonFile(file);
  }
  const problems = validateBundleManifest(manifest);
  if (problems.length) throw invalid(`${BUNDLE_MANIFEST} is invalid: ${problems.map((d) => `${d.pointer} ${d.message}`).join('; ')}`);
  if (stamp && stamp.sourceHash !== manifest.sourceHash) {
    throw invalid(`${BUNDLE_MANIFEST} sourceHash ${manifest.sourceHash} differs from _redocs/build.json ${stamp.sourceHash}`);
  }
  return { manifest, derived };
}
