/**
 * What "filing" a takedown means in this deployment.
 *
 * Safety first: this demo never emails a real registrar on its own. If RESEND_API_KEY
 * and REPORT_INBOX are configured, the finished report is emailed to REPORT_INBOX
 * (your own inbox) so you can forward it. Otherwise it is returned as a ready-to-send
 * draft with a mailto: link. Either way, the human approval happened first.
 */
export async function deliverReport(email: { to: string; subject: string; body: string }, domain: string) {
  const reportId = `TKD-${domain.replace(/[^a-z0-9]/g, "").slice(0, 10).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
  const mailto = `mailto:${encodeURIComponent(email.to)}?subject=${encodeURIComponent(email.subject)}&body=${encodeURIComponent(email.body)}`;
  const key = process.env.RESEND_API_KEY;
  const inbox = process.env.REPORT_INBOX;

  if (key && inbox) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: process.env.REPORT_FROM || "SquatScout <onboarding@resend.dev>",
          to: [inbox],
          subject: `[${reportId}] ${email.subject}`,
          text: `Intended recipient: ${email.to}\n\n${email.body}`,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
      return { status: "sent_to_inbox" as const, reportId, intendedRecipient: email.to, deliveredTo: inbox, subject: email.subject, body: email.body, mailto };
    } catch (err) {
      return { status: "prepared" as const, reportId, intendedRecipient: email.to, subject: email.subject, body: email.body, mailto, deliveryError: (err as Error).message };
    }
  }
  return { status: "prepared" as const, reportId, intendedRecipient: email.to, subject: email.subject, body: email.body, mailto };
}
