import ts from "typescript";

const runbook = "docs/03-runbooks/";
export const inventoryFile =
  runbook + "voice-architecture-inventory-and-selective-refactoring.md";
export const dispositionFile =
  runbook + "voice-customer-service-cleanup-evidence.md";
export const manifestFile =
  runbook + "target-voice-customer-service-task-manifest.json";
const modules = "apps/api/src/modules/";
const api = modules + "voice-booking/";
export const controller = api + "voice-booking.controller.ts";
const domain = api + "voice-domain-tool-ports.ts";
const worker = "apps/voice-media-worker/src/";
const server = worker + "server.ts";
const dialogue = worker + "dialogue/";
const turns = dialogue + "call-turn-coordinator.ts";
const guard = dialogue + "reply-guard.ts";
const composition = dialogue + "dialogue-provider-composition.ts";
const bridge = worker + "providers/native-voice/shared-gate-bridge.ts";
const callcenter = modules + "callcenter/callcenter.service.ts";
const ui = "apps/ops-console-web/app/callcenter/page.tsx";

// Independent denominator. The third column is a current, positive source
// observation for review, never a claim about execution or old owner sign-off.
export const probes: Record<string, [string, string, string]> = {
  I01: ["B", domain, "voiceAgentToolCallSchema"],
  I02: [
    "C",
    "apps/api/src/common/llm-gateway/voice-dialogue-transport.ts",
    "VOICE_SPOKEN_REPLY_RULES",
  ],
  I03: ["D", guard, "containsProtectedVoiceContent"],
  I04: ["D", turns, "executeTools"],
  I05: ["C", controller, "VoiceCapabilityService"],
  I06: ["B", turns, "VoiceDialogueEngine"],
  I07: ["B", turns, "VoiceDialogueState"],
  I08: ["B", server, "VoiceCallTurnCoordinator"],
  I09: ["C", guard, "checkSpokenSurface"],
  I10: ["B", controller, "VoiceToolGatewayService"],
  I11: ["B", controller, "executeToolCall"],
  I12: ["B", api + "voice-session.service.ts", "DIALOG_STATE_TRANSITIONS"],
  I13: ["A＋B", turns, "VoiceDialoguePersistPort"],
  I14: ["B", domain, "createOrGetTaskIntent"],
  I15: ["B", controller, "VoiceBookingAuthorizationService"],
  I16: ["B", controller, "VoiceConfirmationService"],
  I17: ["B", domain, "upsertCallResourceLink"],
  I18: ["B", controller, "VoiceEvidenceService"],
  N01: ["B", server, "createRuntimeHostedNativeVoiceAccess"],
  N02: ["B", server, "composeNativeVoiceDuplexSessionFactory"],
  N03: [
    "B＋D",
    worker + "server/native-voice-route.ts",
    "suppressProviderAudioForReadback",
  ],
  N04: ["B", composition, "NativeAudioDuplexSession"],
  N05: ["B＋D", bridge, "buildProviderToolCatalog"],
  N06: ["B", composition, "OpenAiRealtimeDuplexSession"],
  N07: ["A＋B／E", composition, "GeminiLiveDuplexSession"],
  N08: ["A＋B", composition, "createHostedNativeVoiceTransportFactory"],
  N09: ["B", api + "voice-handoff-tool-ports.ts", "enqueueWaitingHandoff"],
  N10: ["B", server, "attachPbxHandoffWorker"],
  N11: ["A＋B", server, "createPbxGatewayFromEnv"],
  N12: ["A＋B", controller, "VoiceBookingController"],
  N13: ["A＋B", callcenter, "VoiceHandoffQueueService"],
  N14: ["A＋B", server, "createPbxRecordingContinuationSource"],
  N15: ["A＋B／E", server, "createVoiceRecordingAdapter"],
  N16: [
    "A＋B",
    "apps/api/src/common/auth/voice-capability.guard.ts",
    "VoiceCapabilityService",
  ],
  N17: ["A＋B", controller, "PassengerKnowledgeRetrievalService"],
  N18: ["A＋C／D", turns, "resolveReplyLanguage"],
  N19: ["A＋B", controller, "VoiceLocationService"],
  D01: ["B", controller, "VoiceDomainToolPorts"],
  D02: ["C／D", domain, "cancelOwnedOrder"],
  D03: [
    "A＋B",
    modules + "owned-mobility/owned-mobility.controller.ts",
    "cancelOwnedOrder",
  ],
  D04: ["B", controller, "VoiceBookingDraftService"],
  D05: ["A＋B", domain, "createVoiceOrder"],
  D06: ["A＋B", domain, "getOrderForRead"],
  D07: [
    "A＋B／E",
    modules + "multi-taxi/multi-taxi.controller.ts",
    "MultiTaxiService",
  ],
  D08: [
    "B",
    modules + "owned-mobility/owned-mobility.controller.ts",
    "updateTenantBooking",
  ],
  D09: ["A＋B", domain, "createComplaintCase"],
  D10: [
    "A＋B",
    modules + "callcenter/callcenter.controller.ts",
    "transferCallToComplaint",
  ],
  D11: ["A＋B／E", controller, "PaymentRefundService"],
  D12: ["A＋B", controller, "PassengerOtpService"],
  D13: ["A＋B", domain, "createCallbackDurable"],
  U01: ["B", ui, "AiAssistPanel"],
  U02: ["B", callcenter, "loadVoiceCallResources"],
  U03: ["B", ui, "voiceCallbackCopy"],
};

