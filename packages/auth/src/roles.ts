/**
 * Role helpers, re-exported.
 *
 * They moved to `@bmscore/control-plane`, beside the `Role` type they rank, so that
 * packages needing only the comparison do not have to depend on this one and pull a JWT
 * verifier in with it. Re-exported here because every existing caller imports them from
 * `@bmscore/auth`, and because a role check and a token check are usually reached in the
 * same breath.
 */
export { assertRole, canAdministerOrganisation, hasAtLeastRole } from '@bmscore/control-plane';
