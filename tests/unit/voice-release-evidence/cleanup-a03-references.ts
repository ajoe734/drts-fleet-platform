import ts from "typescript";
import {
  analyzeFactoryCallers,
  isTestPath,
} from "../voice-r03-tool-factory-cleanup-20261211/factory-callers";
import {
  controller,
  inventoryFile,
  manifestFile,
  parseSource,
} from "./cleanup-a03-inventory";

const compose = "tests/unit/voice-customer-service/compose.test.ts";
const redesign =
  "tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts";
const factories =
  "tests/unit/voice-r03-tool-factory-cleanup-20261211/factory-callers";
const callbackModule = "voice-r03-callback-recipient-20261210/callback-fixture";
const sourceFile = /\.[cm]?[jt]sx?$/i;
const actions = [
  "owner/verify",
  "dial-origin",
  "completion-prepare",
  "completion",
  "dial-failure",
  "drop",
  "drop-receipt",
  "callback-offer",
  "callback-consent",
  "takeover",
  "media-ack",
];
const prefix = "sessions/:sessionId/handoffs/:handoffId/";
const returnRoute = prefix + "return-to-ai";
const observerTest =
  "tests/d2/voice-customer-service/loopback-and-scenarios.test.mjs";
const faultTest = "tests/e2e/voice-audio/faults/fault-api-controls.test.mjs";
const audio = "tests/e2e/voice-audio/";
const seat = audio + "asterisk/isolated/api-seat.mjs";
const seatTest = audio + "scenario/api-seat.test.mjs";
const triggers = audio + "scenario/audio-triggers.mjs";
const execution = audio + "scenario/trigger-execution.test.mjs";

