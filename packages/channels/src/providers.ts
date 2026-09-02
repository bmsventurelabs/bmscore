/**
 * The provider keys, as the `TEMPLATE_KEYS` idiom: a `const` tuple, a union derived from
 * it, and a guard used at the route boundary.
 *
 * A provider key reaches a secret path (`bmscore/<stage>/channel/<provider>`) and a
 * control-plane lookup, so a string off the wire becomes a `ChannelProvider` in exactly
 * one place or not at all.
 */
export const CHANNEL_PROVIDERS = ['whatsapp', 'slack', 'telegram'] as const;
export type ChannelProvider = (typeof CHANNEL_PROVIDERS)[number];

export function isChannelProvider(value: string): value is ChannelProvider {
  return (CHANNEL_PROVIDERS as readonly string[]).includes(value);
}

/**
 * How a channel decides whether a sender may talk to the agent at all.
 *
 * `linked`  — the sender must match a contact: an organisation member, or a nominated
 *             collection and field such as `Customers.phone`.
 * `public`  — anyone who has the address.
 *
 * **Neither is authorisation.** The actor is the channel in both cases, so the two have
 * *identical* blast radius — the agent's own grants bound them equally. What differs is
 * who can spend the tenant's tokens. See §2.29.
 */
export const ADMISSION_POLICIES = ['linked', 'public'] as const;
export type AdmissionPolicy = (typeof ADMISSION_POLICIES)[number];

export function isAdmissionPolicy(value: string): value is AdmissionPolicy {
  return (ADMISSION_POLICIES as readonly string[]).includes(value);
}
