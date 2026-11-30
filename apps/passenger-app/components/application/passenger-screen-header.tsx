import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { PASSENGER_P5_COLORS as p5 } from "@drts/ui-tokens";

export function PassengerScreenHeader({
  title,
  onBack,
  backTestID,
  action,
}: {
  title?: string;
  onBack?: () => void;
  backTestID?: string;
  action?: { testID: string; label: string; onPress(): void | Promise<void> };
}) {
  return (
    <View style={styles.header}>
      <View style={styles.brandRow}>
        {onBack && (
          <Pressable
            testID={backTestID}
            accessibilityRole="button"
            accessibilityLabel="返回"
            onPress={onBack}
            style={styles.back}
          >
            <Text style={styles.backText}>‹</Text>
          </Pressable>
        )}
        <Text style={styles.brand}>智行叫車</Text>
        {action && (
          <Pressable
            testID={action.testID}
            accessibilityRole="button"
            onPress={action.onPress}
            style={styles.action}
          >
            <Text style={styles.brand}>{action.label}</Text>
          </Pressable>
        )}
      </View>
      {title && (
        <Text accessibilityRole="header" style={styles.title}>
          {title}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    backgroundColor: p5.brandDark,
    paddingHorizontal: 18,
    paddingBottom: 16,
  },
  brandRow: { minHeight: 44, flexDirection: "row", alignItems: "center" },
  brand: { color: p5.surface, fontSize: 13, fontWeight: "700" },
  action: {
    marginLeft: "auto",
    paddingHorizontal: 4,
    minHeight: 44,
    justifyContent: "center",
  },
  back: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: "center",
    marginLeft: -12,
  },
  backText: { color: p5.surface, fontSize: 30, textAlign: "center" },
  title: { color: p5.surface, fontSize: 20, fontWeight: "800" },
});