// Superset of compose.test.ts, VOICE-LLM-09 and the §3 flag search.
// Include relative/barrel imports and symbols even without a class declaration.
const patterns = {
  engine:
    /voice[_.-]?engine|legacy[_.-]?voice[_.-]|legacyVoice(?:Enabled|Fallback|Engine)|voice[_.-]?legacy[_.-]?(?:enabled|fallback)|intent[_.-]?routing[_.-]?enabled|classifier[_.-]?fallback/i,
  classifier:
    /intent[-_]?rout(?:ing|er)|passenger[-_]?input[-_]?rout(?:e|ing)|routePassengerInput|capability-registry|VoiceCapabilityRegistry|RoutedIntentResult|DEFAULT_PHASE1_CAPABILITY_CONFIG|POLICY_UNAVAILABLE_PROMPT|OFF_TOPIC_REDIRECT_PROMPT|passenger(?:Handoff|PolicyLookup|BoundStatus)|classifyIntent|parseBookingIntent|intent[-_]?classifier/i,
  policy:
    /voice-operation-policy|VoiceOperationPolicyService|mockActiveOrders|VoiceOperationCapability|VoiceCapabilityStatus|CapabilityRegistryConfig|DEFAULT_CAPABILITY_REGISTRY_CONFIG|OrderQueryPolicy(?:Request|Result)|MinimalDisclosedOrderInfo|ActiveOrderCheck(?:Request|Result)|MultiVehiclePolicy(?:Request|Result)|CancelEligibility(?:Request|Result)|ExecuteCancelCommand|CancelExecutionResult/i,
  catalog: /DRTS_REALTIME_TOOLS|VOICE_TOOL_CATALOG/i,
  language:
    /VoiceLanguageRouter?|LanguageSelectionSource|LanguageSwitchResult/i,
  handoff: /VoiceHandoffOnlyToolPorts/i,
  compat: /\brequestHandoff\b/i,
  route: /(?:\\?\/(?:\(\?:)?|["'`])handoffs\b/i,
};

type Location = { file: string; line: number; column: number };
type Reference = Location & { rule: string; kind: string };
const pbx =
  /^\/(?::handoffId|\{handoffId\}|\$\{(?:encodeURIComponent\()?(?:reservation\.)?handoffId\)?\})\/pbx-([\w-]+(?:\/verify)?)(?=["'`?#\s]|$)/;

function tokenAt(source: ts.SourceFile, offset: number) {
  let node: ts.Node = source;
  while (!ts.isToken(node)) {
    const child: ts.Node | undefined = node
      .getChildren(source)
      .find((c) => c.pos <= offset && offset < c.end);
    if (!child || ts.isJSDoc(child)) break;
    node = child;
  }
  return node;
}

// These are roles of individual literals. An executable statement next to
// one, including a new import in the very same test, is still a finding.
function guardLiteral(file: string, node: ts.Node) {
  if (!ts.isStringLiteralLike(node) && !ts.isRegularExpressionLiteral(node))
    return false;
  const parent = node.parent;
  if (
    file === "tests/unit/voice-release-evidence/cleanup-a03.test.ts" &&
    ts.isPropertyAssignment(parent) &&
    parent.initializer === node &&
    ts.isObjectLiteralExpression(parent.parent)
  ) {
    const declaration = parent.parent.parent;
    return (
      ts.isVariableDeclaration(declaration) &&
      declaration.name.getText() === "examples"
    );
  }
  if (file === compose || file === redesign) {
    if (
      ts.isCallExpression(parent) &&
      parent.expression.getText() === "path.join"
    ) {
      const assertion = ts.findAncestor(parent, ts.isExpressionStatement);
      return /^expect\(existsSync\(path\.join\((?:REPO_ROOT|WORKTREE_ROOT),["'][^"']+["'],?\),?\),?\)\.toBe\(false\);?$/.test(
        assertion?.getText().replace(/\s/g, "") ?? "",
      );
    }
    if (
      file === redesign &&
      ts.isPropertyAssignment(parent) &&
      ["label", "regex"].includes(parent.name.getText()) &&
      ts.isObjectLiteralExpression(parent.parent) &&
      ts.isArrayLiteralExpression(parent.parent.parent)
    ) {
      const declaration = parent.parent.parent.parent;
      return (
        ts.isVariableDeclaration(declaration) &&
        declaration.name.getText() === "forbiddenPatterns"
      );
    }
  }
  if (
    ts.isCallExpression(parent) &&
    parent.arguments[0] === node &&
    (file === compose ||
      file === "tests/unit/uv-exec-020.test.ts" ||
      file ===
        "tests/unit/audit-voice-application-wiring-20261003/trusted-turn-composition.test.ts")
  )
    return (
      /^(it|describe)$/.test(parent.expression.getText()) &&
      /does not reintroduce|replacing deleted|sends no /.test(node.text)
    );
  if (file === "tests/unit/voice-customer-service/auth.test.ts")
    return (
      ts.isVariableDeclaration(parent) &&
      parent.name.getText() === "legacyChallengeRef" &&
      node.text === "chal_legacy_voice_otp"
    );
  if (file === "tools/voice-d2-live-provider/static-inspector.mjs")
    return (
      ts.isRegularExpressionLiteral(node) &&
      ts.isArrayLiteralExpression(parent) &&
      ts.isVariableDeclaration(parent.parent) &&
      parent.parent.name.getText() === "legacyRouterPatterns"
    );
  if (file === factories + ".ts")
    return (
      ts.isCallExpression(parent) && parent.expression.getText() === "targets"
    );
  if (file === factories + ".test.ts")
    return (
      (ts.isVariableDeclaration(parent) &&
        ["name", "module"].includes(parent.name.getText())) ||
      (ts.isCallExpression(parent) &&
        parent.expression.getText() ===
          "expect(report.missingDefinitions).toContain")
    );
  return false;
}

// Only the callback harness returned by the fixture owns this zero-argument
// helper. Require its local const in the same block, never just a variable name.
function callbackReceiver(node: ts.Node) {
  const access = node.parent;
  if (
    !ts.isPropertyAccessExpression(access) ||
    access.name !== node ||
    !ts.isIdentifier(access.expression) ||
    !ts.isCallExpression(access.parent) ||
    access.parent.expression !== access ||
    access.parent.arguments.length
  )
    return false;
  const imported = node.getSourceFile().statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.endsWith("/" + callbackModule)
    )
      return false;
    const bindings = statement.importClause?.namedBindings;
    return (
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (item) =>
          !item.propertyName && item.name.text === "createCallbackFixture",
      )
    );
  });
  if (!imported) return false;
  const receiver = access.expression.text;
  const block = ts.findAncestor(access, ts.isBlock);
  return block?.statements.some(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.end <= access.pos &&
      statement.declarationList.flags & ts.NodeFlags.Const &&
      statement.declarationList.declarations.some(
        ({ name, type, initializer }) =>
          ts.isIdentifier(name) &&
          name.text === receiver &&
          !type &&
          initializer &&
          ts.isAwaitExpression(initializer) &&
          ts.isCallExpression(initializer.expression) &&
          initializer.expression.expression.getText() ===
            "createCallbackFixture",
      ),
  );
}

// I11 retires the generic SDK/controller alias. Preserve the specific
// request_handoff tool and the callback fixture, including their definitions.
function retainedHandoff(file: string, node: ts.Node) {
  const parent = node.parent;
  const api = "apps/api/src/modules/voice-booking/";
  if (file === api + "voice-handoff-tool-ports.ts") {
    if (
      ts.isFunctionDeclaration(parent) &&
      parent.name === node &&
      ts.isSourceFile(parent.parent) &&
      !(ts.getCombinedModifierFlags(parent) & ts.ModifierFlags.Export)
    )
      return "handoff_port";
    if (ts.isCallExpression(parent) && parent.expression === node) {
      const method = ts.findAncestor(parent, ts.isMethodDeclaration);
      if (
        method?.name.getText() === "executeHandoffTool" &&
        ts.isClassDeclaration(method.parent) &&
        method.parent.name?.text === "VoiceHandoffToolPorts"
      )
        return "handoff_port";
    }
  }
  if (
    file === api + "voice-customer-service-ports.ts" &&
    ts.isMethodSignature(parent) &&
    parent.name === node &&
    ts.isInterfaceDeclaration(parent.parent) &&
    parent.parent.name.text === "VoiceHandoffCoordinationPort"
  )
    return "handoff_port";
  if (!isTestPath(file)) return;
  if (
    file === "tests/unit/" + callbackModule + ".ts" &&
    (ts.isFunctionDeclaration(parent) ||
      ts.isShorthandPropertyAssignment(parent)) &&
    parent.name === node &&
    ts.findAncestor(parent.parent, ts.isFunctionDeclaration)?.name?.text ===
      "createCallbackFixture"
  )
    return "callback_fixture";
  if (callbackReceiver(node)) return "callback_fixture";
}

function testResource(file: string, node: ts.Node) {
  if (!ts.isStringLiteralLike(node) || node.text !== "handoffs") return false;
  const parent = node.parent;
  if (ts.isBinaryExpression(parent) && parent.right === node) {
    if (parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken)
      return ts.isIdentifier(parent.left) && parent.left.text === "resource";
    const pair = parent.parent;
    return (
      parent.operatorToken.kind ===
        ts.SyntaxKind.ExclamationEqualsEqualsToken &&
      parent.left.getText() === "seg[2]" &&
      ts.isBinaryExpression(pair) &&
      pair.left === parent &&
      pair.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
      pair.right.getText().replace(/\s/g, "") === "seg[3]!==handoffId"
    );
  }
  if (
    file !== faultTest ||
    !ts.isPropertyAssignment(parent) ||
    parent.initializer !== node ||
    parent.name.getText() !== "endpoint"
  )
    return false;
  const request = parent.parent.parent;
  return (
    ts.isPropertyAssignment(request) &&
    request.name.getText() === "request" &&
    ts.isPropertyAssignment(request.parent.parent) &&
    request.parent.parent.name.getText() === '"an endpoint that runs no tool"'
  );
}

// File-based routing can create an endpoint without a path literal in POST.
function fileRouteKind(file: string) {
  if (!sourceFile.test(file)) return;
  const segments = file
    .replace(sourceFile, "")
    .replace(/\/(?:route|index)$/, "")
    .split("/");
  const index = segments.findIndex(
    (part, i) => part === "handoffs" && segments[i - 2] === "sessions",
  );
  if (index < 0) return;
  const rest = segments.slice(index + 1).join("/");
  return actions.some((action) => rest === "[handoffId]/pbx-" + action)
    ? "pbx_child"
    : "retired_path";
}

// Only the template values in the rejection table are negative controls.
// Report a changed expectation or any additional use of the loop variable.
function rejectedByObserver(node: ts.Node) {
  if (!ts.isTemplateTail(node) || !ts.isTemplateSpan(node.parent)) return false;
  const literal = node.parent.parent;
  if (
    !ts.isTemplateExpression(literal) ||
    literal.head.text !== "" ||
    literal.templateSpans.length !== 1 ||
    node.parent.expression.getText() !== "session" ||
    !ts.isArrayLiteralExpression(literal.parent)
  )
    return false;
  const loop = literal.parent.parent;
  if (
    !ts.isForOfStatement(loop) ||
    loop.expression !== literal.parent ||
    loop.initializer.getText() !== "const invalid" ||
    !ts.isBlock(loop.parent) ||
    !ts.isBlock(loop.statement) ||
    loop.statement.statements.length !== 1
  )
    return false;
  const assertion = loop.statement.statements[0]?.getText() ?? "";
  return (
    /^assert\.deepEqual\(\s*classifyVoiceApiEndpoint\("POST",\s*invalid\),\s*other,\s*invalid,?\s*\);$/.test(
      assertion,
    ) &&
    loop.parent.statements.some(
      (s) =>
        s.end < loop.getStart() &&
        s.getText() === 'const other = { kind: "other", session_id: null };',
    )
  );
}

function isReturnRoute(file: string, node: ts.Node) {
  if (
    file === controller &&
    ts.isStringLiteralLike(node) &&
    node.text === returnRoute
  ) {
    const call = node.parent;
    return (
      ts.isCallExpression(call) &&
      ts.isDecorator(call.parent) &&
      ts.isMethodDeclaration(call.parent.parent) &&
      call.parent.parent.name.getText() === "returnHandoffToAi" &&
      call.expression.getText() === "Post" &&
      call.arguments.length === 1
    );
  }
  if (
    file === "tests/security/iam-route-inventory.test.ts" &&
    ts.isStringLiteral(node)
  )
    return (
      ts.isPropertyAssignment(node.parent) &&
      node.parent.name === node &&
      node.text === "POST " + returnRoute &&
      node.parent.initializer.getText() === '"management"'
    );
  if (
    file === "apps/api/tests/unit/voice-worker-route-auth.test.ts" &&
    ts.isStringLiteral(node) &&
    node.text === returnRoute
  ) {
    const statement = ts.findAncestor(node, ts.isExpressionStatement);
    return /^expect\(management\)\.toContainEqual\(\s*expect\.objectContaining\(\{\s*name:\s*"returnHandoffToAi",\s*method:\s*"POST",\s*path:\s*"[^"]+",?\s*\}\),?\s*\);$/.test(
      statement?.getText() ?? "",
    );
  }
  if (!file.startsWith("tests/e2e/voice-audio/full-scenarios/")) return false;
  if (ts.isRegularExpressionLiteral(node))
    return (
      node.getText() ===
        String.raw`/^\/callcenter\/voice\/sessions\/([^/]+)\/handoffs\/([^/]+)\/return-to-ai$/` &&
      ts.isPropertyAccessExpression(node.parent) &&
      node.parent.name.text === "exec" &&
      ts.isCallExpression(node.parent.parent) &&
      node.parent.parent.arguments.length === 1 &&
      node.parent.parent.arguments[0]?.getText() === "pathname"
    );
  // The controller harness uses /api and the HTTP harnesses use baseUrl.
  // Match the entire initializer, including both IDs, never just the suffix.
  if (
    !ts.isTemplateMiddle(node) ||
    node.text !== "/handoffs/" ||
    !ts.isTemplateSpan(node.parent)
  )
    return false;
  const url = node.parent.parent;
  if (!ts.isTemplateExpression(url) || !ts.isVariableDeclaration(url.parent))
    return false;
  const session = url.templateSpans.at(-2);
  const handoff = url.templateSpans.at(-1);
  if (session !== node.parent || handoff?.literal.text !== "/return-to-ai")
    return false;
  const sessionId = session.expression.getText();
  const handoffId = handoff.expression.getText();
  if (url.templateSpans.length === 2)
    return (
      url.head.text === "/api/callcenter/voice/sessions/" &&
      (sessionId === "encodeURIComponent(targetSessionId)" ||
        sessionId === "encodeURIComponent(session.voiceSessionId)") &&
      handoffId === "encodeURIComponent(targetHandoffId)"
    );
  const base = url.templateSpans[0];
  return (
    url.templateSpans.length === 3 &&
    url.head.text === "" &&
    base?.expression.getText() === "baseUrl" &&
    base.literal.text === "/callcenter/voice/sessions/" &&
    sessionId === "encodeURIComponent(session.voiceSessionId)" &&
    handoffId === "encodeURIComponent(handoffRef)"
  );
}

// Only an unexported, single const can introduce these local fixtures.
function constScope(value: ts.Node, name: string) {
  const declaration = value.parent;
  if (
    !ts.isVariableDeclaration(declaration) ||
    declaration.initializer !== value ||
    declaration.name.getText() !== name ||
    !ts.isVariableDeclarationList(declaration.parent)
  )
    return;
  const list = declaration.parent;
  if (
    (list.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const &&
    list.declarations.length === 1 &&
    ts.isVariableStatement(list.parent) &&
    !list.parent.modifiers
  )
    return list.parent.parent;
}

// Check every option, including duplicate keys and computed overrides. Do not
// discard spaces inside literals or accept arbitrary expressions in the body.
function matchesFields(
  value: ts.Expression,
  fields: { [key: string]: string | ((node: ts.Expression) => boolean) },
) {
  if (!ts.isObjectLiteralExpression(value)) return false;
  const remaining = new Map(Object.entries(fields));
  for (const prop of value.properties) {
    if (!ts.isPropertyAssignment(prop)) return false;
    const key = prop.name.getText();
    const expected = remaining.get(key);
    if (expected === undefined) return false;
    if (
      typeof expected === "function"
        ? !expected(prop.initializer)
        : prop.initializer.getText() !== expected
    )
      return false;
    remaining.delete(key);
  }
  return remaining.size === 0;
}

// The probe supplies api and gate. The remaining names in the request come
// from signal's parameters or globals, never from the probe's caller.
const signalInputs = new Set([
  "session",
  "handoff",
  "capability",
  "fetch",
  "encodeURIComponent",
  "AbortSignal",
  "JSON",
]);
const ackInputs = new Set(["api", "gate", ...signalInputs]);

// Follow the target of a write, not keys or default values read from it.
// Both a declaration and a destructuring assignment can replace an input.
function targetsAckInput(target: ts.Node): boolean {
  if (ts.isIdentifier(target)) return ackInputs.has(target.text);
  if (ts.isBindingElement(target) || ts.isShorthandPropertyAssignment(target))
    return targetsAckInput(target.name);
  if (ts.isPropertyAssignment(target))
    return targetsAckInput(target.initializer);
  if (ts.isBinaryExpression(target)) return targetsAckInput(target.left);
  if (
    ts.isPropertyAccessExpression(target) ||
    ts.isElementAccessExpression(target)
  )
    return targetsAckInput(target.expression);
  return !!ts.forEachChild(target, targetsAckInput);
}

function changesAckInput(node: ts.Node, nested = false): boolean {
  // A helper's locals don't shadow the POST, but it can write a captured input.
  if (
    !nested &&
    (ts.isVariableDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node)) &&
    node.name &&
    targetsAckInput(node.name)
  )
    return true;
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    targetsAckInput(node.left)
  )
    return true;
  if (
    (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
    !ts.isVariableDeclarationList(node.initializer) &&
    targetsAckInput(node.initializer)
  )
    return true;
  if (ts.isDeleteExpression(node) && targetsAckInput(node.expression))
    return true;
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken) &&
    targetsAckInput(node.operand)
  )
    return true;
  const inner = nested || ts.isFunctionLike(node);
  return !!ts.forEachChild(node, (child) => changesAckInput(child, inner));
}