export function parseSource(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (
    (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
      .parseDiagnostics.length
  )
    throw new Error("invalid_source");
  return source;
}

type Row = { line: number; classification: string; valid: boolean };

function table(file: string, text: string, issues: string[]) {
  const original = file === inventoryFile;
  const rows = new Map<string, Row>();
  let section = 0;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.startsWith("## ")) section = Number(/^## (\d+)\./.exec(line)?.[1]);
    if (!(original ? [4, 5, 6].includes(section) : section === 2)) continue;
    if (!/^\s*\|\s*[A-Z]\d/.test(line)) continue;
    const cells = line
      .trim()
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    const [id, classification] = original ? cells[0]!.split(/\s+/) : cells;
    if (!id || !Object.hasOwn(probes, id) || rows.has(id)) {
      issues.push(file + ":" + (index + 1) + ":unexpected_or_duplicate");
      continue;
    }
    const uiRow = original && id.startsWith("U");
    // §2 uses both labels. Neither the label, Markdown decoration nor a
    // link destination counts towards the evidence or hides a pending value.
    const description = (cells[uiRow ? 2 : 3] ?? "")
      .replace(/<!--.*?-->/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .replace(/^\s*(?:(?:直接確認|核對結果)\s*[:：]\s*)+/, "")
      .trim();
    const valid =
      cells.length === (original && !uiRow ? 5 : 4) &&
      cells.every(Boolean) &&
      description.length >= 8 &&
      !/^(?:TODO|TBD|pending|unknown|unresolved|未解|[待未](?:確認|處置|處理|完成|核對)|尚[未待])/i.test(
        description,
      ) &&
      (original ||
        /^VCS-[A-Z0-9-]+-001(?:、VCS-[A-Z0-9-]+-001)*$/.test(cells[2]!));
    rows.set(id, {
      line: index + 1,
      classification: classification ?? "",
      valid,
    });
  }
  return rows;
}

export function auditInventory(files: ReadonlyMap<string, string>) {
  const issues: string[] = [];
  const inventory = table(
    inventoryFile,
    files.get(inventoryFile) ?? "",
    issues,
  );
  const evidence = table(
    dispositionFile,
    files.get(dispositionFile) ?? "",
    issues,
  );
  const refs = new Set<string>();
  const manifest = JSON.parse(files.get(manifestFile) ?? '{"tasks":[]}') as {
    tasks: { inventory_refs: string[] }[];
  };
  for (const task of manifest.tasks) {
    if (!Array.isArray(task.inventory_refs))
      throw new Error("invalid_manifest");
    for (const id of task.inventory_refs) {
      if (!Object.hasOwn(probes, id)) issues.push("unknown_inventory_ref");
      refs.add(id);
    }
  }
  const identifiers = new Map<string, Map<string, number>>();
  function findSymbol(file: string, symbol: string) {
    const text = files.get(file);
    if (!text) return null;
    if (!identifiers.has(file)) {
      const source = parseSource(file, text);
      const lines = new Map<string, number>();
      function visit(node: ts.Node) {
        if (ts.isImportDeclaration(node)) return;
        if (ts.isIdentifier(node) && !lines.has(node.text))
          lines.set(
            node.text,
            source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          );
        ts.forEachChild(node, visit);
      }
      visit(source);
      identifiers.set(file, lines);
    }
    return identifiers.get(file)!.get(symbol) ?? null;
  }
  const rows = Object.entries(probes).map(
    ([id, [classification, file, symbol]]) => {
      const original = inventory.get(id);
      const disposition = evidence.get(id);
      const line = findSymbol(file, symbol);
      if (!original?.valid || original.classification !== classification)
        issues.push(id + ":inventory");
      if (!disposition?.valid || disposition.classification !== classification)
        issues.push(id + ":disposition");
      if (!refs.has(id)) issues.push(id + ":manifest");
      if (!line) issues.push(id + ":source");
      return {
        id,
        expectedClassification: classification,
        classification:
          original?.valid && original.classification === classification
            ? classification
            : null,
        disposition:
          disposition?.valid && disposition.classification === classification
            ? classification.split(/[＋／]/).map(
                (code) =>
                  ({
                    A: "reuse",
                    B: "refactor",
                    C: "replace",
                    D: "remove",
                    E: "requires_evidence",
                  })[code],
              )
            : null,
        inventoryLine: original?.line ?? null,
        dispositionLine: disposition?.line ?? null,
        manifestRef: refs.has(id),
        observation: { file, symbol, line },
      };
    },
  );
  return { rows, issues };
}
