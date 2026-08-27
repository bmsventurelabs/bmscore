/**
 * The built-in email templates.
 *
 * Code-defined, like the starter-collection catalog in `packages/templates` and for the
 * same reason: the shipped wording is reviewed the way any other change is. The
 * difference is what happens next — a starter template is installed once and then
 * belongs to the tenant, whereas these are **resolved on every send**, so a row in
 * `email-templates` overrides the definition here from the next message onward.
 *
 * That makes the definitions two things at once:
 *
 *   - the **seed**, written to the table by `pnpm email:seed-templates`, and
 *   - the **fallback**, used when no row exists.
 *
 * The fallback is load-bearing rather than defensive. Without it, a deployment whose
 * seeding had not been run would accept a registration and then never send the
 * verification code — a failure that looks exactly like a mail-provider outage and is
 * diagnosed nowhere near the missing row that caused it.
 */
import { EMAIL_TEMPLATE_KEYS, type EmailTemplate, type EmailTemplateDefinition, type EmailTemplateKey } from '../types.js';
import { button, codeBlock, layout } from './layout.js';

const TEXT_FOOTER = '\n\n—\nSent by bmscore. If you were not expecting this, you can ignore it.';

const welcome: EmailTemplateDefinition = {
  key: 'user.welcome',
  name: 'Welcome',
  description: 'Sent once, after an account is confirmed.',
  variables: ['display_name', 'app_url'],
  subject: 'Welcome to bmscore',
  html: layout({
    preheader: 'Your account is ready.',
    heading: 'Welcome, {{display_name}}',
    body: `
      <p style="margin:0 0 16px;">Your account is ready to use.</p>
      <p style="margin:0;">Create an organisation to get started — it gets its own
      database, its own storage, and its own members, shared with nothing else.</p>
      ${button('Open bmscore', '{{app_url}}')}`,
  }),
  text: `Welcome, {{display_name}}

Your account is ready to use. Create an organisation to get started — it gets its own
database, its own storage, and its own members, shared with nothing else.

{{app_url}}${TEXT_FOOTER}`,
};

const verifyEmail: EmailTemplateDefinition = {
  key: 'user.verify_email',
  name: 'Verify email address',
  description: "Carries Cognito's sign-up confirmation code.",
  variables: ['code'],
  subject: 'Your bmscore verification code',
  html: layout({
    preheader: 'Your verification code is inside.',
    heading: 'Confirm your email address',
    body: `
      <p style="margin:0;">Enter this code to finish setting up your account.</p>
      ${codeBlock('{{code}}')}
      <p style="margin:0;font-size:13px;color:#66707d;">The code expires in 24 hours.
      If you did not create an account, no action is needed.</p>`,
  }),
  text: `Confirm your email address

Enter this code to finish setting up your account:

  {{code}}

The code expires in 24 hours. If you did not create an account, no action is
needed.${TEXT_FOOTER}`,
};

const resetPassword: EmailTemplateDefinition = {
  key: 'user.reset_password',
  name: 'Reset password',
  description: "Carries Cognito's forgot-password code.",
  variables: ['code'],
  subject: 'Reset your bmscore password',
  html: layout({
    preheader: 'Your password reset code is inside.',
    heading: 'Reset your password',
    body: `
      <p style="margin:0;">Enter this code to choose a new password.</p>
      ${codeBlock('{{code}}')}
      <p style="margin:0;font-size:13px;color:#66707d;"><strong>If you did not ask to
      reset your password, ignore this email</strong> — your password has not
      changed.</p>`,
  }),
  text: `Reset your password

Enter this code to choose a new password:

  {{code}}

If you did not ask to reset your password, ignore this email — your password has not
changed.${TEXT_FOOTER}`,
};

/**
 * Stage 3's, shipped here so that stage adds a route and a UI rather than a schema.
 *
 * `invite_url` carries a token, which is why the link is the only way to accept and why
 * nothing else in the mail identifies the organisation beyond its name — an invite
 * forwarded to the wrong person should reveal as little as it can.
 */
const invitation: EmailTemplateDefinition = {
  key: 'organisation.invitation',
  name: 'Organisation invitation',
  description: 'Invites somebody to join an organisation.',
  variables: ['organisation_name', 'inviter_name', 'invite_url', 'expires_in'],
  subject: '{{inviter_name}} invited you to {{organisation_name}} on bmscore',
  html: layout({
    preheader: 'You have been invited to join {{organisation_name}}.',
    heading: 'Join {{organisation_name}}',
    body: `
      <p style="margin:0 0 16px;"><strong>{{inviter_name}}</strong> invited you to join
      <strong>{{organisation_name}}</strong> on bmscore.</p>
      ${button('Accept invitation', '{{invite_url}}')}
      <p style="margin:0;font-size:13px;color:#66707d;">This invitation expires in
      {{expires_in}}. If you were not expecting it, you can ignore this email.</p>`,
  }),
  text: `Join {{organisation_name}}

{{inviter_name}} invited you to join {{organisation_name}} on bmscore.

Accept the invitation:
{{invite_url}}

This invitation expires in {{expires_in}}. If you were not expecting it, you can ignore
this email.${TEXT_FOOTER}`,
};

const DEFINITIONS: Record<EmailTemplateKey, EmailTemplateDefinition> = {
  'user.welcome': welcome,
  'user.verify_email': verifyEmail,
  'user.reset_password': resetPassword,
  'organisation.invitation': invitation,
};

export function getEmailTemplateDefinition(key: EmailTemplateKey): EmailTemplateDefinition {
  return DEFINITIONS[key];
}

export function listEmailTemplateDefinitions(): EmailTemplateDefinition[] {
  return EMAIL_TEMPLATE_KEYS.map((key) => DEFINITIONS[key]);
}

/** A definition as a table row — the seed, and the shape the fallback resolves to. */
export function toEmailTemplate(definition: EmailTemplateDefinition, now: string): EmailTemplate {
  return {
    template_key: definition.key,
    name: definition.name,
    description: definition.description,
    subject: definition.subject,
    html: definition.html,
    text: definition.text,
    // No `updated_by`: nobody has edited this, and claiming an editor would make the
    // "who changed the wording" question answer itself wrongly.
    created_at: now,
    updated_at: now,
  };
}