function seatProbeBindings(signal: ts.FunctionDeclaration) {
  const block = signal.parent;
  const probe = block.parent;
  if (
    !ts.isBlock(block) ||
    !ts.isFunctionDeclaration(probe) ||
    probe.name?.text !== "createSeatProbe" ||
    probe.asteriskToken ||
    ts.getCombinedModifierFlags(probe) !== ts.ModifierFlags.Export ||
    !ts.isSourceFile(probe.parent) ||
    probe.parameters.length !== 1
  )
    return false;
  const parameter = probe.parameters[0]!;
  if (
    parameter.initializer ||
    parameter.dotDotDotToken ||
    !ts.isObjectBindingPattern(parameter.name)
  )
    return false;
  // run.mjs supplies these as plain fields. No aliases, rest, computed
  // properties or initializers, including on the other probe inputs.
  const names = new Set<string>();
  for (const field of parameter.name.elements) {
    if (
      !ts.isIdentifier(field.name) ||
      field.propertyName ||
      field.initializer ||
      field.dotDotDotToken ||
      signalInputs.has(field.name.text) ||
      names.has(field.name.text)
    )
      return false;
    names.add(field.name.text);
  }
  // Probe initialization can continue after the signal declaration. Inspect
  // both bodies, omitting only the separately verified parameter lists.
  return (
    names.has("api") &&
    names.has("gate") &&
    !block.statements.some((statement) =>
      changesAckInput(statement === signal ? signal.body! : statement),
    )
  );
}

