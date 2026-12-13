import type { VoiceQueryExecutor } from "./voice-booking.repository";

export async function readVoiceRecordingContext(
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
) {
  const sessionResult = await tx.query<{
    call_id: string;
    brand_id: string;
    bound_order_id: string | null;
    resource_type?: string | null;
    resource_ref?: string | null;
  }>(
    `SELECT s.call_id, scope.brand_id, i.bound_order_id, l.resource_type, l.resource_ref
     FROM voice.session s
     JOIN voice.resource_scope scope ON scope.scope_id = s.resource_scope_id
     LEFT JOIN voice.intent i ON i.voice_session_id = s.voice_session_id
       AND i.action = 'create_owned_order'
     LEFT JOIN voice.call_resource_link l ON l.voice_session_id = s.voice_session_id
     WHERE s.voice_session_id = $1
     ORDER BY i.created_at ASC NULLS LAST, l.created_at ASC NULLS LAST`,
    [voiceSessionId],
  );
  const first = sessionResult.rows[0];
  if (!first) return null;

  const seenResourceKeys = new Set<string>();
  const linkedResources: Array<{ resourceType: string; resourceRef: string }> =
    [];
  const seenOrders = new Set<string>();
  for (const row of sessionResult.rows) {
    if (row.bound_order_id) {
      seenOrders.add(row.bound_order_id);
    }
    if (row.resource_type && row.resource_ref) {
      const resourceKey = `${row.resource_type}:${row.resource_ref}`;
      if (!seenResourceKeys.has(resourceKey)) {
        seenResourceKeys.add(resourceKey);
        linkedResources.push({
          resourceType: row.resource_type,
          resourceRef: row.resource_ref,
        });
      }
      if (row.resource_type === "order") {
        seenOrders.add(row.resource_ref);
      }
    }
  }
  const linkedOrderIds = [...seenOrders];
  return {
    callId: first.call_id,
    brandId: first.brand_id,
    linkedOrderId: linkedOrderIds[0] ?? null,
    linkedOrderIds,
    linkedResources,
  };
}

export async function readFinalizedCallRecording(
  tx: VoiceQueryExecutor,
  callId: string,
) {
  const result = await tx.query<{ record: Record<string, unknown> }>(
    "SELECT record FROM crm.phase1_call_sessions WHERE call_id = $1",
    [callId],
  );
  const record = result.rows[0]?.record;
  return record?.recordingState === "bound" &&
    typeof record.recordingId === "string" &&
    typeof record.recordingEvidenceRef === "string"
    ? {
        recordingId: record.recordingId,
        recordingEvidenceRef: record.recordingEvidenceRef,
      }
    : null;
}
