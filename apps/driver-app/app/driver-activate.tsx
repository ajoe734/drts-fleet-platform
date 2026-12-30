import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, Text } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";

import { ActionButton, AppScreen, ErrorBanner, tokens } from "@/components/ui";
import {
  activateDriverDevice,
  formatDriverRegistrationError,
} from "@/lib/api-client";
import {
  subscribeToDriverActivation,
  takeDriverActivationToken,
} from "@/lib/driver-activation-link";
import { useDriverStringResources } from "@/lib/driver-locale-context";
import { driverMessage, localizeDriverText } from "@/lib/locale-presentation";

export default function DriverActivationScreen() {
  const router = useRouter();
  const { onboarding } = useDriverStringResources().driverStrings;
  const focused = useRef(false);
  const redeeming = useRef(false);
  const [problem, setProblem] = useState<
    "invalidLink" | "alreadySignedIn" | { message: string } | null
  >(null);

  useFocusEffect(
    useCallback(() => {
      focused.current = true;

      const redeem = async () => {
        const token = takeDriverActivationToken();
        if (redeeming.current) return;
        if (!token) {
          setProblem("invalidLink");
          return;
        }

        redeeming.current = true;
        setProblem(null);
        try {
          const result = await activateDriverDevice(token);
          if (!focused.current) return;
          if (result === "already_signed_in") {
            setProblem("alreadySignedIn");
            return;
          }
          router.replace("/");
        } catch (error) {
          if (focused.current) {
            setProblem({ message: formatDriverRegistrationError(error) });
          }
        } finally {
          redeeming.current = false;
        }
      };

      const unsubscribe = subscribeToDriverActivation(() => void redeem());
      void redeem();

      return () => {
        focused.current = false;
        unsubscribe();
      };
    }, [router]),
  );

  return (
    <AppScreen contentContainerStyle={styles.content}>
      {problem ? (
        <>
          <ErrorBanner
            message={
              typeof problem === "string"
                ? onboarding[problem]
                : localizeDriverText(problem.message)
            }
          />
          <ActionButton
            title={
              problem === "alreadySignedIn"
                ? driverMessage("m0907")
                : onboarding.manualRegistration
            }
            onPress={() =>
              router.replace(problem === "alreadySignedIn" ? "/" : "/onboarding")
            }
          />
        </>
      ) : (
        <>
          <ActivityIndicator color={tokens.colors.primary} size="large" />
          <Text accessibilityLiveRegion="polite" style={styles.status}>
            {onboarding.activating}
          </Text>
        </>
      )}
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  content: {
    flexGrow: 1,
    justifyContent: "center",
    gap: tokens.spacing[12],
  },
  status: {
    ...tokens.type.body,
    color: tokens.colors.text,
    textAlign: "center",
  },
});
