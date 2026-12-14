import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const VALID_CAPABILITY_SCOPES = [
  "session_execute",
  "address_resolve",
  "order_create_bound",
  "order_read_bound",
  "handoff_request",
  "cancel_bound",
  "knowledge_search",
];

export function createVoiceApiSimState() {
  return {
    sessions: new Map(),
    admissions: [],
    proposals: new Map(),
    confirmations: new Map(),
    toolExecutions: [],
    readbacksCompleted: [],
    requestCounts: {},
  };
}

function normalizeRoutePattern(pathname) {
  return String(pathname || "/")
    .replace(/(\/callcenter\/voice\/sessions\/)[^/]+/, "$1:id")
    .replace(/(\/confirmations\/)[^/]+/, "$1:id")
    .replace(/(\/handoffs\/)[^/]+/, "$1:id");
}

function buildCapabilityEnvelope({ sessionId, resourceScopeId }) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    token: `sim_cap_${randomUUID().replace(/-/g, "")}`,
    tokenType: "Bearer",
    expiresIn: 3600,
    claims: {
      iss: "drts-voice-sim-gateway",
      aud: "voice-tool-gateway",
      iat: nowSec,
      nbf: nowSec - 5,
      exp: nowSec + 3600,
      servicePrincipalId: "voice-media-worker",
      voiceSessionId: sessionId,
      resourceScopeId,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: [...VALID_CAPABILITY_SCOPES],
    },
  };
}

