import { localizeDriverText } from "@/lib/locale-presentation";
import { driverMessage } from "@/lib/locale-presentation";
import { Alert } from "react-native";

interface ConfirmDangerActionOptions {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
}

export function confirmDangerAction({
  title,
  message,
  confirmLabel,
  cancelLabel = driverMessage("m0839"),
  onConfirm,
}: ConfirmDangerActionOptions) {
  Alert.alert(localizeDriverText(title), localizeDriverText(message), [
    {
      text: cancelLabel,
      style: "cancel",
    },
    {
      text: confirmLabel,
      style: "destructive",
      onPress: onConfirm,
    },
  ]);
}
