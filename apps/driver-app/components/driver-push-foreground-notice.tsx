import type { ReactNode } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
} from "react-native-safe-area-context";

import { Banner, Btn, driverCanvasTheme } from "@/components/canvas-primitives";
import { useDriverLocale } from "@/lib/driver-locale-context";
import type { DriverPushNotice } from "@/lib/driver-push-foreground";
import { driverMessage } from "@/lib/locale-presentation";

const TONES = { critical: "danger", warning: "warn", info: "info" } as const;

/**
 * Shows an urgent push above the current screen (`children`). The screen moves
 * down instead of being covered, so all of its controls stay usable.
 */
export function DriverPushForegroundNotice({
  notice,
  children,
}: {
  notice: DriverPushNotice | null;
  children: ReactNode;
}) {
  useDriverLocale();
  const insets = useSafeAreaInsets();

  return (
    <>
      {notice ? (
        <View
          testID="driver-push-foreground-notice"
          accessibilityRole="alert"
          accessibilityLiveRegion="assertive"
          style={[styles.notice, { paddingTop: Math.max(insets.top, 8) }]}
        >
          <Banner
            theme={driverCanvasTheme}
            tone={TONES[notice.severity]}
            title={notice.title}
            body={
              <>
                <Text style={styles.body}>{notice.body}</Text>
                <View style={styles.actions}>
                  <Btn
                    theme={driverCanvasTheme}
                    size="md"
                    style={styles.action}
                    onPress={notice.view}
                  >
                    {driverMessage("m0993")}
                  </Btn>
                  <Btn
                    theme={driverCanvasTheme}
                    variant="ghost"
                    size="md"
                    style={styles.action}
                    onPress={notice.close}
                  >
                    {driverMessage("m1665")}
                  </Btn>
                </View>
              </>
            }
          />
        </View>
      ) : null}
      {/* Screens find the keyboard by their place in this area, so once the
          notice moves the area down, the area itself must clear the keyboard. */}
      <KeyboardAvoidingView
        style={styles.screen}
        behavior="padding"
        enabled={notice !== null && Platform.OS === "ios"}
      >
        {/* The notice already keeps clear of the phone's status bar. */}
        <SafeAreaInsetsContext.Provider
          value={notice ? { ...insets, top: 0 } : insets}
        >
          {children}
        </SafeAreaInsetsContext.Provider>
      </KeyboardAvoidingView>
    </>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  notice: {
    paddingHorizontal: 12,
    paddingBottom: 8,
    backgroundColor: driverCanvasTheme.bg,
  },
  body: {
    fontSize: 12.5,
    lineHeight: 18,
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 6,
  },
  action: {
    minHeight: 44,
  },
});