function executeSimulatedTool({ toolName, args, sessionId, state }) {
  const corr = `corr_${randomUUID().slice(0, 12)}`;
  const a = args && typeof args === "object" ? args : {};

  switch (toolName) {
    case "search_service_knowledge":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          grounded: true,
          answer_summary:
            "提供24小時一般與無障礙計程車即時及預約叫車；預約需至少提前1小時，發車前30分鐘內取消依規定收費。無障礙輪椅車建議提前2小時預約。",
          policy_refs: ["kb_reservation_v1", "kb_wheelchair_v1"],
        },
        correlation_ref: corr,
      };

    case "resolve_location": {
      const query = String(a.query || a.address_text || a.place_query || "台北車站東三門");
      const role = String(a.role || "pickup");
      const isAirport = /機場|松山|桃園|airport|Terminal/i.test(query);
      const isAmbiguous = /旁邊|對面|路口|巷|便當|麵擔/i.test(query) && !a.selected_candidate_ref && !a.entrance_choice;
      if (isAmbiguous) {
        const candA = `loc_${randomUUID().slice(0, 8)}`;
        const candB = `loc_${randomUUID().slice(0, 8)}`;
        return {
          tool: toolName,
          outcome: "needs_input",
          error_code: "LOCATION_AMBIGUOUS",
          error_message: `請問您是要在「${query}（大馬路靠右側出口）」還是「${query}（轉角公車站旁臨停區）」上車？`,
          data: {
            role,
            clarification_needed: true,
            candidates: [
              {
                location_ref: candA,
                label: `${query}（大馬路靠右側出口）`,
                normalized_address: `台北市忠孝東路一段臨停出口A`,
                pickup_confirmed: false,
              },
              {
                location_ref: candB,
                label: `${query}（轉角臨停區）`,
                normalized_address: `台北市復興南路一段臨停區B`,
                pickup_confirmed: false,
              },
            ],
          },
          correlation_ref: corr,
        };
      }
      const locRef = `loc_${randomUUID().slice(0, 10)}`;
      const ptRef = `pt_${randomUUID().slice(0, 8)}`;
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          role,
          location_ref: locRef,
          pickup_point_ref: ptRef,
          normalized_address: isAirport
            ? "台北市松山區敦化北路340之9號（台北松山機場第一航廈臨停區）"
            : `台北市中正區北平西路3號（${query}）`,
          serviceable: true,
          pickup_confirmed: true,
          lat: isAirport ? 25.0636 : 25.0478,
          lng: isAirport ? 121.5517 : 121.5171,
        },
        correlation_ref: corr,
      };
    }

    case "prepare_booking":
    case "prepare_booking_change":
    case "prepare_booking_cancellation":
    case "prepare_callback":
    case "prepare_customer_case":
    case "prepare_refund": {
      const proposalRef = `prop_${randomUUID().slice(0, 10)}`;
      const taskRef = `task_${randomUUID().slice(0, 8)}`;
      const operationRef = `op_${randomUUID().slice(0, 10)}`;
      const authoritativeReadback =
        toolName === "prepare_booking"
          ? "請確認您的叫車預約：從台北車站東三門到松山機場，一位乘客，一般計程車。確認請說對或好。"
          : `請確認執行 ${toolName}，確認後將正式成立。`;
      state.proposals.set(proposalRef, {
        proposalRef,
        taskRef,
        operationRef,
        sessionId,
        toolName,
        args: a,
        authoritativeReadback,
        status: "prepared",
      });
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          proposal_ref: proposalRef,
          task_ref: taskRef,
          operation_ref: operationRef,
          authoritative_readback: authoritativeReadback,
          requires_confirmation: true,
          status: "awaiting_confirmation",
        },
        correlation_ref: corr,
      };
    }

    case "present_confirmation": {
      const proposalRef = String(a.proposal_ref || "prop_default");
      const proposal = state.proposals.get(proposalRef);
      const confirmationId = `conf_${randomUUID().slice(0, 10)}`;
      const readbackText =
        proposal?.authoritativeReadback ||
        "請確認您的叫車資料是否正確，確認後立即為您派車。";
      state.confirmations.set(confirmationId, {
        confirmationId,
        proposalRef,
        readbackText,
        armed: false,
      });
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          confirmation_id: confirmationId,
          proposal_ref: proposalRef,
          readback_text: readbackText,
          authoritative_readback: readbackText,
          status: "presented",
        },
        correlation_ref: corr,
      };
    }

    case "respond_to_confirmation": {
      const proposalRef = String(a.proposal_ref || "");
      const decision = String(a.decision || "confirm");
      const bookingRef = `ord_sim_${randomUUID().slice(0, 8)}`;
      const operationRef = `op_${randomUUID().slice(0, 8)}`;
      const proposal = state.proposals.get(proposalRef);
      if (proposal) {
        proposal.status = decision === "confirm" ? "committed" : "invalidated";
        proposal.bookingRef = bookingRef;
      }
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          proposal_ref: proposalRef || `prop_${randomUUID().slice(0, 8)}`,
          decision,
          status: decision === "confirm" ? "confirmed" : decision,
          booking_ref: decision === "confirm" ? bookingRef : undefined,
          operation_ref: operationRef,
          dispatch_status: decision === "confirm" ? "matching" : undefined,
          receipt_status: decision === "confirm" ? "succeeded" : "cancelled",
        },
        correlation_ref: corr,
      };
    }

    case "request_handoff": {
      const handoffRef = `ho_sim_${randomUUID().slice(0, 8)}`;
      return {
        tool: toolName,
        outcome: "accepted",
        data: {
          handoff_ref: handoffRef,
          status: "queued",
          conversation_mode: "handoff_wait",
          can_continue_dialogue: true,
        },
        correlation_ref: corr,
      };
    }

    case "get_handoff_status":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          handoff_ref: String(a.handoff_ref || "ho_sim_latest"),
          status: "queued",
          queue_position: 1,
        },
        correlation_ref: corr,
      };

    case "cancel_handoff":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          handoff_ref: String(a.handoff_ref || "ho_sim_latest"),
          status: "cancelled",
          conversation_mode: "active",
        },
        correlation_ref: corr,
      };

    case "list_bookings":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          bookings: [...state.proposals.values()]
            .filter((p) => p.bookingRef)
            .map((p) => ({ booking_ref: p.bookingRef, status: "matching" })),
        },
        correlation_ref: corr,
      };

    case "get_booking":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          booking_ref: String(a.booking_ref || "ord_sim_sample"),
          status: "matching",
          dispatch_status: "matching",
        },
        correlation_ref: corr,
      };

    case "get_operation_status":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          operation_ref: String(a.operation_ref || "op_sim_latest"),
          receipt_status: "succeeded",
        },
        correlation_ref: corr,
      };

    case "get_customer_case":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          case_ref: String(a.case_ref || "case_sim_sample"),
          status: "open",
        },
        correlation_ref: corr,
      };

    case "begin_identity_verification":
      return {
        tool: toolName,
        outcome: "needs_input",
        data: {
          challenge_ref: `chal_${randomUUID().slice(0, 8)}`,
          method: String(a.method || "sms_otp"),
          status: "challenge_sent",
        },
        correlation_ref: corr,
      };

    case "complete_identity_verification":
      return {
        tool: toolName,
        outcome: "ok",
        data: {
          verified: true,
          grant_ref: `grant_${randomUUID().slice(0, 8)}`,
        },
        correlation_ref: corr,
      };

    default:
      return {
        tool: toolName,
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        error_message: `Unsupported tool ${toolName}`,
        correlation_ref: corr,
      };
  }
}

