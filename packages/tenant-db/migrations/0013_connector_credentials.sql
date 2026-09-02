-- Move connector credentials into the tenant's own database, encrypted (§2.28).
--
-- They lived in Secrets Manager at `bmscore/<stage>/connector/<organisationId>/<provider>`,
-- one secret per tenant per provider. Two problems, one of them structural.
--
-- ## The cost, which is what prompted the change
--
-- Secrets Manager bills per *secret per month*, not per byte or per call. A thousand
-- tenants with ten connections each is ten thousand secrets — roughly $4,000 a month to
-- store tokens, growing linearly and forever. A KMS key is about a dollar a month and
-- charges per request in units of ten thousand.
--
-- ## The security posture, which improved rather than being traded away
--
-- The obvious worry is that `apps/egress` now holds `kms:Decrypt`. It is the better
-- position, and the reason is the difference between a **store** and a **function**:
--
--   - Secrets Manager *holds* credentials. `secretsmanager:GetSecretValue` on a prefix
--     lets a compromised egress enumerate and read every tenant's tokens in a loop,
--     needing nothing from anybody.
--   - KMS holds nothing. A compromised egress can only decrypt a blob it is *handed*, and
--     the only thing that can hand it one is the agent tier, reachable only from inside
--     the VPC on `appSecurityGroup`.
--
-- So the blast radius shrinks from "every credential on the platform" to "whatever passed
-- through during the compromise".
--
-- ## The two halves that must both hold
--
--   - `apps/egress` has the KMS grant and **no database**. It can decrypt, and it cannot
--     find anything to decrypt.
--   - `apps/api` and `apps/worker` have the database and **no KMS grant**. They hold
--     ciphertext they cannot read, and pass it through.
--
-- Neither tier alone can produce a usable credential. `infra/cdk/test/egress.test.ts`
-- asserts the second half, because it is the one a single IAM line could undo.
--
-- ## Encryption context is load-bearing, not decoration
--
-- Every ciphertext is bound to `{organisationId, provider}` as KMS encryption context —
-- authenticated data the decrypt must match. Without it, an agent tier that was confused
-- or compromised could hand egress organisation A's blob while claiming to be B, and get
-- A's token back in the response. With it, that decrypt fails.

-- Up Migration

ALTER TABLE core.connector_connections
  -- KMS ciphertext. `BYTEA` rather than `TEXT`: it is bytes, and base64 in the database
  -- would be a second encoding to get wrong on the way back out.
  ADD COLUMN credential_ciphertext BYTEA,
  -- Which key encrypted it, so a key rotation can be carried out by re-encrypting rather
  -- than by reconnecting every tenant. Null until a credential is stored.
  ADD COLUMN credential_key_id TEXT,
  ADD COLUMN credential_updated_at TIMESTAMPTZ;

-- Outbound channel credentials — a WhatsApp Business access token, pasted rather than
-- exchanged. Same storage and the same reasoning; a separate table because a channel
-- credential belongs to a provider account rather than to a connector connection, and
-- forcing them into one row would make `connector_key` mean two different things.
CREATE TABLE core.channel_credentials (
  id                BIGSERIAL PRIMARY KEY,
  provider          TEXT NOT NULL UNIQUE,
  credential_ciphertext BYTEA NOT NULL,
  credential_key_id TEXT NOT NULL,
  updated_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Down Migration

DROP TABLE IF EXISTS core.channel_credentials;

ALTER TABLE core.connector_connections
  DROP COLUMN IF EXISTS credential_updated_at,
  DROP COLUMN IF EXISTS credential_key_id,
  DROP COLUMN IF EXISTS credential_ciphertext;
