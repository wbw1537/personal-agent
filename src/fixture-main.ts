import { fixtureRunner } from './fixture.js';
import { startAgent } from './http.js';

await startAgent(fixtureRunner, 'fixture').catch(() => {
  console.error('HomeView fixture Agent startup failed. Check the local port and service credential.');
  process.exitCode = 1;
});
