import { fixtureRunner } from './fixture.js';
import { startAgent } from './http.js';
import { listenAdmin } from './chatgpt-admin.js';

process.umask(0o077);

try {
  const mode = process.env.HOMEVIEW_AGENT_MODE ?? 'pi';
  if (mode !== 'pi' && mode !== 'fixture') throw new Error('Invalid Agent mode');
  const run = mode === 'fixture' ? fixtureRunner : await (await import('./pi.js')).piRunner(process.env);
  if (run.subscription) (await listenAdmin(run.subscription)).unref();
  await startAgent(run, mode);
} catch (error) {
  console.error('HomeView Agent startup failed:', error instanceof Error ? error.message : 'Unknown error');
  process.exitCode = 1;
}
