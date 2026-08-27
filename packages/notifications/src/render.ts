/**
 * Turning a template plus variables into an email.
 *
 * A deliberate seven-line substituter rather than Handlebars, Nunjucks or Liquid. The
 * reason is not dependency count: a general template engine evaluates expressions, and
 * an email template is a **row in a database an operator can edit**. Giving that row
 * property access, helpers and partials means an operator with edit rights on a settings
 * page has an expression evaluator running inside the process that holds the Resend key.
 * `{{name}}` and nothing else keeps the blast radius of a bad edit at "the wording is
 * wrong".
 *
 * ## The escaping rule, which is the whole point of this file
 *
 * Variables are people's names, organisation names and URLs — every one of them
 * user-supplied. In the **HTML** body they are escaped; in the **subject** and the
 * **text** body they are inserted raw, because neither is markup and escaping them would
 * mail somebody `Tom &amp; Jerry Ltd`.
 *
 * That asymmetry is why substitution takes the target format as an argument rather than
 * being one function used three times. A single `render(template, variables)` used for
 * all three would have to pick one behaviour, and picking "escape" corrupts the subject
 * line while picking "don't" puts an injection in the HTML.
 */
import { BadRequestError } from '@bmscore/shared';
import type { EmailTemplate, EmailTemplateDefinition } from './types.js';

/** `{{ name }}` — whitespace tolerated, because an operator editing a row will add it. */
const PLACEHOLDER = /\{\{\s*([a-z0-9_]+)\s*\}\}/gi;

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * The five characters that can end an HTML context.
 *
 * Quotes included, so a variable is safe inside an attribute (`href="{{url}}"`) as well
 * as in element content. That is not hypothetical here: the invitation template puts a
 * URL in an `href`, and a URL is the variable most likely to carry a quote.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Substitutes `{{name}}` placeholders.
 *
 * An **unknown placeholder is left standing** rather than replaced with an empty string.
 * A visible `{{first_name}}` in a test send is a bug somebody fixes; a silently empty
 * "Hello ," reads like a mail-merge failure and is far more likely to ship. Callers that
 * cannot tolerate one use `assertVariables` first, which is what `renderTemplate` does.
 */
export function substitute(
  source: string,
  variables: Record<string, string>,
  format: 'html' | 'plain',
): string {
  return source.replace(PLACEHOLDER, (match, name: string) => {
    const value = variables[name.toLowerCase()];
    if (value === undefined) return match;
    return format === 'html' ? escapeHtml(value) : value;
  });
}

/** Every distinct placeholder a piece of template text refers to. */
export function placeholdersIn(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(PLACEHOLDER)) {
    const name = match[1];
    if (name) found.add(name.toLowerCase());
  }
  return [...found];
}

/**
 * Refuses a message that cannot fill the template it names.
 *
 * Checked against the **definition's** declared variables, not against the placeholders
 * found in the stored row. Two reasons, and the second is the one that bites:
 *
 *   - An operator who deletes `{{organisation_name}}` from the invite body has shortened
 *     the email, not broken it. Validating against the row would start rejecting sends
 *     whose callers are still correct.
 *   - An operator who *adds* `{{invoice_total}}` has invented a variable no caller
 *     supplies. Validating against the row would then reject every send of that template
 *     — turning a wording edit into an outage. Instead the unknown placeholder is left
 *     standing (see `substitute`) and shows up in the next email, which is visible,
 *     recoverable, and nobody's inbox goes quiet.
 */
export function assertVariables(
  definition: EmailTemplateDefinition,
  variables: Record<string, string>,
): void {
  const missing = definition.variables.filter((name) => variables[name] === undefined);
  if (missing.length > 0) {
    throw new BadRequestError(
      `Email template ${definition.key} needs: ${missing.join(', ')}`,
    );
  }
}

/**
 * Renders a stored template with a definition's variable contract.
 *
 * The two arguments are the two halves of what a template is: the **row** is the wording,
 * which an operator owns and may change at any time, and the **definition** is the
 * contract, which is code and changes only with a deployment.
 */
export function renderTemplate(
  template: EmailTemplate,
  definition: EmailTemplateDefinition,
  variables: Record<string, string>,
): RenderedEmail {
  assertVariables(definition, variables);

  return {
    // Not markup: a subject line is displayed as text by every client there is.
    subject: substitute(template.subject, variables, 'plain'),
    html: substitute(template.html, variables, 'html'),
    text: substitute(template.text, variables, 'plain'),
  };
}