function isolatedMediaAck(file: string, node: ts.Node) {
  if (file === seatTest)
    return (
      ts.isStringLiteral(node) &&
      node.text ===
        "/api/callcenter/voice/sessions/session/handoffs/handoff/pbx-media-ack" &&
      constScope(node, "ACK_PATH") === node.getSourceFile()
    );
  if (ts.isRegularExpressionLiteral(node))
    return (
      node.getText() ===
        String.raw`/^\/api\/callcenter\/voice\/sessions\/([^/]+)\/handoffs\/([^/]+)\/pbx-media-ack$/u` &&
      constScope(node, "MEDIA_ACK") === node.getSourceFile()
    );
  if (!ts.isTemplateMiddle(node) || !ts.isTemplateSpan(node.parent))
    return false;
  const url = node.parent.parent;
  const call = url.parent;
  if (
    !ts.isTemplateExpression(url) ||
    url.getText() !==
      "`${api}/api/callcenter/voice/sessions/${encodeURIComponent(session)}/handoffs/${encodeURIComponent(handoff)}/pbx-media-ack`" ||
    !ts.isCallExpression(call) ||
    call.questionDotToken ||
    call.expression.getText() !== "fetch" ||
    call.arguments[0] !== url ||
    call.arguments.length !== 2 ||
    !ts.isAwaitExpression(call.parent)
  )
    return false;
  const scope = constScope(call.parent, "response");
  if (!scope || !ts.isBlock(scope)) return false;
  const signal = scope.parent;
  if (
    !ts.isFunctionDeclaration(signal) ||
    signal.name?.text !== "signal" ||
    signal.asteriskToken ||
    !(ts.getCombinedModifierFlags(signal) & ts.ModifierFlags.Async) ||
    signal.parameters.length !== 2 ||
    signal.parameters[0]?.getText() !== "name" ||
    signal.parameters[1]?.getText() !==
      "{ session, handoff, capability, live = true }" ||
    !seatProbeBindings(signal)
  )
    return false;
  return matchesFields(call.arguments[1]!, {
    method: '"POST"',
    headers: (headers) =>
      matchesFields(headers, {
        '"content-type"': '"application/json"',
        authorization: "gate.workload()",
        '"x-drts-voice-capability"': "`Bearer ${capability}`",
      }),
    signal: "AbortSignal.timeout(6000)",
    body: "JSON.stringify({ mediaAckVersion: 1 })",
  });
}

