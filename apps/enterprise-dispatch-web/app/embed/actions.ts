import { prepareEmbedBooking, type PostResult } from "./prepare";
export { reviewEmbedBooking, type EmbedReviewData } from "./prepare";

type Submission =
  | Exclude<PostResult, { kind: "retry" }>
  | { kind: "retry"; retry: () => Promise<Submission> };

export type RetryBooking = () => Promise<Submission>;

// Hold the server-issued action before the first write, so a lost response
// at either HTTP boundary can only repeat that exact attempt.
async function send(post: () => Promise<PostResult>): Promise<Submission> {
  const result = await post().catch(() => ({ kind: "retry" as const }));
  return result.kind === "retry"
    ? { kind: "retry", retry: () => send(post) }
    : result;
}

export async function submitEmbedBooking(
  binding: string,
  fields: FormData,
  version: string,
  idempotencyKey: string,
) {
  const result = await prepareEmbedBooking(
    binding,
    fields,
    version,
    idempotencyKey,
  );
  return result.kind === "ready" ? send(result.post) : result;
}
