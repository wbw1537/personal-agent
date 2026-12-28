// Fixed SSH helper target inside the relay container. Stdin carries one action.
import { relayRequest } from './browser.js';
import { computerCommand } from './computer-use.js';

async function main() {
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    body += chunk;
    if (body.length > 16_384) return 2;
  }
  const action = computerCommand.safeParse(JSON.parse(body));
  if (!action.success) return 2;
  const { status, data } = await relayRequest('/run/browser/console.sock', '/computer-use', action.data);
  if (status === 423) return 76;
  if (status === 409 || status === 429) return 75;
  if (status === 412 || status === 400) return 2;
  if (status !== 200) return 1;
  console.log(JSON.stringify(data));
  return 0;
}

main().then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
