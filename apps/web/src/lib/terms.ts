/**
 * The terms version currently in force.
 *
 * In its own module, not in `compliance-actions.ts`, for a reason the type checker
 * cannot see: **a `'use server'` file may only export async functions.** Exporting a
 * const from one is a build error that `tsc -b` passes and `next build` rejects — the
 * same constraint that pushed `safeNext` out of `login/actions.ts`, hit again.
 *
 * A date rather than a number, so "which terms did they accept?" is answerable without a
 * lookup table. Changing this re-prompts everybody by comparing two strings — no
 * migration, no flag to reset, and no way to forget to reset one.
 */
export const CURRENT_TERMS_VERSION = '2026-08-01';
