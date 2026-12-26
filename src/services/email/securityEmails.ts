import { sendEmail } from "./baseMailer";
import { SecretsService } from "../secrets-service";

/**
 * Account security emails.
 *
 * Deliberately plain, in the style people already trust from banks and
 * social networks: who we are, one sentence on what happened, the facts,
 * and two clear choices ("It was me" / "It wasn't me").
 */

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function formatWhen(date: Date) {
  return `${date.toLocaleString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  })} UTC`;
}

type SecurityEmailInput = {
  to: string;
  fullName: string;
  subject: string;
  heading: string;
  intro: string;
  facts: Array<[string, string]>;
  yesUrl: string;
  yesLabel: string;
  noUrl: string;
  noLabel: string;
  afterText: string;
  settingsUrl: string;
};

function button(href: string, label: string, primary: boolean) {
  const style = primary
    ? "background:#1d4ed8;color:#ffffff;border:1px solid #1d4ed8;"
    : "background:#ffffff;color:#1e293b;border:1px solid #cbd5e1;";
  return `<a href="${href}" style="display:inline-block;${style}padding:11px 22px;border-radius:6px;font-size:15px;font-weight:600;text-decoration:none;margin:0 8px 8px 0;">${escapeHtml(label)}</a>`;
}

async function sendSecurityEmail(input: SecurityEmailInput): Promise<boolean> {
  const name = escapeHtml(input.fullName || "there");
  const rows = input.facts
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding:8px 16px 8px 0;color:#64748b;font-size:14px;width:110px;vertical-align:top;">${escapeHtml(label)}</td>
          <td style="padding:8px 0;color:#0f172a;font-size:14px;font-weight:600;">${escapeHtml(value)}</td>
        </tr>`,
    )
    .join("");

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;">
            <tr>
              <td style="padding:24px 32px;border-bottom:1px solid #e2e8f0;font-size:20px;font-weight:700;color:#1d4ed8;">ColabWize</td>
            </tr>
            <tr>
              <td style="padding:28px 32px;">
                <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#0f172a;">${escapeHtml(input.heading)}</h1>
                <p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#334155;">Hi ${name},</p>
                <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(input.intro)}</p>
                <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 16px;margin-bottom:24px;">
                  ${rows}
                </table>
                <p style="margin:0 0 12px;font-size:15px;font-weight:600;color:#0f172a;">Was this you?</p>
                <div>
                  ${button(input.yesUrl, input.yesLabel, false)}
                  ${button(input.noUrl, input.noLabel, true)}
                </div>
                <p style="margin:20px 0 0;font-size:14px;line-height:1.6;color:#475569;">${escapeHtml(input.afterText)}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 32px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.6;color:#64748b;">
                You are receiving this because security alerts are turned on for your ColabWize account.
                <a href="${input.settingsUrl}" style="color:#1d4ed8;">Change this in Security settings</a>.
                ColabWize will never ask for your password by email.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text = [
    `Hi ${input.fullName || "there"},`,
    "",
    input.heading,
    input.intro,
    "",
    ...input.facts.map(([label, value]) => `${label}: ${value}`),
    "",
    "Was this you?",
    `${input.yesLabel}: ${input.yesUrl}`,
    `${input.noLabel}: ${input.noUrl}`,
    "",
    input.afterText,
    "",
    "ColabWize will never ask for your password by email.",
  ].join("\n");

  const { success } = await sendEmail({
    from: "SECURITY",
    to: input.to,
    subject: input.subject,
    html,
    text,
  });
  return success;
}

/** A sign-in from a device we have not seen before. */
export async function sendNewDeviceLoginEmail(
  to: string,
  fullName: string,
  ipAddress: string,
  location: string,
  device: string,
  browser: string,
): Promise<boolean> {
  const frontendUrl = await SecretsService.getFrontendUrl();
  const securityUrl = `${frontendUrl}/dashboard/settings/security`;
  const where = location && location !== "Unknown" ? location : "Unknown location";
  return sendSecurityEmail({
    to,
    fullName,
    subject: "New sign-in to your ColabWize account",
    heading: "New sign-in to your account",
    intro: "We noticed a sign-in to your ColabWize account from a device we do not recognise.",
    facts: [
      ["Device", `${browser} on ${device}`],
      ["Location", where],
      ["IP address", ipAddress],
      ["Time", formatWhen(new Date())],
    ],
    yesUrl: `${frontendUrl}/dashboard`,
    yesLabel: "Yes, it was me",
    noUrl: securityUrl,
    noLabel: "No, secure my account",
    afterText:
      "If this was not you, someone else may have your password. Select “No, secure my account” to sign out other devices and change your password.",
    settingsUrl: securityUrl,
  });
}

/** A failed sign-in attempt on the account. */
export async function sendUnusualLoginAlertEmail(
  to: string,
  fullName: string,
  ipAddress: string,
  location: string,
  device: string,
  browser: string,
): Promise<boolean> {
  const frontendUrl = await SecretsService.getFrontendUrl();
  const securityUrl = `${frontendUrl}/dashboard/settings/security`;
  const where = location && location !== "Unknown" ? location : "Unknown location";
  return sendSecurityEmail({
    to,
    fullName,
    subject: "Someone tried to sign in to your ColabWize account",
    heading: "A sign-in attempt did not go through",
    intro: "Someone tried to sign in to your ColabWize account and the attempt failed.",
    facts: [
      ["Device", `${browser} on ${device}`],
      ["Location", where],
      ["IP address", ipAddress],
      ["Time", formatWhen(new Date())],
    ],
    yesUrl: `${frontendUrl}/login`,
    yesLabel: "Yes, it was me",
    noUrl: securityUrl,
    noLabel: "No, secure my account",
    afterText:
      "If this was you, you can try again or reset your password. If it was not, select “No, secure my account” to review where you are signed in.",
    settingsUrl: securityUrl,
  });
}
