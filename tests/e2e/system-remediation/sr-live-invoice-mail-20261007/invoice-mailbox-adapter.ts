import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MailboxObservationError } from "../sr-live-mail-001/mailbox-observer";

export interface InvoiceMailObservation extends Record<string, unknown> {
  invoice_link: string;
}

/** Credentials and MIME bodies stay inside the stdlib IMAP subprocess. */
export function observeInvoiceMailbox(
  config: { candidateSha: string; apiOrigin: string },
  deliveryId: string,
): Promise<InvoiceMailObservation> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "python3",
      [fileURLToPath(new URL("./mailbox_observer.py", import.meta.url))],
      { stdio: ["pipe", "pipe", "inherit"], timeout: 150_000 },
    );
    let output = "";
    let outputTooLarge = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (outputTooLarge) return;
      output += chunk;
      if (output.length > 16_384) {
        outputTooLarge = true;
        output = "";
        child.kill();
      }
    });
    child.stdin.on("error", () =>
      reject(new Error("Mailbox subprocess input failed")),
    );
    child.on("error", () =>
      reject(new Error("Mailbox subprocess unavailable")),
    );
    child.on("close", (code) => {
      let result: Record<string, unknown> | null = null;
      try {
        result = JSON.parse(output) as Record<string, unknown> | null;
      } catch {
        // Crashes, signals and malformed output retain the fixed fallback.
      }
      if (code !== 0 || !result)
        return reject(
          new MailboxObservationError(
            (result?.error as { stage?: unknown } | undefined)?.stage,
          ),
        );
      if (
        result.candidate_sha !== config.candidateSha ||
        result.delivery_id !== deliveryId ||
        result.matched_content !== true ||
        typeof result.uid !== "string" ||
        typeof result.body_sha256 !== "string" ||
        typeof result.invoice_link !== "string"
      )
        return reject(new Error("Invalid mailbox evidence"));
      resolve(result as InvoiceMailObservation);
    });
    child.stdin.end(
      JSON.stringify({
        candidate_sha: config.candidateSha,
        api_origin: config.apiOrigin,
        delivery_id: deliveryId,
        subject: "DRTS monthly invoice",
        required_text: [
          "Your monthly invoice is available in the Tenant Console.",
          "Sign in with your authorized tenant finance account to view and download it",
        ],
      }),
    );
  });
}
