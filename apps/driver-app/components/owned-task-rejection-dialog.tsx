import { localizeDriverText } from "@/lib/locale-presentation";
import { driverMessage } from "@/lib/locale-presentation";
import { useDriverLocale } from "@/lib/driver-locale-context";
import { useEffect, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  Btn,
  Card,
  Field,
  Input,
  driverCanvasTheme,
} from "./canvas-primitives";

export function OwnedTaskRejectionDialog({
  taskId,
  visible,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  taskId: string | null;
  visible: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (reasonNote?: string) => void;
}) {
  useDriverLocale();

  const [reasonNote, setReasonNote] = useState("");
  useEffect(() => setReasonNote(""), [taskId, visible]);
  if (!visible) return null;
  return (
    <Modal
      transparent
      animationType="fade"
      visible
      onRequestClose={() => {
        if (!busy) onCancel();
      }}
    >
      <KeyboardAvoidingView
        style={styles.overlay}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <View style={styles.dialog} accessibilityViewIsModal>
          <Card theme={driverCanvasTheme}>
            <Text style={styles.title} accessibilityRole="header">
              {driverMessage("m1147")}
            </Text>
            <Text style={styles.description}>{driverMessage("m1148")}</Text>
            <Field label={driverMessage("m1060")}>
              <Input
                theme={driverCanvasTheme}
                ph={driverMessage("m0267")}
                value={reasonNote}
                onChangeText={setReasonNote}
                editable={!busy}
              />
            </Field>
            {error ? (
              <Text style={styles.error} accessibilityRole="alert">
                {localizeDriverText(error)}
              </Text>
            ) : null}
            {busy ? (
              <Text style={styles.description}>{driverMessage("m1149")}</Text>
            ) : null}
            <View style={styles.actions}>
              <Btn
                theme={driverCanvasTheme}
                variant="secondary"
                onPress={onCancel}
                disabled={busy}
              >
                {driverMessage("m0929")}
              </Btn>
              <Btn
                theme={driverCanvasTheme}
                onPress={() => onConfirm(reasonNote.trim() || undefined)}
                disabled={busy}
              >
                {driverMessage("m1549")}
              </Btn>
            </View>
          </Card>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    padding: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.5)",
  },
  dialog: { width: "100%", maxWidth: 480 },
  title: { color: driverCanvasTheme.text, fontSize: 20, fontWeight: "700" },
  description: { color: driverCanvasTheme.textMuted, marginVertical: 12 },
  error: { color: driverCanvasTheme.danger, marginVertical: 12 },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: 12 },
});
