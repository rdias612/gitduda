import { createRequire } from 'node:module';
import { runBridge } from './bridge.mjs';
import { resolveConfig } from './config.mjs';
import { runDoctor } from './doctor.mjs';

const { version } = createRequire(import.meta.url)('../package.json');

export async function runCli(args) {
  if (args.length) {
    switch (args.join(' ')) {
      case '--check':
        console.log(`@gitduda/mcp-server ${version} | ${process.platform} | Node ${process.version}`);
        return 0;
      case '--doctor':
        return runDoctor();
      case '-v': case '--version': console.log(version); return 0;
      case '-h': case '--help': console.log('Usage: mcp-server [--check | --doctor | --version | --help]'); return 0;
      default: console.error('Unknown option. See --help.'); return 2;
    }
  }
  let config;
  try { config = await resolveConfig(); }
  catch (error) { console.error(error.message); return 2; }
  try {
    await runBridge({ input: process.stdin, output: process.stdout, ...config });
    return 0;
  } catch { console.error('Gitduda MCP bridge stopped.'); return 1; }
}
