// The exception filter normally discards all details of an unexpected 500.
// Project only known symbols. Neither the exception nor a stack frame, request
// body, SQL, log message or other free-form string crosses the IPC boundary.
const classes = [
  "DatabaseError",
  "TypeError",
  "RangeError",
  "ZodError",
  "ApiRequestError",
  "Error",
];
const functions = [
  "VoiceHandoffQueueRepository.save",
  "VoiceHandoffQueueRepository.findActiveForSession",
  "VoiceHandoffQueueService.enqueue",
  "VoiceSessionRepository.casUpdateSessionControl",
  "VoiceSessionRepository.invalidateConfirmationsForHandoffWait",
  "VoiceHandoffService.enqueueWaitingHandoff",
  "VoiceHandoffToolPorts.executeHandoffTool",
  "VoiceDomainToolPorts.executeToolCall",
  "VoiceToolGatewayService.executeToolCall",
  "VoiceBookingController.executeToolCall",
  "DatabaseService.query",
  "summarizeDialogueSlots",
  "mapRow",
];
const tables = ["handoff", "session", "confirmation", "resource_scope"];
const constraints = [
  "handoff_pkey",
  "handoff_voice_session_id_fkey",
  "handoff_state_check",
  "uq_voice_handoff_active_session",
  "ck_voice_handoff_priority",
  "ck_voice_handoff_queue_status",
  "ck_voice_handoff_counters",
];

export function handoffFailure(error) {
  const type = error?.constructor?.name;
  const pg = type === "DatabaseError";
  const frames =
    typeof error?.stack === "string" ? error.stack.split("\n") : [];
  const origin = frames
    .map((line) => /^\s+at (?:async )?([\w.]+) \(/.exec(line)?.[1])
    .find((name) => functions.includes(name));
  return {
    error_class: classes.includes(type) ? type : "unknown",
    function_name: origin ?? null,
    sqlstate:
      pg && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
        ? error.code
        : null,
    table: pg && tables.includes(error.table) ? error.table : null,
    constraint:
      pg && constraints.includes(error.constraint) ? error.constraint : null,
  };
}

export function observeHandoffFailures(filter, emit) {
  const original = filter.catch;
  filter.catch = function (error, host) {
    try {
      const http = host.switchToHttp();
      const request = http.getRequest();
      if (
        request.method === "POST" &&
        request.path?.endsWith("/tool-executions") &&
        request.body?.toolCall?.name === "request_handoff" &&
        (error?.getStatus?.() ?? 500) === 500
      )
        emit(handoffFailure(error));
    } catch {
      // Observation cannot change Nest's status, body or exception handling.
    }
    return original.call(this, error, host);
  };
}
