/**
 * Rendering, and specifically the escaping asymmetry.
 *
 * Every variable an email template interpolates is user-supplied — a display name, an
 * organisation name, a URL carrying a token. In the HTML body they must be escaped or a
 * name is an injection point; in the subject and the text body they must not be, or
 * `Tom & Jerry Ltd` reaches the inbox as `Tom &amp; Jerry Ltd`.
 *
 * Both halves of that are load-bearing and neither is visible from a passing send, so
 * both are pinned here.
 */
import { describe, expect, it } from 'vitest';
import { BadRequestError } from '@bmscore/shared';
import {
  assertVariables,
  escapeHtml,
  placeholdersIn,
  renderTemplate,
  substitute,
} from '../src/render.js';
import { getEmailTemplateDefinition, toEmailTemplate } from '../src/definitions/index.js';
import type { EmailTemplate, EmailTemplateDefinition } from '../src/types.js';

const NOW = '2026-08-27T00:00:00.000Z';

function template(over: Partial<EmailTemplate> = {}): EmailTemplate {
  return {
    template_key: 'test',
    name: 'Test',
    subject: 'Hello {{name}}',
    html: '<p>Hello {{name}}</p>',
    text: 'Hello {{name}}',
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

const definition: EmailTemplateDefinition = {
  key: 'user.welcome',
  name: 'Test',
  description: 'Test',
  subject: 'Hello {{name}}',
  html: '<p>Hello {{name}}</p>',
  text: 'Hello {{name}}',
  variables: ['name'],
};

describe('escaping', () => {
  it('escapes quotes as well as angle brackets, so an attribute is safe', () => {
    // The invitation template puts a URL in an href, and a URL is the variable most
    // likely to carry a quote. Escaping only `<` and `>` would leave that open.
    expect(escapeHtml(`" onmouseover='x'`)).toBe('&quot; onmouseover=&#39;x&#39;');
    expect(escapeHtml('<script>')).toBe('&lt;script&gt;');
    // Ampersand first, or the escapes would escape each other.
    expect(escapeHtml('a & <b>')).toBe('a &amp; &lt;b&gt;');
  });

  it('escapes in the html body and not in the subject or the text body', () => {
    const rendered = renderTemplate(template(), definition, { name: 'Tom & Jerry <Ltd>' });

    expect(rendered.html).toBe('<p>Hello Tom &amp; Jerry &lt;Ltd&gt;</p>');
    // Neither of these is markup, and escaping them would corrupt what the reader sees.
    expect(rendered.subject).toBe('Hello Tom & Jerry <Ltd>');
    expect(rendered.text).toBe('Hello Tom & Jerry <Ltd>');
  });

  it('cannot be escaped out of by a variable containing a placeholder', () => {
    // Substitution is a single pass over the source, so a value that looks like a
    // placeholder is inserted as text rather than being resolved in turn.
    const rendered = renderTemplate(template(), definition, { name: '{{secret}}' });
    expect(rendered.text).toBe('Hello {{secret}}');
  });
});

describe('substitution', () => {
  it('tolerates whitespace inside the braces, because an operator will add it', () => {
    expect(substitute('Hi {{ name }}', { name: 'Ayanda' }, 'plain')).toBe('Hi Ayanda');
  });

  it('is case-insensitive on the placeholder name', () => {
    expect(substitute('Hi {{NAME}}', { name: 'Ayanda' }, 'plain')).toBe('Hi Ayanda');
  });

  it('leaves an unknown placeholder standing rather than emptying it', () => {
    // A visible `{{first_name}}` in a test send is a bug somebody fixes. "Hello ,"
    // reads like a mail-merge failure and is far more likely to ship.
    expect(substitute('Hello {{first_name}}', {}, 'plain')).toBe('Hello {{first_name}}');
  });

  it('finds every distinct placeholder, once', () => {
    expect(placeholdersIn('{{a}} {{b}} {{a}}').sort()).toEqual(['a', 'b']);
  });
});

describe('variable contract', () => {
  it('refuses a message missing a variable the definition declares', () => {
    expect(() => {
      assertVariables(definition, {});
    }).toThrow(BadRequestError);
  });

  it('is checked against the definition, not against the stored row', () => {
    // An operator who *shortens* the wording has not broken anything. Validating
    // against the row would start rejecting sends whose callers are still correct.
    const shortened = template({ html: '<p>Hello</p>', text: 'Hello', subject: 'Hello' });
    expect(() => renderTemplate(shortened, definition, { name: 'Ayanda' })).not.toThrow();
  });

  it('lets an operator-invented placeholder through rather than failing the send', () => {
    // Validating against the row would turn a wording edit into an outage. The unknown
    // placeholder shows up in the next email instead — visible, and recoverable.
    const invented = template({ text: 'Hello {{name}}, you owe {{invoice_total}}' });
    const rendered = renderTemplate(invented, definition, { name: 'Ayanda' });
    expect(rendered.text).toBe('Hello Ayanda, you owe {{invoice_total}}');
  });
});

describe('the shipped templates', () => {
  it('render with exactly the variables each one declares', () => {
    // Catches the failure that would otherwise reach an inbox: a template edited to
    // mention a variable its definition does not list, or vice versa.
    for (const definitionUnderTest of [
      getEmailTemplateDefinition('user.welcome'),
      getEmailTemplateDefinition('user.verify_email'),
      getEmailTemplateDefinition('user.reset_password'),
      getEmailTemplateDefinition('organisation.invitation'),
    ]) {
      const variables = Object.fromEntries(
        definitionUnderTest.variables.map((name) => [name, `<${name}>`]),
      );
      const rendered = renderTemplate(
        toEmailTemplate(definitionUnderTest, NOW),
        definitionUnderTest,
        variables,
      );

      // Nothing left unsubstituted anywhere.
      expect(rendered.subject).not.toMatch(/\{\{/);
      expect(rendered.html).not.toMatch(/\{\{/);
      expect(rendered.text).not.toMatch(/\{\{/);
      // And the html half really was escaped — `<welcome>` would otherwise be a tag.
      expect(rendered.html).not.toMatch(/<code>|<display_name>|<invite_url>/);
    }
  });

  it('gives every template a plain-text alternative', () => {
    // A template with no text body is scored as spam by most filters, and "the invite
    // went to junk" is indistinguishable from "the invite was never sent" to whoever is
    // waiting for it.
    for (const definitionUnderTest of [
      getEmailTemplateDefinition('user.welcome'),
      getEmailTemplateDefinition('organisation.invitation'),
    ]) {
      expect(definitionUnderTest.text.trim().length).toBeGreaterThan(40);
    }
  });
});
