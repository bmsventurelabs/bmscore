/**
 * TLS trust for Aurora connections.
 *
 * Aurora presents a certificate signed by an Amazon RDS regional root CA, which is
 * not in Node's default trust store. Without it, `rejectUnauthorized: true` fails with
 * UNABLE_TO_GET_ISSUER_CERT_LOCALLY the moment a container tries to reach a tenant
 * database.
 *
 * The bundle is committed to the repository rather than downloaded during the image
 * build, for two reasons: the build stays hermetic, and the tasks run in isolated
 * subnets with no route to the internet, so anything not baked into the image is
 * unreachable at runtime anyway.
 *
 * Refresh with:
 *   curl -o packages/tenant-db/certs/rds-global-bundle.pem \
 *     https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { ConnectionOptions } from 'node:tls';

let cached: string | undefined;

/** The Amazon RDS global CA bundle, read once per process. */
export function rdsCaBundle(): string {
  if (cached) return cached;

  const override = process.env.TENANT_DB_CA_BUNDLE_PATH;
  const bundlePath =
    override ??
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'certs',
      'rds-global-bundle.pem',
    );

  cached = readFileSync(bundlePath, 'utf8');
  return cached;
}

/**
 * TLS options for a tenant Aurora connection. Verification stays on — the CA bundle
 * is what makes that possible, rather than disabling it.
 */
export function auroraTlsOptions(): ConnectionOptions {
  return { ca: rdsCaBundle(), rejectUnauthorized: true };
}
