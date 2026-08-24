/**
 * @bmscore/templates — starter templates (plan.md §39-§42).
 *
 * Three editable templates — Maintenance, Construction, Dispatch — installed into an
 * already-provisioned tenant on demand, through the platform's own public services.
 * Nothing here is privileged: a tenant could build the same thing by hand in the UI,
 * and can edit or delete every part of it afterwards.
 */
export * from './definitions/index.js';
export * from './template-installer.js';
