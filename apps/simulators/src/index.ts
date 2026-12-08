// @zuz/simulators entry point (T-0009): `node --experimental-strip-types apps/simulators/src/index.ts`
// (or `pnpm --filter @zuz/simulators start`). Refuses to boot outside local/preview/test.
import { loadConfig, defineConfig } from '@zuz/domain';
import { z } from 'zod';
import { SimulatorHost } from './host.ts';
import { createServer } from './server.ts';
import { pathToFileURL } from 'node:url';

export { SimulatorHost, SIM_PROVIDER, FX_SECOND_PROVIDERS } from './host.ts';
export type { Simulators, Hook, Fixture, FxSecondProvider } from './host.ts';
export { createServer, handle } from './server.ts';
export { DemoAssistant, DEMO_ASSISTANT_CLIENT_ID, DEMO_ASSISTANT_HOST, DEMO_ASSISTANT_SCOPE } from './assistant.ts';

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const config = loadConfig(defineConfig({ SIMULATOR_PORT: z.coerce.number().int().min(1).max(65535) }), process.env);
  if (!['development', 'test', 'preview'].includes(config.APP_ENV)) {
    throw new Error(`Simulators do not run in ${config.APP_ENV} (constitution art. 6)`);
  }
  const host = new SimulatorHost();
  createServer(host).listen(config.SIMULATOR_PORT, () => console.log(`simulators: control panel on http://localhost:${config.SIMULATOR_PORT}/`));
}
