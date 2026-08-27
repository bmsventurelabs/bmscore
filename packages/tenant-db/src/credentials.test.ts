/**
 * The `local://` secret scheme is the one development shortcut chosen by data — a
 * tenant registry row — rather than by the process's own environment. Every other
 * shortcut (the JWT shim, the dev profile client, the local email provider) refuses to
 * construct outside `BMSCORE_RUNTIME_MODE=local`; these tests hold this one to the same
 * standard, because a registry row carrying a literal password is also invariant 8
 * ("tenant database passwords are never in DynamoDB") being broken silently.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SecretsManagerCredentialsProvider } from './credentials.js';

const LOCAL_REF = 'local://bmscore_app:s3cr3t';
const AWS_ENV = { BMSCORE_RUNTIME_MODE: 'aws' } as NodeJS.ProcessEnv;
const LOCAL_ENV = { BMSCORE_RUNTIME_MODE: 'local' } as NodeJS.ProcessEnv;

/** Stands in for Secrets Manager, and records whether it was reached at all. */
function fakeClient(secretString?: string) {
  const send = vi.fn(async () => ({ SecretString: secretString }));
  return { send } as unknown as SecretsManagerClient & { send: typeof send };
}

describe('SecretsManagerCredentialsProvider', () => {
  it('refuses a local:// reference outside local mode', async () => {
    const client = fakeClient();
    const provider = new SecretsManagerCredentialsProvider({ client, env: AWS_ENV });

    await expect(provider.get(LOCAL_REF)).rejects.toThrow(/outside local mode/);
    // The refusal has to happen before anything else: a fallback to Secrets Manager
    // would just fail later with a confusing "secret not found".
    expect(client.send).not.toHaveBeenCalled();
  });

  it('refuses a local:// reference when no runtime mode is configured', async () => {
    // The default is `aws`, so a container that boots with nothing set fails closed.
    const client = fakeClient();
    const provider = new SecretsManagerCredentialsProvider({ client, env: {} });

    await expect(provider.get(LOCAL_REF)).rejects.toThrow(/outside local mode/);
  });

  it('never repeats the reference, which contains the password, in the error', async () => {
    const provider = new SecretsManagerCredentialsProvider({ client: fakeClient(), env: AWS_ENV });

    const error = await provider.get(LOCAL_REF).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).not.toContain('s3cr3t');
    expect(error?.message).not.toContain(LOCAL_REF);
  });

  it('does not cache a refusal as a usable credential', async () => {
    const provider = new SecretsManagerCredentialsProvider({ client: fakeClient(), env: AWS_ENV });

    await expect(provider.get(LOCAL_REF)).rejects.toThrow();
    await expect(provider.get(LOCAL_REF)).rejects.toThrow();
  });

  it('honours a local:// reference in local mode', async () => {
    const client = fakeClient();
    const provider = new SecretsManagerCredentialsProvider({ client, env: LOCAL_ENV });

    await expect(provider.get(LOCAL_REF)).resolves.toEqual({
      username: 'bmscore_app',
      password: 's3cr3t',
    });
    expect(client.send).not.toHaveBeenCalled();
  });

  it('still reads a real secret reference outside local mode', async () => {
    const client = fakeClient(JSON.stringify({ username: 'app', password: 'pw', port: '5432' }));
    const provider = new SecretsManagerCredentialsProvider({ client, env: AWS_ENV });

    await expect(provider.get('arn:aws:secretsmanager:af-south-1:1:secret:tnt-a')).resolves.toEqual(
      { username: 'app', password: 'pw', port: 5432 },
    );
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it('caches a fetched secret rather than calling Secrets Manager per statement', async () => {
    const client = fakeClient(JSON.stringify({ username: 'app', password: 'pw' }));
    const provider = new SecretsManagerCredentialsProvider({ client, env: AWS_ENV });

    await provider.get('arn:secret');
    await provider.get('arn:secret');
    expect(client.send).toHaveBeenCalledTimes(1);

    provider.invalidate('arn:secret');
    await provider.get('arn:secret');
    expect(client.send).toHaveBeenCalledTimes(2);
  });
});
