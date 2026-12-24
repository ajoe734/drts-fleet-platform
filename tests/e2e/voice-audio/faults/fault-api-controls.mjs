import { classifyVoiceApiEndpoint } from "../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { FaultExecutionCancelled } from "./fault-execution.mjs";

// The control functions of api_timeout, for createFaultBoundaries, and the HTTP
// listener that they act on. It stands between the Worker and the API observer,
// where a reply is complete but not sent yet. See the README for the interface.

// The one tool whose receipt can trigger the fault. See fault-authority.mjs.
const TOOL = "respond_to_confirmation";

const text = (value) => typeof value === "string" && value.length > 0;
const keyOf = (source) =>
  JSON.stringify([
    source.callIdHash,
    source.sessionIdHash,
    source.generation,
    source.toolCallIdHash,
    source.operationRef,
  ]);

/** Whether the caller closed this connection, and not this side or a timer. */
const closedByCaller = ({ readableEnded, errored }) =>
  readableEnded || errored?.code === "ECONNRESET";

function send(res, { statusCode, headers, body }) {
  if (res.destroyed) return;
  res.statusCode = statusCode;
  for (const [name, value] of Object.entries(headers))
    res.setHeader(name, value);
  res.end(body);
}

/**
 * @param clock The same clock as createFaultBoundaries.
 * @param handleRequest Of createApiObserverCore.
 * @param hashId `(domain, id)`, the function that also made the hashes of the
 *   triggers: createCorrelationHasher(runKey). hashOpaqueId never matches it.
 * @param callIdHash `(sessionIdHash)` returns the hash of the phone call that a
 *   Voice API session belongs to, or nothing if it is not known.
 * @param decide `(reply)` is called for each reply that could be held. The
 *   reply is not sent before the returned promise settles, unless hold takes it.
 * @param decisionTimeoutMs The longest that a reply waits for `decide`.
 */
export function createApiFaultControls({
  clock,
  handleRequest,
  hashId,
  callIdHash,
  decide,
  decisionTimeoutMs,
} = {}) {
  for (const [name, value] of Object.entries({
    "clock.now": clock?.now,
    "clock.at": clock?.at,
    handleRequest,
    hashId,
    callIdHash,
    decide,
  }))
    if (typeof value !== "function")
      throw new TypeError(`invalid_api_control_option:${name}`);
  if (!Number.isSafeInteger(decisionTimeoutMs) || decisionTimeoutMs <= 0)
    throw new TypeError("invalid_api_control_option:decisionTimeoutMs");

  // The first reply of each confirmed operation: waiting, held, sent or lost.
  const replies = new Map();
  const claims = new Map();

  /** Who a reply is for, by its own request and body. Null if not eligible. */
  function identify({ method, url, body }, result) {
    try {
      const { pathname } = new URL(url, "http://127.0.0.1");
      const { kind, session_id } = classifyVoiceApiEndpoint(method, pathname);
      if (kind !== "tool_execution") return null;
      if (result.statusCode < 200 || result.statusCode > 299) return null;
      const { toolCall, trustedContext } = JSON.parse(body);
      const operationRef = JSON.parse(result.body).data.data.operation_ref;
      if (toolCall.name !== TOOL || !text(operationRef)) return null;
      const sessionIdHash = hashId("session", session_id);
      const reply = {
        callIdHash: callIdHash(sessionIdHash),
        sessionIdHash,
        generation: trustedContext.providerConnectionGeneration,
        toolCallIdHash: hashId("tool_call", trustedContext.providerCallId),
        operationRef,
      };
      return text(reply.callIdHash) ? Object.freeze(reply) : null;
    } catch {
      return null; // Not a reply of this shape, so not one to hold.
    }
  }

  function release(entry, state) {
    entry.state = state;
    entry.released.resolve();
  }

  function take(entry, claim) {
    entry.state = "held";
    entry.claim = claim;
    claim.entry = entry;
  }

  /** Returns when the reply may be sent, or nobody is left to send it to. */
  async function wait(reply, req, res) {
    const key = keyOf(reply);
    if (replies.has(key)) return; // A repeated reply is never held.
    const entry = { state: "waiting", released: Promise.withResolvers() };
    replies.set(key, entry);
    if (res.destroyed) return release(entry, "lost");
    res.once("close", () => {
      if (entry.state === "held" && closedByCaller(req.socket))
        entry.claim.gaveUp.resolve({
          ...reply,
          // The reply does not name its receipt. operationRef binds the two.
          receiptId: entry.claim.receiptId,
          heldReplies: 1,
          atMs: clock.now(),
        });
      if (entry.state !== "sent") release(entry, "lost");
    });
    const claim = [...claims.values()].find((known) => known.key === key);
    if (claim) {
      take(entry, claim);
      return entry.released.promise;
    }
    const undecided = () => {
      if (entry.state === "waiting") release(entry, "sent");
    };
    const disarm = clock.at(clock.now() + decisionTimeoutMs, undecided);
    (async () => decide(reply))().then(undecided, undecided);
    try {
      await entry.released.promise;
    } finally {
      disarm();
    }
  }

  // Ends with the injection. After that nothing is held for this claim.
  function claimOf(claimId, signal) {
    if (claims.has(claimId)) return claims.get(claimId);
    const claim = { key: null, gaveUp: Promise.withResolvers() };
    claim.gaveUp.promise.catch(() => {}); // Also when nobody observes it.
    claims.set(claimId, claim);
    const end = () => {
      claims.delete(claimId);
      claim.gaveUp.reject(new Error("injection_ended"));
      if (claim.entry?.state === "held") release(claim.entry, "sent");
    };
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
    return claim;
  }

  return Object.freeze({
    /** For `http.createServer`. */
    async listener(req, res) {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { method, url, headers } = req;
        const request = { method, url, headers, body: Buffer.concat(chunks) };
        const result = await handleRequest(request);
        const reply = identify(request, result);
        if (reply) await wait(reply, req, res);
        send(res, result);
      } catch {
        // The error can quote the request. There is no reply to pass on.
        res.destroy();
      }
    },

    api_timeout: Object.freeze({
      hold(trigger, { claimId, signal }) {
        if (signal.aborted)
          throw new FaultExecutionCancelled("injection_ended");
        const key = keyOf(trigger);
        const entry = replies.get(key);
        // Its caller left while it waited here, which may be the reason.
        if (entry?.state === "lost") throw new Error("reply_lost");
        if (entry && entry.state !== "waiting")
          throw new FaultExecutionCancelled("reply_not_pending");
        const claim = claimOf(claimId, signal);
        claim.key = key;
        claim.receiptId = trigger.receiptId;
        if (entry) take(entry, claim);
      },

      async expired(_trigger, { claimId, signal }) {
        return claimOf(claimId, signal).gaveUp.promise;
      },
    }),
  });
}
