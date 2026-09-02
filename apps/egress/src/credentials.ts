/**
 * Connector credential encryption — a function, never a store (§2.28).
 *
 * ## What changed and why it is safer
 *
 * Credentials used to live in Secrets Manager under
 * `bmscore/<stage>/connector/<organisationId>/<provider>`, and this file read and wrote
 * them. That gave `apps/egress` `secretsmanager:GetSecretValue` on a prefix — which means
 * a compromised egress could enumerate and read **every tenant's** tokens in a loop,
 * needing nothing from anybody.
 *
 * Now the ciphertext lives in the tenant's own database and this file only transforms
 * blobs it is handed. KMS stores nothing, so a compromised egress can decrypt exactly what
 * somebody gives it — and the only thing that can give it anything is the agent tier,
 * reachable solely from inside the VPC. The blast radius went from "the whole platform" to
 * "whatever passed through during the compromise".
 *
 * The other half is enforced elsewhere and matters just as much: `apps/api` and
 * `apps/worker` hold the database and have **no KMS grant**, so the ciphertext they carry
 * is opaque to them. Neither tier alone can produce a usable credential.
 *
 * ## Encryption context is the tenant boundary
 *
 * Every ciphertext is bound to `{organisationId, provider}` as KMS encryption context —
 * authenticated data that the decrypt must reproduce exactly. Without it, an agent tier
 * that was confused or compromised could hand egress organisation A's blob while claiming
 * to be organisation B, and receive A's token back in the response. With it, KMS refuses.
 *
 * This is why one platform key is enough and a key per tenant would buy nothing: the
 * separation is in the context, not in the key.
 */
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import {
  BadRequestError,
  isLocalMode,
  optionalEnv,
  requireEnv,
  type Logger,
} from '@bmscore/shared';
import type { StoredCredential } from '@bmscore/connectors';

/** Ciphertext as it crosses a wire or sits in a column: base64 of the KMS blob. */
export type CredentialCiphertext = string;

export interface CredentialCipher {
  seal(
    organisationId: string,
    provider: string,
    credential: StoredCredential,
  ): Promise<{ ciphertext: CredentialCiphertext; keyId: string }>;
  open(
    organisationId: string,
    provider: string,
    ciphertext: CredentialCiphertext,
  ): Promise<StoredCredential>;
}

/**
 * The context every blob is bound to.
 *
 * Kept in one function so seal and open cannot drift — a mismatch would not fail loudly at
 * review, it would fail at run time on somebody's live connection.
 */
function encryptionContext(organisationId: string, provider: string): Record<string, string> {
  return { organisationId, provider, purpose: 'bmscore-connector-credential' };
}

export class KmsCredentialCipher implements CredentialCipher {
  constructor(
    private readonly client: KMSClient,
    private readonly keyId: string,
    private readonly logger?: Logger,
  ) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env, logger?: Logger): KmsCredentialCipher {
    return new KmsCredentialCipher(
      new KMSClient({ region: optionalEnv('AWS_REGION', 'af-south-1', env) }),
      requireEnv('CONNECTOR_CREDENTIAL_KEY_ID', env),
      logger,
    );
  }

  async seal(organisationId: string, provider: string, credential: StoredCredential) {
    const plaintext = Buffer.from(JSON.stringify(credential), 'utf8');

    // KMS `Encrypt` caps plaintext at 4096 bytes. An OAuth credential is well inside that
    // — a Xero access token is a JWT of roughly a kilobyte — but the ceiling is real and
    // the failure should name itself rather than surface as a KMS validation error.
    // Crossing it is the signal to switch to envelope encryption, not to raise a limit.
    if (plaintext.length > 4000) {
      throw new BadRequestError(
        `This ${provider} credential is ${String(plaintext.length)} bytes, which is too large ` +
          'to encrypt directly with KMS (4096-byte limit). It needs envelope encryption.',
      );
    }

    const result = await this.client.send(
      new EncryptCommand({
        KeyId: this.keyId,
        Plaintext: plaintext,
        EncryptionContext: encryptionContext(organisationId, provider),
      }),
    );

    if (!result.CiphertextBlob || !result.KeyId) {
      throw new Error('KMS returned no ciphertext');
    }

    return {
      ciphertext: Buffer.from(result.CiphertextBlob).toString('base64'),
      keyId: result.KeyId,
    };
  }

  async open(organisationId: string, provider: string, ciphertext: CredentialCiphertext) {
    let result;
    try {
      result = await this.client.send(
        new DecryptCommand({
          CiphertextBlob: Buffer.from(ciphertext, 'base64'),
          EncryptionContext: encryptionContext(organisationId, provider),
        }),
      );
    } catch (error) {
      // The most likely cause by far is a context mismatch — a blob belonging to another
      // organisation or another provider. That is the check working, so it is logged as a
      // refusal rather than an outage, and the caller is told nothing that would help
      // somebody probe for a blob that *would* decrypt.
      this.logger?.warn('credential decrypt refused', {
        provider,
        organisationId,
        error: (error as Error).name,
      });
      throw new BadRequestError('That credential could not be decrypted for this organisation.');
    }

    if (!result.Plaintext) throw new Error('KMS returned no plaintext');
    return JSON.parse(Buffer.from(result.Plaintext).toString('utf8')) as StoredCredential;
  }
}

/**
 * Local development: no KMS, and no pretence of encryption.
 *
 * Base64 with a marker prefix, so what is stored is obviously not protected — a developer
 * reading the column should be able to see at a glance that this is not the production
 * path. The encryption context is still checked, because that is the part with a real
 * failure mode worth exercising locally.
 *
 * Guarded exactly the way `localEmailProvider` and `InMemoryCredentialStore` were: it
 * refuses to construct outside `BMSCORE_RUNTIME_MODE=local`. §1.8's reasoning applies —
 * a development shortcut that trusted its caller is how one reaches production.
 */
export class LocalCredentialCipher implements CredentialCipher {
  private static readonly MARKER = 'LOCAL-NOT-ENCRYPTED:';

  constructor(env: NodeJS.ProcessEnv = process.env) {
    if (!isLocalMode(env)) {
      throw new Error(
        'LocalCredentialCipher is for local development only and requires ' +
          'BMSCORE_RUNTIME_MODE=local. Deployed egress tasks encrypt with KMS.',
      );
    }
  }

  seal(organisationId: string, provider: string, credential: StoredCredential) {
    const payload = JSON.stringify({
      context: encryptionContext(organisationId, provider),
      credential,
    });
    return Promise.resolve({
      ciphertext: LocalCredentialCipher.MARKER + Buffer.from(payload, 'utf8').toString('base64'),
      keyId: 'local',
    });
  }

  open(organisationId: string, provider: string, ciphertext: CredentialCiphertext) {
    if (!ciphertext.startsWith(LocalCredentialCipher.MARKER)) {
      return Promise.reject(new BadRequestError('That credential was not sealed locally.'));
    }
    const payload = JSON.parse(
      Buffer.from(ciphertext.slice(LocalCredentialCipher.MARKER.length), 'base64').toString('utf8'),
    ) as { context: Record<string, string>; credential: StoredCredential };

    const expected = encryptionContext(organisationId, provider);
    for (const [key, value] of Object.entries(expected)) {
      if (payload.context[key] !== value) {
        return Promise.reject(
          new BadRequestError('That credential could not be decrypted for this organisation.'),
        );
      }
    }
    return Promise.resolve(payload.credential);
  }
}