// Require the assertion directly in the test body. A nested assert.throws
// would give the same comparison the opposite meaning.
function expectedClipRoles(node: ts.StringLiteral) {
  const statement = ts.findAncestor(node, ts.isExpressionStatement);
  if (!statement || !ts.isBlock(statement.parent)) return false;
  const block = statement.parent;
  const callback = block.parent;
  if (!ts.isArrowFunction(callback)) return false;
  const declaredBefore = (text: string) =>
    block.statements.some(
      (s) =>
        s.end <= statement.pos &&
        ts.isVariableStatement(s) &&
        s.declarationList.getText() === text,
    );
  const test = callback.parent;
  const assertion = statement.expression;
  return (
    ts.isCallExpression(test) &&
    !test.questionDotToken &&
    test.expression.getText() === "test" &&
    test.arguments.length === 2 &&
    test.arguments[1] === callback &&
    ts.isExpressionStatement(test.parent) &&
    declaredBefore('const plan = await published.prepare("VA-H06")') &&
    declaredBefore("const result = await h.ends()") &&
    ts.isCallExpression(assertion) &&
    !assertion.questionDotToken &&
    assertion.expression.getText() === "assert.deepEqual" &&
    assertion.arguments.length === 2 &&
    assertion.arguments[0]?.getText() ===
      "result.commands.map(({ role }) => role)" &&
    assertion.arguments[1]?.getText() ===
      '["requestHandoff", "withdrawHandoff"].slice(0, clips)'
  );
}

// The role names a recording. Only the reviewed turn slots and the expected
// command roles in the positive assertion use this spelling as data.
function callerClipRole(file: string, node: ts.Node) {
  if (!ts.isStringLiteral(node) || node.text !== "requestHandoff") return false;
  if (file === execution) return expectedClipRoles(node);
  const call = node.parent;
  if (
    !ts.isCallExpression(call) ||
    call.questionDotToken ||
    call.arguments[0] !== node ||
    call.arguments[1]?.getText() !== "askForAgent()" ||
    !ts.isArrayLiteralExpression(call.parent)
  )
    return false;
  const turns = call.parent.parent;
  if (
    !ts.isPropertyAssignment(turns) ||
    turns.name.getText() !== "turns" ||
    !ts.isObjectLiteralExpression(turns.parent)
  )
    return false;
  const row = turns.parent.parent;
  if (
    !ts.isPropertyAssignment(row) ||
    !ts.isStringLiteral(row.name) ||
    !ts.isObjectLiteralExpression(row.parent) ||
    constScope(row.parent, "ROWS") !== node.getSourceFile()
  )
    return false;
  const slots = call.parent.elements;
  if (row.name.text === "VA-H09")
    return (
      slots.length === 2 &&
      slots[0]?.getText() === "...bookThenConfirm()" &&
      slots[1] === call &&
      call.expression.getText() === "onPrompt" &&
      call.arguments.length === 3 &&
      call.arguments[2]?.getText() === '["operation_accepted"]'
    );
  return (
    ["VA-H06", "VA-H07", "VA-H11"].includes(row.name.text) &&
    slots[0] === call &&
    call.expression.getText() === "first" &&
    call.arguments.length === 2
  );
}

