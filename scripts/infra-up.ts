/**
 * Brings the whole platform up in AWS.
 *
 * Pair to `infra:down`. Because the dev stage is deployed with DESTROY removal
 * policies, a down/up cycle starts from an empty control plane: organisations and
 * tenants from the previous cycle are gone by design. That is the trade for being
 * able to stop paying for the stack whenever development pauses.
 */
import { spawnSync } from 'node:child_process';

const stage = process.env.BMSCORE_STAGE ?? 'dev';
const region = process.env.AWS_REGION ?? 'af-south-1';

function run(command: string, args: string[]): void {
  console.log(`\n$ ${command} ${args.join(' ')}\n`);
  const result = spawnSync(command, args, { stdio: 'inherit', cwd: 'infra/cdk', shell: false });
  if (result.status !== 0) {
    console.error(`\nCommand failed with exit code ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

console.log(`Deploying bmscore stage="${stage}" to ${region}.`);
run('pnpm', [
  'exec',
  'cdk',
  'deploy',
  '--all',
  '--require-approval',
  'never',
  '-c',
  `stage=${stage}`,
]);
console.log('\nPlatform is up. The CloudFront URL is in the shared-compute stack outputs above.');
