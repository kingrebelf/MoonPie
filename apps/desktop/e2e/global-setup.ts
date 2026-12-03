import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-expect-error plain .mjs helper
import { startGateway, UPSTREAM } from './lib/gateway.mjs';
// @ts-expect-error plain .mjs helper
import { e2eTmp } from './lib/launch.mjs';
// @ts-expect-error plain .mjs helper
import { startScriptedLlm } from './lib/scripted-llm.mjs';

export const TMP = e2eTmp as string;

/**
 * Starts the private gateway once for the whole run and tells the tests where it is. MOONPIE_E2E_UPSTREAM=scripted
 * puts the scripted model (lib/scripted-llm.mjs, no GPU) behind it instead of a real llama-server.
 * MOONPIE_E2E_GATEWAY_FILE names the {url, keys} file of a gateway that is already running (lib/demo-gateway.mjs).
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  if (process.env.MOONPIE_E2E_GATEWAY_FILE) {
    copyFileSync(process.env.MOONPIE_E2E_GATEWAY_FILE, resolve(TMP, 'gateway.json'));
    return async () => {};
  }
  const port = Number(process.env.MOONPIE_E2E_PORT ?? 7784);
  const scripted = UPSTREAM === 'scripted' ? await startScriptedLlm(Number(process.env.MOONPIE_E2E_SCRIPTED_PORT ?? 0)) : null;
  const gw = await startGateway(resolve(TMP, 'gateway'), port, scripted?.url ?? UPSTREAM);
  writeFileSync(resolve(TMP, 'gateway.json'), JSON.stringify({ url: gw.url, keys: gw.keys }));
  return async () => {
    gw.stop();
    await scripted?.close();
  };
}