export function handleVoiceApiSimRequest({ method, pathname, body, state }) {
  const normalizedMethod = String(method || "GET").toUpperCase();
  const out = dispatchVoiceApiSimRequest({
    normalizedMethod,
    pathname,
    body,
    state,
  });
  if (state && typeof state === "object") {
    if (!state.requestCounts) state.requestCounts = {};
    const key = `${normalizedMethod} ${normalizeRoutePattern(pathname)} ${out.status}`;
    state.requestCounts[key] = (state.requestCounts[key] || 0) + 1;
  }
  return out;
}

function dispatchVoiceApiSimRequest({ normalizedMethod, pathname, body, state }) {
  const payload = body && typeof body === "object" ? body : {};

  if (pathname === "/health" || pathname === "/healthz") {
    return { status: 200, body: { status: "ok", mode: "sip_llm_sim_gateway" } };
  }

  if (
    normalizedMethod === "POST" &&
    pathname === "/callcenter/voice/pbx/admissions"
  ) {
    const sessionId = randomUUID();
    const resourceScopeId = randomUUID();
    const callAuthorityToken = `auth_sim_${randomUUID().replace(/-/g, "")}`;
    const carrierLegId = `leg_${randomUUID().slice(0, 8)}`;
    const session = {
      sessionId,
      resourceScopeId,
      callAuthorityToken,
      carrierLegId,
      providerAccountId: payload.providerAccountId || "carrier-trunk",
      dnis: payload.dnis || "19000",
      providerCallId: payload.providerCallId || randomUUID(),
      createdAt: new Date().toISOString(),
    };
    state.sessions.set(sessionId, session);
    state.admissions.push(session);
    return {
      status: 200,
      body: {
        data: {
          sessionId,
          callAuthorityToken,
          epoch: 1,
          expiresIn: 3600,
          lineBindingId: `line_${randomUUID().slice(0, 8)}`,
          brandId: "brand_sim_tw",
          carrierLegId,
          lineCapability: buildCapabilityEnvelope({ sessionId, resourceScopeId }),
          recordingEligible: false,
        },
      },
    };
  }

  if (
    normalizedMethod === "POST" &&
    pathname === "/callcenter/voice/pbx/call-authority/verify"
  ) {
    const session = [...state.sessions.values()].find(
      (s) => s.callAuthorityToken === payload.token,
    );
    return {
      status: 200,
      body: {
        data: {
          claims: {
            principalId: "voice-media-worker",
            sessionId: session?.sessionId || randomUUID(),
            epoch: 1,
            scope: undefined,
          },
        },
      },
    };
  }

  if (
    normalizedMethod === "POST" &&
    pathname === "/callcenter/voice/capabilities"
  ) {
    const sessionId = payload.voiceSessionId || randomUUID();
    const resourceScopeId = payload.resourceScopeId || randomUUID();
    return {
      status: 200,
      body: {
        data: buildCapabilityEnvelope({ sessionId, resourceScopeId }),
      },
    };
  }

  if (
    normalizedMethod === "POST" &&
    pathname === "/callcenter/voice/pbx-carrier-recovery"
  ) {
    return {
      status: 200,
      body: {
        data: {
          candidates: [],
          nextHandoffId: null,
        },
      },
    };
  }

  const toolMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/tool-executions$/.exec(pathname);
  if (normalizedMethod === "POST" && toolMatch) {
    const sessionId = decodeURIComponent(toolMatch[1]);
    const toolName = String(payload.toolCall?.name || payload.tool || "");
    const args = payload.toolCall?.args ?? payload.args ?? {};
    const result = executeSimulatedTool({ toolName, args, sessionId, state });
    state.toolExecutions.push({
      sessionId,
      tool: toolName,
      args,
      outcome: result.outcome,
      providerCallId: payload.trustedContext?.providerCallId || null,
      providerResponseId: payload.trustedContext?.providerResponseId || null,
      at: new Date().toISOString(),
    });
    return { status: 200, body: { data: result } };
  }

  const readbackMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/confirmations\/([^/]+)\/readback-completed$/.exec(
      pathname,
    );
  if (normalizedMethod === "POST" && readbackMatch) {
    const sessionId = decodeURIComponent(readbackMatch[1]);
    const confirmationId = decodeURIComponent(readbackMatch[2]);
    const seq = state.readbacksCompleted.length + 1;
    state.readbacksCompleted.push({ sessionId, confirmationId, seq });
    return {
      status: 200,
      body: {
        data: {
          armed: true,
          confirmationId,
          playbackSequence: payload.playbackSequence || seq,
          playbackGeneration: payload.playbackGeneration || 1,
        },
      },
    };
  }

  const carrierRecoverySessionMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/pbx-carrier-recovery$/.exec(
      pathname,
    );
  if (normalizedMethod === "POST" && carrierRecoverySessionMatch) {
    return { status: 200, body: { data: { bound: true } } };
  }

  const handoffRecoveryMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/pbx-handoff-recovery$/.exec(
      pathname,
    );
  if (normalizedMethod === "POST" && handoffRecoveryMatch) {
    return { status: 200, body: { data: { binding: null } } };
  }

  const handoffReservationMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/pbx-handoff-reservation$/.exec(
      pathname,
    );
  if (normalizedMethod === "POST" && handoffReservationMatch) {
    return { status: 200, body: { data: { reservation: null } } };
  }

  const handoffCloseMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/pbx-handoff-carrier-close$/.exec(
      pathname,
    );
  if (normalizedMethod === "POST" && handoffCloseMatch) {
    return { status: 200, body: { data: { sessionClosed: true } } };
  }

  const sessionReadMatch = /^\/callcenter\/voice\/sessions\/([^/]+)$/.exec(
    pathname,
  );
  if (normalizedMethod === "GET" && sessionReadMatch) {
    const sessionId = decodeURIComponent(sessionReadMatch[1]);
    const s = state.sessions.get(sessionId);
    return {
      status: 200,
      body: {
        data: {
          session: {
            voiceSessionId: sessionId,
            resourceScopeId: s?.resourceScopeId || randomUUID(),
            providerAccountId: s?.providerAccountId || "carrier-trunk",
            routeProfileVersion: 1,
            leaseEpoch: 1,
            sessionVersion: 1,
            inputEpoch: 1,
            controlOwner: "ai",
            dialogState: "active",
            mediaState: "connected",
            pendingInput: false,
            lastAppliedControlSequence: 0,
          },
        },
      },
    };
  }

  if (pathname.startsWith("/callcenter/voice/")) {
    return { status: 200, body: { data: { ok: true } } };
  }

  return { status: 404, body: { message: "sim_api_not_found" } };
}

export async function startVoiceApiSimGateway() {
  const state = createVoiceApiSimState();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody = {};
      if (rawBody.trim()) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = {};
        }
      }
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const out = handleVoiceApiSimRequest({
        method: req.method,
        pathname: urlObj.pathname,
        body: parsedBody,
        state,
      });
      res.statusCode = out.status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(out.body));
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    state,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
