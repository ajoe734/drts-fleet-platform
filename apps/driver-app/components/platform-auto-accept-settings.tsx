import { StyleSheet, Switch, Text, View } from "react-native";
import type { DriverLocale } from "@/lib/driver-locale";
import { Tokens } from "@/components/ui/tokens";

export function ownedRadiusHint(locale: DriverLocale) {
  return locale === "en"
    ? "Leave blank for 5 km. The maximum is 200 km. This applies to DRTS matching only."
    : "自營派單留白預設為 5 公里，最多 200 公里。外部平台依各自規則派單。";
}

interface SwitchRowProps {
  testID?: string;
  label: string;
  description?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}

export function SwitchRow({
  testID,
  label,
  description,
  value,
  onValueChange,
  disabled = false,
}: SwitchRowProps) {
  return (
    <View style={styles.switchRow}>
      <View style={styles.switchTextBlock}>
        <Text style={styles.switchLabel}>{label}</Text>
        {description ? (
          <Text style={styles.switchDescription}>{description}</Text>
        ) : null}
      </View>
      <Switch
        testID={testID}
        accessibilityLabel={label}
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
      />
    </View>
  );
}

export function PlatformAutoAcceptSettings({
  locale,
  allowed,
  ...control
}: Pick<SwitchRowProps, "value" | "onValueChange" | "disabled"> & {
  locale: DriverLocale;
  allowed: boolean;
}) {
  if (!allowed) return null;
  return (
    <>
      <View style={styles.switchDivider} />
      <SwitchRow
        {...control}
        testID="auto-accept-owned"
        label={
          locale === "en"
            ? "Auto-accept DRTS instant rides"
            : "自動接受 DRTS 自營即時單"
        }
        description={
          locale === "en"
            ? "Only while online and available within your radius. Confirm reservations and manual assignments yourself."
            : "僅在線、可接單且在接單範圍內時生效。預約單與人工指派仍須手動確認。"
        }
      />
    </>
  );
}

const styles = StyleSheet.create({
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: Tokens.spacing.sm,
  },
  switchTextBlock: { flex: 1, marginRight: Tokens.spacing.md },
  switchLabel: {
    ...Tokens.type.label,
    color: Tokens.colors.textStrong,
    fontWeight: "600",
  },
  switchDescription: {
    ...Tokens.type.micro,
    color: Tokens.colors.textMuted,
    marginTop: 2,
  },
  switchDivider: {
    height: 1,
    backgroundColor: Tokens.colors.border,
  },
});