function routeKind(file: string, node: ts.Node | undefined, after: string) {
  // A changed session or handoff must not fall through to generic PBX suffixes.
  if (file === seat || file === seatTest)
    return node && isolatedMediaAck(file, node)
      ? "isolated_media_ack"
      : "test_dependency";
  if (node && isReturnRoute(file, node)) return "return_to_ai";
  if (file === observerTest && node && rejectedByObserver(node))
    return "regression_guard";
  const action = pbx.exec(after)?.[1];
  if (action && actions.includes(action)) return "pbx_child";
  if (
    file === "apps/api/src/common/auth/auth.policy.ts" &&
    node &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression.getText().endsWith(".replace") &&
    (node.getText() === '"sessions/:sessionId/handoffs/:handoffId"' ||
      node.getText() === String.raw`/^sessions\/:sessionId\/handoffs\/[^/]+/`)
  )
    return "id_normalization";
  if (node && isTestPath(file)) {
    if (testResource(file, node)) return "test_resource";
    if (file === observerTest || file === faultTest) {
      const observed = /^\/h\/pbx-([\w-]+(?:\/verify)?)(?=["'`])/.exec(
        after,
      )?.[1];
      return observed && actions.includes(observed) ? "pbx_test" : undefined;
    }
    if (
      /^\/(?:h|handoff-1|handoff-protected)\/pbx-/.test(after) ||
      /^\/(?:\$\{(?:first\.handoffRef|id)\}|h-1)\/\$\{(?:action|operation)\}/.test(
        after,
      )
    )
      return "pbx_test";
    if (
      file ===
        "tests/e2e/voice-audio/sip-to-llm-sim/voice-api-sim-gateway.mjs" &&
      node.getText() === String.raw`/(\/handoffs\/)[^/]+/`
    )
      return "id_normalization";
  }
  if (
    node &&
    (node.getText() === '"/api/callcenter/handoffs"' ||
      (file === "apps/api/src/modules/callcenter/callcenter.controller.ts" &&
        node.parent.getText() === 'Get("handoffs")'))
  )
    return "callcenter_queue";
  return undefined;
}

// Inspect only the prefix of this occurrence. A key and a comment can both
// match on one line. A quoted hash is part of the value.
function inLineComment(before: string, javascript = false) {
  let quote = "";
  for (let i = 0; i < before.length; i++) {
    const char = before[i]!;
    if (quote) {
      if (quote === '"' && char === "\\") i++;
      else if (char === quote) quote = "";
    } else if (
      javascript
        ? before.startsWith("//", i)
        : char === "#" && (!i || /\s/.test(before[i - 1]!))
    ) {
      return true;
    } else if (char === '"' || char === "'" || (javascript && char === "`")) {
      quote = char;
    }
  }
  return false;
}

type Markdown = { headings: string[]; fence: string; language: string };

function advanceMarkdown(section: Markdown, line: string) {
  const [, fence, language] = /^ {0,3}(`{3,}|~{3,})\s*(\w*)/.exec(line) ?? [];
  if (section.fence) {
    if (fence?.startsWith(section.fence) && line.trim() === fence) {
      section.fence = "";
      section.language = "";
    }
  } else if (fence) {
    section.fence = fence;
    section.language = language?.toLowerCase() ?? "";
  } else {
    const level = /^ {0,3}(#{1,6})\s/.exec(line)?.[1]?.length;
    if (level) {
      section.headings.length = level - 1;
      section.headings.push(line);
    }
  }
}

// Bind retirement to this instruction. Removing a cache (or another
// endpoint) earlier in the sentence does not retire the following POST.
function retiredInstruction(before: string, after: string) {
  const clause = before.split(/[，。；,;|！？]/).at(-1)!;
  const instruction = clause
    .replace(
      /(?:\b(?:POST|PUT|PATCH|GET|DELETE|new|export)\s+)?[\w/:.{}$-]+$/i,
      "",
    )
    .replace(/[：:\s*`"']+$/, "");
  return (
    /歷史版本|\bhistorical\b|\bgrep\b/i.test(clause) ||
    /(?:移除|刪除|停用|禁止|不再|\bremoved?|\bretired?)\s*(?:使用|呼叫|執行|設定|的)?\s*舊?(?:入口|路由|指令|設定)?$/i.test(
      instruction,
    ) ||
    /^[\w.-]*[`*"'\s]*(?:(?:入口|路由|指令|設定)?已(?:移除|刪除|停用|廢止)|(?:was |is )?(?:removed|retired)\b)/i.test(
      after,
    )
  );
}

function documentKind(
  file: string,
  rule: string,
  before: string,
  after: string,
  section: Markdown,
) {
  const javascript = /^(?:[jt]sx?|javascript|typescript)$/.test(
    section.language,
  );
  if (section.fence && inLineComment(before, javascript)) return "comment";
  const dated = /-20\d{6}(?:-r\d+)?\.md$/i.test(file);
  const headings = section.headings.join(" ");
  const operating = /使用方式|使用說明|操作|部署|usage|deploy/i.test(headings);
  if (
    /歷史|已退役|已移除的?(?:入口|路由)|\b(?:retired|histor(?:y|ical))\b/i.test(
      headings,
    ) ||
    retiredInstruction(before, after)
  )
    return "historical_document";
  if (rule === "route") {
    const retained = routeKind(file, undefined, after);
    if (retained) return retained;
    if (/(?:^|\s|`)(?:\/api)?\/callcenter$/.test(before))
      return "callcenter_queue";
    if (/@Post\(\s*["'`][^"'`]*$/i.test(before)) {
      // I11 records the former decorator beside its replacement. The
      // cleanup table also quotes the PBX family with a literal wildcard.
      if (
        /^\/:handoffId\/pbx-\*/.test(after) ||
        (file === inventoryFile &&
          /^\|\s*I11 B\s*\|[^|]+\|\s*`@Post\("sessions\/:sessionId$/.test(
            before,
          ) &&
          /^"\)`[^|]+\|[^|]*移除/.test(after))
      )
        return "historical_document";
      return "document_dependency";
    }
  }
  // Dated audit and design snapshots also list the former HTTP contract.
  // Keep the distinction between a record and current usage instructions.
  if (
    dated &&
    !operating &&
    !section.fence &&
    ((rule === "route" && /\/(?:audit-|[^/]+-sd-)/i.test(file)) ||
      (rule === "factory" && after.startsWith("(...)")))
  )
    return "historical_document";
  if (
    (rule === "route" &&
      /\b(?:POST|PUT|PATCH|GET|DELETE)\s+[^\s`]*$/i.test(before)) ||
    (rule === "engine" &&
      (/^[\w.-]*["'`]*[ \t]*[:=]/.test(after) ||
        /\bname["']?\s*:\s*["']?$/i.test(before))) ||
    /^[\w$]*(?:\s*\??\.\s*[\w$]+)*\s*\(/.test(after) ||
    /\b(?:export|import|curl)\b[^;`]*$|\b(?:fetch|require|import)\s*\(\s*["'`][^"'`]*$/i.test(
      before,
    )
  )
    return "document_dependency";
  return dated || /舊|移除|已刪除|禁止|歷史/.test(before + after)
    ? "historical_document"
    : "document_reference";
}

function classify(
  file: string,
  source: ts.SourceFile | undefined,
  rule: string,
  offset: number,
  line: string,
  before: string,
  after: string,
  section: Markdown | undefined,
) {
  // TypeScript records active triple-slash directives as ranges inside
  // leading trivia. A lookalike after a statement is just a comment.
  if (
    source &&
    [
      source.referencedFiles,
      source.typeReferenceDirectives,
      source.libReferenceDirectives,
    ].some((ranges) =>
      ranges.some(({ pos, end }) => pos <= offset && offset < end),
    )
  )
    return isTestPath(file) ? "test_dependency" : "source_dependency";
  const node = source && tokenAt(source, offset);
  if (node) {
    // Trivia preceding a real token (including EOF), never // inside a URL.
    if (offset < node.getStart(source)) return "comment";
    if (guardLiteral(file, node))
      return file === "tests/unit/voice-customer-service/auth.test.ts"
        ? "otp_fixture"
        : "regression_guard";
    if (rule === "compat") {
      if (file === triggers || file === execution)
        return callerClipRole(file, node)
          ? "caller_clip_role"
          : "test_dependency";
      const retained = retainedHandoff(file, node);
      if (retained) return retained;
    }
    if (
      file === "tests/unit/voice-release-evidence/cleanup-a03-references.ts"
    ) {
      const parent = node.parent;
      if (
        ts.isRegularExpressionLiteral(node) &&
        ((ts.isPropertyAssignment(parent) &&
          parent.parent.parent.getText().startsWith("patterns = ")) ||
          (ts.isPropertyAccessExpression(parent) &&
            parent.name.text === "test"))
      )
        return "scan_pattern";
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTaggedTemplateExpression(parent)
      ) {
        const comparison = ts.isTaggedTemplateExpression(parent)
          ? parent.parent
          : parent;
        if (
          (ts.isBinaryExpression(comparison) &&
            (comparison.operatorToken.kind ===
              ts.SyntaxKind.EqualsEqualsEqualsToken ||
              comparison.operatorToken.kind ===
                ts.SyntaxKind.ExclamationEqualsEqualsToken)) ||
          (ts.isVariableDeclaration(parent) &&
            parent.name.getText() === "prefix")
        )
          return "scan_pattern";
      }
    }
  } else {
    const here = line.slice(before.length);
    if (
      rule === "route" &&
      file.startsWith("tools/development-orchestrator/") &&
      /^["']handoffs["']/.test(here) &&
      !/sessions|\/handoffs/.test(before)
    )
      return "task_metadata";
    if (section)
      return documentKind(
        file,
        rule,
        before,
        after.split("\n", 1)[0]!,
        section,
      );
    if (
      /(?:\.ya?ml|\.sh|\.py|\.toml|\.env[^/]*)$/i.test(file) &&
      inLineComment(before)
    )
      return "comment";
    if (
      (file === manifestFile ||
        /^tools\/task-dispatch\/manifests\/(?:unattended-voice-booking-20260906|voice-native-sip-gcp-20261130)\.json$/.test(
          file,
        )) &&
      ((/"apps\/(?:[\w.-]+\/)*$/.test(before) && /^[\w.-]+\/?"/.test(here)) ||
        (/盤點\s+$/.test(before) && /^mockActiveOrders、/.test(here)) ||
        /^intent-routing\/reply-guard\b/.test(here))
    )
      return "task_metadata";
    if (
      /^docs\/.*(?:continuation-20261216|verification-20261220)\.json$/.test(
        file,
      ) &&
      rule === "factory"
    )
      return "document_reference";
    if (
      file ===
        "tests/fixtures/voice-customer-service/component-fixture-slices.json" &&
      line.trim() ===
        '"artifact_output_root": "apps/voice-media-worker/src/dialogue/intent-routing/",'
    )
      return "task_metadata";
    if (
      [
        "tests/fixtures/voice-customer-service/cases-86.json",
        "tests/integration/voice-customer-service/w7-journey-geo/case-index.json",
      ].includes(file) &&
      rule === "policy" &&
      /(?:不使用|禁止以記憶體)\s+$/.test(before) &&
      /^mockActiveOrders\b/.test(here)
    )
      return "regression_guard";
  }
  if (rule === "route") {
    const kind = routeKind(file, node, after.replaceAll("\\/", "/"));
    if (kind) return kind;
  }
  if (isTestPath(file)) return "test_dependency";
  if (node) return "source_dependency";
  return "config_or_script";
}

const unresolvedKinds = new Set([
  "test_dependency",
  "source_dependency",
  "config_or_script",
  "retired_path",
  "document_dependency",
  "factory_definition",
  "factory_caller",
]);

function registrations(source: ts.SourceFile, issues: string[]) {
  const registered: { action: string; line: number }[] = [];
  for (const statement of source.statements) {
    if (
      !ts.isClassDeclaration(statement) ||
      statement.name?.text !== "VoiceBookingController" ||
      !ts.getDecorators(statement)?.some(({ expression }) => {
        if (
          !ts.isCallExpression(expression) ||
          expression.expression.getText() !== "Controller"
        )
          return false;
        const path = expression.arguments[0];
        return (
          path &&
          ts.isStringLiteralLike(path) &&
          path.text === "callcenter/voice"
        );
      })
    )
      continue;
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) || !member.body) continue;
      for (const decorator of ts.getDecorators(member) ?? []) {
        const call = decorator.expression;
        if (
          !ts.isCallExpression(call) ||
          !/^(Get|Post|Put|Patch|Delete|All)$/.test(call.expression.getText())
        )
          continue;
        const arg = call.arguments[0];
        if (!arg) continue;
        const paths = ts.isArrayLiteralExpression(arg) ? arg.elements : [arg];
        for (const path of paths) {
          // Do not interpret expressions or execute a candidate to resolve them.
          if (
            !ts.isStringLiteralLike(path) ||
            (patterns.route.test(path.text) &&
              !patterns.route.test(path.getText()))
          ) {
            issues.push(
              "unresolved_registration:" +
                (source.getLineAndCharacterOfPosition(path.getStart()).line +
                  1),
            );
          }
        }
        if (
          call.expression.getText() !== "Post" ||
          !ts.isStringLiteralLike(arg)
        )
          continue;
        const action = actions.find(
          (name) => arg.text === prefix + "pbx-" + name,
        );
        if (action)
          registered.push({
            action,
            line: source.getLineAndCharacterOfPosition(arg.getStart()).line + 1,
          });
      }
    }
  }
  return registered;
}

export function auditReferences(
  files: ReadonlyMap<string, string>,
  assets: readonly string[] = [],
) {
  const references: Reference[] = [];
  const issues: string[] = [];
  const sources = new Map([...files].filter(([file]) => sourceFile.test(file)));
  const roots = [
    "apps/api/src/",
    "apps/voice-media-worker/src/",
    "packages/contracts/src/",
    "apps/ops-console-web/app/",
    "apps/ops-console-web/components/",
    "apps/ops-console-web/lib/",
    "tests/",
  ].map((root) => {
    const count = [...sources.keys()].filter(
      (file) => file.startsWith(root) && sources.get(file)!.trim(),
    ).length;
    if (!count) issues.push("empty_source_root:" + root);
    return { root, count };
  });
  if (!files.has("tsconfig.json")) issues.push("missing_tsconfig");
  const tsconfig = JSON.parse(files.get("tsconfig.json") ?? "{}");
  const retired = analyzeFactoryCallers(
    sources,
    undefined,
    tsconfig.compilerOptions?.paths,
  ).filter((row) => row.name !== "createVoiceStatePersistencePort");
  const names = new Set<string>();
  for (const row of retired) {
    names.add(row.name);
    if (
      row.definitionFile.endsWith("-tools.ts") ||
      row.definitionFile.endsWith("identity-tool-ports.ts")
    )
      names.add(row.definitionFile.split("/").at(-1)!.slice(0, -3));
    if (row.definitionLine !== null)
      references.push({
        file: row.definitionFile,
        line: row.definitionLine,
        column: 1,
        rule: "factory",
        kind: "factory_definition",
      });
    for (const site of [
      ...row.formalCallSites,
      ...row.formalIndirectReferences,
      ...row.testCallSites,
      ...row.testIndirectReferences,
    ])
      references.push({
        ...site,
        column: 1,
        rule: "factory",
        kind: "factory_caller",
      });
  }
  const rules = Object.entries({
    ...patterns,
    factory: new RegExp([...names].join("|"), "i"),
  });
  const all = new RegExp(
    rules.map(([, pattern]) => pattern.source).join("|"),
    "ig",
  );
  const pbxRegistrations = registrations(
    parseSource(controller, files.get(controller) ?? ""),
    issues,
  );
  for (const action of actions)
    if (pbxRegistrations.filter((r) => r.action === action).length !== 1)
      issues.push("pbx_registration:" + action);
  for (const file of [...files.keys(), ...assets]) {
    for (const [rule, pattern] of rules) {
      if (!pattern.test(file)) continue;
      const kind = rule === "route" ? fileRouteKind(file) : "retired_path";
      if (kind) references.push({ file, line: 0, column: 0, kind, rule });
    }
  }
  for (const [file, text] of files) {
    let source: ts.SourceFile | undefined;
    const section: Markdown | undefined = /\.mdx?$/i.test(file)
      ? { headings: [], fence: "", language: "" }
      : undefined;
    let line = 1;
    let start = 0;
    for (const match of text.matchAll(all)) {
      const offset = match.index!;
      const rule = rules.find(([, pattern]) => pattern.test(match[0]))![0];

      if (sourceFile.test(file)) source ??= parseSource(file, text);
      while (true) {
        const newline = text.indexOf("\n", start);
        if (newline < 0 || newline >= offset) break;
        if (section) advanceMarkdown(section, text.slice(start, newline));
        start = newline + 1;
        line++;
      }
      const end = text.indexOf("\n", offset);
      const current = text.slice(start, end < 0 ? undefined : end);
      const kind = classify(
        file,
        source,
        rule,
        offset,
        current,
        text.slice(start, offset),
        text.slice(offset + match[0].length, offset + match[0].length + 180),
        section,
      );
      references.push({ file, line, column: offset - start + 1, rule, kind });
    }
  }
  const unresolved = references.filter((r) => unresolvedKinds.has(r.kind));
  return {
    roots,
    references,
    unresolved,
    issues,
    pbxRegistrations,
    retiredFactories: retired.length,
  };
}
