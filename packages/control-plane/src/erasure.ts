/**
 * Erasure — the right to be forgotten, and the one place it genuinely conflicts with
 * something else the platform must do.
 *
 * ## The conflict, stated before the code
 *
 * A person's identity appears in five places:
 *
 *   1. **Cognito** — the credential. Deleting it is unambiguous and is the caller's job,
 *      through the self-service API with their own token.
 *   2. **The `users` projection** — name, email, preferences. Also unambiguous.
 *   3. **`memberships` and `invitations`** — which organisations they belonged to.
 *   4. **Tenant data** — `created_by` / `updated_by` on every record, `user` field
 *      values, `core.workspace_members`, notifications.
 *   5. **`core.audit_events`** — who did what, and when.
 *
 * The first four can be erased. **The fifth cannot be, and must not be.** The audit trail
 * is the compliance surface: it is the record that proves what happened to *other
 * people's* data, and deleting rows from it on request would make it worthless for the
 * purpose it exists to serve — including for the next person who exercises the same
 * right and wants to know what was done with theirs.
 *
 * So this implements erasure as **pseudonymisation of the audit trail and deletion
 * everywhere else**. The audit row survives with its actor replaced by an opaque,
 * irreversible token: `erased:<sha256(user_id + salt)>`. What happened is still readable;
 * who did it is no longer a person. That is the standard answer, it is what GDPR
 * Recital 26 contemplates, and the reason it is written here at length is that a future
 * reader will otherwise assume the audit rows were missed.
 *
 * **The salt is per-organisation and derived from the tenant id**, so the same person's
 * pseudonym differs between organisations. Without that, correlating two tenants' audit
 * logs would re-identify them across a boundary the whole platform exists to keep.
 *
 * ## What this module is and is not
 *
 * It is the *plan* and the pseudonym function: pure, testable, and free of any
 * assumption about who runs it. It is deliberately **not** an executor — erasing a
 * person means touching every tenant database they ever belonged to, and orchestrating
 * that belongs to an operator script with a person watching, not to a request handler.
 * §2.11's reasoning applies: this is exactly the sort of cross-organisation authority
 * that should not appear as a side effect of a settings page.
 */
import { createHash } from 'node:crypto';

/**
 * The pseudonym an erased actor becomes.
 *
 * SHA-256 of the user id salted with the tenant id. Irreversible, stable within one
 * tenant so a sequence of actions still reads as one actor, and different across tenants
 * so the same person cannot be correlated between two organisations' logs.
 *
 * Prefixed `erased:` so a reader of the audit trail can tell "this actor was erased"
 * apart from "this actor id is one I do not recognise" — which are very different facts
 * when somebody is trying to reconstruct an incident.
 */
export function erasedActorId(userId: string, tenantId: string): string {
  const digest = createHash('sha256').update(`${tenantId}:${userId}`, 'utf8').digest('hex');
  return `erased:${digest.slice(0, 32)}`;
}

/** One thing erasure has to do, in one place. */
export interface ErasureStep {
  /** `cognito`, `control-plane`, or a tenant's organisation id. */
  target: string;
  action: 'delete' | 'pseudonymise' | 'detach';
  what: string;
  /** Why this is the treatment, where a reader would otherwise wonder. */
  note?: string;
}

export interface ErasurePlan {
  userId: string;
  organisationIds: string[];
  steps: ErasureStep[];
  /**
   * Things that will survive, and why.
   *
   * Reported rather than omitted. A person exercising this right is owed an honest
   * account of what remains — and an operator running it needs to know what they are
   * *not* about to remove before they start.
   */
  retained: { what: string; reason: string }[];
}

/**
 * What erasing this person would do.
 *
 * A plan rather than an action, for the same reason the CSV import previews before it
 * writes: an irreversible operation across N databases should be readable in full before
 * anybody starts it.
 */
export function planErasure(input: {
  userId: string;
  organisationIds: readonly string[];
}): ErasurePlan {
  const steps: ErasureStep[] = [
    {
      target: 'cognito',
      action: 'delete',
      what: 'The account, its credentials and any enrolled authenticator.',
      note: 'Removes the ability to sign in. Done first, so nothing can be created mid-erasure.',
    },
    {
      target: 'control-plane',
      action: 'delete',
      what: 'The users projection row: name, email and preferences.',
    },
    {
      target: 'control-plane',
      action: 'delete',
      what: 'Every membership row.',
      note: 'Which removes access to every organisation below, and is why they are listed.',
    },
    {
      target: 'control-plane',
      action: 'delete',
      what: 'Invitations sent to this address, and invitations this person sent.',
      note: 'The sent ones are pseudonymised rather than deleted where they were accepted — the accepting party has their own record of who invited them.',
    },
  ];

  for (const organisationId of input.organisationIds) {
    steps.push(
      {
        target: organisationId,
        action: 'detach',
        what: 'core.workspace_members rows.',
      },
      {
        target: organisationId,
        action: 'delete',
        what: 'Notifications addressed to this person.',
      },
      {
        target: organisationId,
        action: 'pseudonymise',
        what: 'created_by and updated_by on every record, and any `user` field holding this id.',
        note: 'The records themselves belong to the organisation, not to the person — erasing them would delete the customer data of a controller who has their own obligations over it.',
      },
      {
        target: organisationId,
        action: 'pseudonymise',
        what: 'core.audit_events actor_id.',
        note: 'Not deleted. The audit trail is the compliance surface, and removing rows from it on request destroys the record that proves what happened to other people. The actor becomes an irreversible per-tenant pseudonym.',
      },
    );
  }

  return {
    userId: input.userId,
    organisationIds: [...input.organisationIds],
    steps,
    retained: [
      {
        what: 'Audit events, with the actor pseudonymised.',
        reason:
          'The record of what happened is a legal obligation of the organisation, separate from the personal data in it. The actor is irreversibly pseudonymised so the row is no longer about an identifiable person.',
      },
      {
        what: 'Records this person created or edited.',
        reason:
          "They are the organisation's data, not the individual's. The organisation is the controller and has its own basis for holding them; the person's identity is removed from them.",
      },
      {
        what: 'Aggregated usage counts.',
        reason:
          'They are per-organisation totals with no per-person breakdown, so nothing in them identifies anybody.',
      },
    ],
  };
}
