// Start a hub on a temp data dir with a real hub.yaml file (so hot reload is testable) and drive
// it with fastify.inject. Restartable on the same data dir to check persistence.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { tempDir } from '../../../skill/redocs/test/helpers/make-temp-book.mjs';
import { createHubServer } from '../../lib/http/create-hub-server.mjs';

export const PUBLIC_URL = 'https://hub.test';

/**
 * @param {{config?: object, env?: object, watchConfig?: boolean}} [options]
 *   config is merged over { publicUrl, dataDir }; write the raw hub.yaml shape.
 */
export async function startTestHub({ config = {}, env = {}, watchConfig = false } = {}) {
  const dir = tempDir('redocs-hub-');
  const configFile = path.join(dir, 'hub.yaml');
  let raw = { publicUrl: PUBLIC_URL, dataDir: path.join(dir, 'data'), ...config };
  const writeConfig = (next) => {
    raw = next;
    writeFileSync(configFile, stringify(raw));
  };
  writeConfig(raw);

  const handle = { dir, configFile, env, app: null, hub: null };
  handle.start = async () => {
    ({ app: handle.app, hub: handle.hub } = await createHubServer({ configFile, logger: false, env, watchConfig }));
    await handle.app.ready();
    return handle;
  };
  handle.close = () => handle.app?.close();
  handle.restart = async () => {
    await handle.close();
    return handle.start();
  };
  handle.raw = () => structuredClone(raw);
  handle.writeConfig = writeConfig;
  /** fastify.inject shortcut */
  handle.inject = (options) => handle.app.inject(options);
  return handle.start();
}

/** Cookie header value from a Set-Cookie list, e.g. for the session. */
export function cookieFrom(response, name) {
  const header = [].concat(response.headers['set-cookie'] || []).find((c) => c.startsWith(`${name}=`));
  return header ? header.split(';')[0] : null;
}
