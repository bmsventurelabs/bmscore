/**
 * The shared HTML shell every built-in template renders into.
 *
 * ## Why the styling is inline and the markup is tables-adjacent
 *
 * Email clients are not browsers. Gmail strips `<style>` blocks in some contexts,
 * Outlook renders through Word's HTML engine, and neither supports flexbox, grid, or
 * external stylesheets. So every rule here is an inline `style` attribute on the element
 * it applies to, and the layout is a single centred block rather than anything that has
 * to compute. This is not carelessness about the design system — it is the format.
 *
 * ## Why there is no dark-mode handling
 *
 * Some clients invert colours themselves and cannot be told not to; others honour
 * `prefers-color-scheme`; several do a partial job and produce dark text on dark
 * backgrounds. The reliable answer is a light palette with genuinely high contrast,
 * which survives inversion legibly, rather than a media query that works in two clients
 * and makes the other five worse.
 *
 * The `{{...}}` placeholders in here are filled by `render.ts` like any other, which is
 * why the shell takes `preheader` and `button_url` as ordinary variables where a
 * template wants them.
 */

/** Bounded so a long organisation name cannot stretch the layout on a phone. */
const CONTAINER = 'max-width:560px;margin:0 auto;padding:32px 24px;';
const BODY = 'margin:0;padding:0;background-color:#f6f7f9;';
const CARD =
  'background-color:#ffffff;border-radius:12px;padding:32px;border:1px solid #e4e6eb;';
const TEXT =
  "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;" +
  'font-size:15px;line-height:1.6;color:#1f2933;';
const MUTED = 'font-size:13px;line-height:1.5;color:#66707d;';
const HEADING = 'font-size:20px;line-height:1.3;font-weight:600;color:#0f1419;margin:0 0 16px;';

/**
 * A call-to-action.
 *
 * `mso-padding-alt` and the surrounding table are what make the button render as a
 * button in Outlook rather than as an underlined link with no shape.
 */
export function button(label: string, urlPlaceholder: string): string {
  return `
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;">
        <tr>
          <td style="border-radius:8px;background-color:#1f1f23;mso-padding-alt:14px 28px;">
            <a href="${urlPlaceholder}"
               style="display:inline-block;padding:14px 28px;${TEXT}color:#ffffff;
                      font-weight:600;text-decoration:none;border-radius:8px;">${label}</a>
          </td>
        </tr>
      </table>`;
}

/**
 * A verification code, set large and monospaced so it can be read off a phone.
 *
 * Letter-spaced because a six-digit code with no spacing is genuinely hard to transcribe,
 * and a mistyped code reads to the user as "the email did not work".
 */
export function codeBlock(placeholder: string): string {
  return `
      <div style="margin:24px 0;padding:20px;background-color:#f6f7f9;border-radius:8px;
                  text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
                  font-size:30px;font-weight:600;letter-spacing:6px;color:#0f1419;">
        ${placeholder}
      </div>`;
}

/**
 * Wraps a body fragment in the shell.
 *
 * `preheader` is the short line most clients show next to the subject in the inbox list.
 * Hidden in the body itself — without one, clients pull the first visible text instead,
 * which is usually the heading repeated.
 */
export function layout(options: { preheader: string; heading: string; body: string }): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="color-scheme" content="light" />
  </head>
  <body style="${BODY}">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${options.preheader}</div>
    <div style="${CONTAINER}">
      <div style="${CARD}">
        <h1 style="${TEXT}${HEADING}">${options.heading}</h1>
        ${options.body}
      </div>
      <p style="${TEXT}${MUTED}text-align:center;margin:24px 0 0;">
        Sent by bmscore. If you were not expecting this, you can ignore it.
      </p>
    </div>
  </body>
</html>`;
}
