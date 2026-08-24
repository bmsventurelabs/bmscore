/**
 * Probes which catalogue models this AWS account can actually invoke.
 *
 * There is no discovery API that answers this. `list-foundation-models` reports what
 * exists in the region and happily returns models the account cannot use — Bedrock
 * gates them per account in two further ways, neither of which is queryable:
 *
 *   - an entitlement  ("… is not available for this account")
 *   - for Anthropic models, a one-time use-case details form
 *
 * So this asks each one the cheapest possible question and reports what comes back.
 * plan.md §24 line 1025 requires validating a model before adding it to the allowlist;
 * this is that check, made repeatable.
 *
 *   pnpm bedrock:check
 */
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { MODEL_CATALOGUE, type ModelDescriptor } from '@bmscore/agents';
import { optionalEnv } from '@bmscore/shared';

type Verdict = 'available' | 'not-entitled' | 'needs-use-case-form' | 'denied' | 'error';

const LABEL: Record<Verdict, string> = {
  available: '✅ available',
  'not-entitled': '⛔ not enabled for this account',
  'needs-use-case-form': '📝 needs the Anthropic use case form',
  denied: '🔒 IAM denied',
  error: '❓ error',
};

async function probe(
  client: BedrockRuntimeClient,
  model: ModelDescriptor,
): Promise<{ verdict: Verdict; detail?: string }> {
  try {
    await client.send(
      new ConverseCommand({
        modelId: model.profileId,
        // One token of output is enough to prove the whole path works, and costs
        // essentially nothing across the catalogue.
        messages: [{ role: 'user', content: [{ text: 'Say OK' }] }],
        inferenceConfig: { maxTokens: 1 },
      }),
    );
    return { verdict: 'available' };
  } catch (error) {
    if (!(error instanceof Error)) return { verdict: 'error', detail: String(error) };
    const message = error.message;

    if (/not available for this account/i.test(message)) return { verdict: 'not-entitled' };
    if (/use case details/i.test(message)) return { verdict: 'needs-use-case-form' };
    if (error.name === 'AccessDeniedException') return { verdict: 'denied', detail: message };
    return { verdict: 'error', detail: `${error.name}: ${message}` };
  }
}

async function main(): Promise<void> {
  const region = optionalEnv('BEDROCK_REGION', optionalEnv('AWS_REGION', 'af-south-1'));
  const client = new BedrockRuntimeClient({ region });

  console.log(`\nProbing ${String(MODEL_CATALOGUE.length)} catalogue models in ${region}…\n`);

  const usable: string[] = [];

  for (const model of MODEL_CATALOGUE) {
    const { verdict, detail } = await probe(client, model);
    if (verdict === 'available') usable.push(model.key);

    console.log(`  ${LABEL[verdict].padEnd(38)} ${model.key}`);
    if (detail && verdict !== 'available') console.log(`      ${detail.slice(0, 140)}`);
  }

  console.log('');

  if (usable.length === 0) {
    console.log('No models are usable. Check Bedrock → Model access, and that the');
    console.log('bedrock:InvokeModel grant is in place (see infra/iam/README.md).\n');
    process.exitCode = 1;
    return;
  }

  console.log('Set this so the model picker only offers what this account can run:\n');
  console.log(`  BEDROCK_ALLOWED_MODELS=${usable.join(',')}\n`);

  if (usable.length < MODEL_CATALOGUE.length) {
    console.log('The rest are gated in the AWS console, not by this application.\n');
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
