import { loadConfig, rotateToken, tokenPath } from './config.mjs';
import { createAutopilotServer } from './server.mjs';

async function main() {
  const config = loadConfig();
  if (process.argv.includes('--rotate-token')) {
    const tokenFile = rotateToken(config.runtimeDir);
    console.log(JSON.stringify({
      ok: true,
      rotated: true,
      tokenFile,
      note: 'Token file replaced. Restart the sidecar (and update the connected extension and any local API client) to use the new key; the token value is never printed.',
    }));
    return;
  }
  const server = await createAutopilotServer({ config });
  await server.start();
  const info = {
    service: 'nex-autopilot-sidecar',
    version: config.version,
    url: server.url,
    bridgeUrl: server.bridgeUrl,
    tokenFile: tokenPath(config.runtimeDir),
    runtimeDir: config.runtimeDir,
    note: 'Localhost only. Token is read from tokenFile; never paste it into logs or chat.',
  };
  console.log(JSON.stringify(info));
  const shutdown = async () => {
    try { await server.stop(); } catch {}
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(err => {
  const message = err && err.message ? err.message : 'failed to start';
  console.error('NEX_AUTOPILOT_START_FAIL ' + JSON.stringify({ message }));
  process.exit(1);
});
