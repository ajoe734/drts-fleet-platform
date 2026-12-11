import { useEffect, useState } from "react";
import { Ionicons } from "@expo/vector-icons";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { Redirect, useRouter } from "expo-router";
import type { DriverProfileRecord, DriverSettings } from "@drts/contracts";
import { PlatformBinding } from "@/components/platform-binding";
import { ActionButton } from "@/components/ui/ActionButton";
import { AppScreen } from "@/components/ui/AppScreen";
import { BottomActionBar } from "@/components/ui/BottomActionBar";
import { ErrorBanner } from "@/components/ui/ErrorBanner";
import { FormField } from "@/components/ui/FormField";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusChip, type StatusChipVariant } from "@/components/ui/StatusChip";
import { Tokens } from "@/components/ui/tokens";
import {
  formatDriverError,
  getDriverClient,
  getDriverId,
  getSignedInDriverSosState,
  initializeDriverIdentity,
  isDriverIdentityHydrated,
  isDriverIdentityProvisioned,
  recoverDriverSessionFromApiError,
  registerProtectedCacheClearHandler,
  revokeDriverDeviceBinding,
  type SignedInDriverSosState,
} from "@/lib/api-client";
import { resetDriverAppToOnboarding } from "@/lib/driver-identity-routing";
import {
  commitDriverLocaleRecord,
  getDriverLocale,
  getDriverLocaleOwnerGeneration,
  getDriverLocaleSnapshot,
  resolveDriverLocale,
} from "@/lib/driver-locale";
import {
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import {
  driverMessage,
  localizeDriverText,
} from "@/lib/locale-presentation";
import { getDriverStringResources } from "@/lib/strings";
import {
  DEFAULT_PROFILE_VALUES,
  DEFAULT_SETTINGS_VALUES,
  buildProfileCommand,
  buildSettingsCommand,
  deriveSaveState,
  hasErrors,
  profileValuesEqual,
  profileValuesFromRecord,
  settingsValuesEqual,
  settingsValuesFromRecord,
  validateProfileValues,
  validateSettingsValues,
  type ProfileFormValues,
  type SaveState,
  type SettingsFormValues,
} from "@/lib/settings-form";

// The logout prompt waits for the stored SOS at most this long.
const LOGOUT_SOS_CHECK_LIMIT_MS = 1_500;

/** Read only and never throws; a slow or failed read is `unknown`. */
async function checkSosBeforeLogout(): Promise<SignedInDriverSosState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getSignedInDriverSosState(),
      new Promise<SignedInDriverSosState>((resolve) => {
        timer = setTimeout(() => resolve("unknown"), LOGOUT_SOS_CHECK_LIMIT_MS);
      }),
    ]);
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

function logoutPrompt(sos: SignedInDriverSosState) {
  const confirmMessage = driverMessage("m1309");
  switch (sos) {
    case "undelivered":
      return {
        title: driverMessage("m1774"),
        message: `${driverMessage("m1772")}\n\n${confirmMessage}`,
      };
    case "unknown":
      return {
        title: driverMessage("m1310"),
        message: `${driverMessage("m1773")}\n\n${confirmMessage}`,
      };
    default:
      return { title: driverMessage("m1310"), message: confirmMessage };
  }
}

function toErrorMessage(error: unknown): string {
  return formatDriverError(error, driverMessage("m1010"));
}

function formatSectionList(labels: string[]): string {
  if (labels.length <= 1) {
    return labels[0] ?? "";
  }
  if (labels.length === 2) {
    return driverMessage("m0067", [labels[0], labels[1]]);
  }
  return driverMessage("m0067", [
    labels.slice(0, -1).join(getDriverLocale() === "en" ? ", " : "、"),
    labels.at(-1),
  ]);
}

interface SaveStatusDescriptor {
  label: string;
  variant: StatusChipVariant;
}

function describeSaveStatus(state: SaveState): SaveStatusDescriptor {
  const { driverSaveStatusLabels } = getDriverStringResources(getDriverLocale());
  switch (state) {
    case "saving":
      return driverSaveStatusLabels.saving;
    case "dirty":
      return driverSaveStatusLabels.dirty;
    case "saved":
      return driverSaveStatusLabels.saved;
    case "error":
      return driverSaveStatusLabels.error;
    default:
      return driverSaveStatusLabels.idle;
  }
}

interface FormSectionProps {
  title: string;
  description?: string;
  children: React.ReactNode;
}

function FormSection({ title, description, children }: FormSectionProps) {
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {description ? (
          <Text style={styles.sectionDescription}>{description}</Text>
        ) : null}
      </View>
      <View style={styles.sectionBody}>{children}</View>
    </View>
  );
}

interface SwitchRowProps {
  label: string;
  description?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}

function SwitchRow({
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
      <Switch value={value} onValueChange={onValueChange} disabled={disabled} />
    </View>
  );
}

interface UtilityRowProps {
  label: string;
  detail?: string;
  tone?: "default" | "danger";
  onPress?: () => void;
  testID?: string;
}

function UtilityRow({
  label,
  detail,
  tone = "default",
  onPress,
  testID,
}: UtilityRowProps) {
  const content = (
    <View style={styles.utilityRow}>
      <View style={styles.utilityTextBlock}>
        <Text
          style={[
            styles.utilityLabel,
            tone === "danger" ? styles.utilityLabelDanger : null,
          ]}
        >
          {label}
        </Text>
        {detail ? <Text style={styles.utilityDetail}>{detail}</Text> : null}
      </View>
      <Ionicons
        name={onPress ? "chevron-forward" : "information-circle-outline"}
        size={18}
        color={
          tone === "danger" ? Tokens.colors.danger : Tokens.colors.textMuted
        }
      />
    </View>
  );

  if (!onPress) {
    return content;
  }

  return (
    <Pressable
      onPress={onPress}
      style={styles.utilityPressable}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
    >
      {content}
    </Pressable>
  );
}

export default function SettingsScreen() {
  const locale = useDriverLocale();
  const {
    driverAuthStrings,
    driverRouteTitles,
    driverStrings,
    driverWorkforceStrings,
  } = useDriverStringResources();
  const router = useRouter();
  const [identityReady, setIdentityReady] = useState(isDriverIdentityHydrated);
  const isProvisioned = identityReady && isDriverIdentityProvisioned();
  const driverId = isProvisioned ? getDriverId() : "";

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | (() => string) | null>(
    null,
  );
  const [saveError, setSaveError] = useState<string | (() => string) | null>(
    null,
  );
  const [lastResult, setLastResult] = useState<"success" | "error" | null>(
    null,
  );

  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [settingsValues, setSettingsValues] = useState<SettingsFormValues>(
    DEFAULT_SETTINGS_VALUES,
  );
  const [profileValues, setProfileValues] = useState<ProfileFormValues>(
    DEFAULT_PROFILE_VALUES,
  );
  const [initialSettings, setInitialSettings] = useState<SettingsFormValues>(
    DEFAULT_SETTINGS_VALUES,
  );
  const [initialProfile, setInitialProfile] = useState<ProfileFormValues>(
    DEFAULT_PROFILE_VALUES,
  );

  useEffect(() => {
    if (identityReady) return;
    let cancelled = false;
    initializeDriverIdentity()
      .catch((identityError: unknown) => {
        if (!cancelled) setLoadError(() => () => toErrorMessage(identityError));
      })
      .finally(() => {
        if (!cancelled) setIdentityReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [identityReady]);

  useEffect(() => {
    const unregister = registerProtectedCacheClearHandler(() => {
      setSettingsValues(DEFAULT_SETTINGS_VALUES);
      setProfileValues(DEFAULT_PROFILE_VALUES);
      setInitialSettings(DEFAULT_SETTINGS_VALUES);
      setInitialProfile(DEFAULT_PROFILE_VALUES);
    });
    return () => unregister();
  }, []);

  useEffect(() => {
    if (!identityReady) return;
    if (!isProvisioned) {
      setLoading(false);
      return;
    }

    let isActive = true;
    const client = getDriverClient();

    const loadAll = async () => {
      const localeAtRead = getDriverLocaleSnapshot();
      const [settingsResult, profileResult] = await Promise.allSettled([
        client.getDriverSettings(driverId),
        client.getDriverProfile(),
      ]);

      if (
        settingsResult.status === "rejected" &&
        (await recoverDriverSessionFromApiError(settingsResult.reason))
      ) {
        resetDriverAppToOnboarding(router);
        return;
      }
      if (
        profileResult.status === "rejected" &&
        (await recoverDriverSessionFromApiError(profileResult.reason))
      ) {
        resetDriverAppToOnboarding(router);
        return;
      }

      if (!isActive) return;

      const failures: Array<() => string> = [];

      if (settingsResult.status === "fulfilled") {
        const next = settingsValuesFromRecord(
          settingsResult.value as DriverSettings,
        );
        setSettingsValues(next);
        setInitialSettings(next);
        setSettingsLoaded(true);
        if (
          getDriverLocaleSnapshot().revision === localeAtRead.revision &&
          isDriverIdentityProvisioned() &&
          getDriverId() === driverId
        ) {
          commitDriverLocaleRecord(settingsResult.value, driverId);
        }
      } else {
        const reason = settingsResult.reason;
        failures.push(() => driverMessage("m1134", [toErrorMessage(reason)]));
      }

      if (profileResult.status === "fulfilled") {
        const next = profileValuesFromRecord(
          profileResult.value as DriverProfileRecord,
        );
        setProfileValues(next);
        setInitialProfile(next);
        setProfileLoaded(true);
      } else {
        const reason = profileResult.reason;
        failures.push(() => driverMessage("m1051", [toErrorMessage(reason)]));
      }

      if (failures.length > 0) {
        setLoadError(() => () =>
          driverMessage("m0137", [
            formatSectionList(failures.map((entry) => entry())),
          ]),
        );
      } else {
        setLoadError(null);
      }

      setLoading(false);
    };

    void loadAll();

    return () => {
      isActive = false;
    };
  }, [driverId, identityReady, isProvisioned]);

  const settingsErrors = validateSettingsValues(settingsValues);
  const profileErrors = profileLoaded
    ? validateProfileValues(profileValues, initialProfile)
    : {};

  const settingsDirty =
    settingsLoaded && !settingsValuesEqual(initialSettings, settingsValues);
  const profileDirty =
    profileLoaded && !profileValuesEqual(initialProfile, profileValues);
  const dirty = settingsDirty || profileDirty;
  const hasValidation =
    (settingsLoaded && hasErrors(settingsErrors)) ||
    (profileLoaded && hasErrors(profileErrors));
  const validationMessage = hasValidation ? driverMessage("m1565") : null;

  const saveState = deriveSaveState({
    saving,
    dirty,
    hasValidation,
    lastResult,
  });
  const saveStatus = describeSaveStatus(saveState);
  const profileInitial =
    profileValues.profileName.trim().charAt(0) || (locale === "en" ? "D" : "司");
  const identitySummary = profileValues.profilePhone.trim();

  const updateSettings = (patch: Partial<SettingsFormValues>) => {
    setSettingsValues((prev) => ({ ...prev, ...patch }));
    if (lastResult) {
      setLastResult(null);
    }
    if (saveError) {
      setSaveError(null);
    }
  };

  const updateProfile = (patch: Partial<ProfileFormValues>) => {
    setProfileValues((prev) => ({ ...prev, ...patch }));
    if (lastResult) {
      setLastResult(null);
    }
    if (saveError) {
      setSaveError(null);
    }
  };

  const handleSave = async () => {
    if (!dirty || hasValidation) {
      return;
    }

    setSaving(true);
    setSaveError(null);
    const client = getDriverClient();
    const ownerAtSave = getDriverLocaleOwnerGeneration();

    const tasks: Array<
      Promise<{ section: "settings" | "profile"; record?: unknown }>
    > = [];
    if (settingsDirty) {
      tasks.push(
        client
          .updateDriverSettings(
            driverId,
            buildSettingsCommand(settingsValues, initialSettings),
          )
          .then((record) => ({ section: "settings" as const, record })),
      );
    }
    if (profileDirty) {
      tasks.push(
        client
          .updateDriverProfile(
            buildProfileCommand(profileValues, initialProfile),
          )
          .then(() => ({ section: "profile" as const })),
      );
    }

    try {
      const results = await Promise.allSettled(tasks);
      for (const entry of results) {
        if (
          entry.status === "rejected" &&
          (await recoverDriverSessionFromApiError(entry.reason))
        ) {
          resetDriverAppToOnboarding(router);
          return;
        }
      }

      const saved: Array<"settings" | "profile"> = [];
      const failed: Array<{ section: "settings" | "profile"; reason: unknown }> =
        [];
      let savedSettingsRecord: unknown;

      results.forEach((entry, index) => {
        const section: "settings" | "profile" =
          settingsDirty && index === 0 ? "settings" : "profile";
        if (entry.status === "fulfilled") {
          saved.push(entry.value.section);
          if (entry.value.section === "settings") {
            savedSettingsRecord = entry.value.record;
          }
        } else {
          failed.push({ section, reason: entry.reason });
        }
      });

      if (saved.includes("settings")) {
        setInitialSettings(settingsValues);
        if (
          getDriverLocaleOwnerGeneration() === ownerAtSave &&
          isDriverIdentityProvisioned() &&
          getDriverId() === driverId
        ) {
          commitDriverLocaleRecord(savedSettingsRecord, driverId);
        }
      }
      if (saved.includes("profile")) {
        setInitialProfile(profileValues);
      }

      const formatSectionName = (section: "settings" | "profile") =>
        section === "settings"
          ? driverMessage("m1133")
          : driverMessage("m1049");
      const formatFailureEntry = (entry: {
        section: "settings" | "profile";
        reason: unknown;
      }) =>
        entry.section === "settings"
          ? driverMessage("m1134", [toErrorMessage(entry.reason)])
          : driverMessage("m1051", [toErrorMessage(entry.reason)]);

      if (failed.length === 0) {
        setLastResult("success");
        Alert.alert(driverMessage("m1623"), driverMessage("m1220"));
        return;
      }

      if (saved.length === 0) {
        setLastResult("error");
        const buildMessage = () =>
          driverMessage("m1303", [
            formatSectionList(failed.map(formatFailureEntry)),
          ]);
        setSaveError(() => buildMessage);
        Alert.alert(driverMessage("m1622"), buildMessage());
        return;
      }

      setLastResult("error");
      const buildPartialMessage = () =>
        driverMessage("m0194", [
          formatSectionList(saved.map(formatSectionName)),
          formatSectionList(failed.map(formatFailureEntry)),
        ]);
      setSaveError(() => buildPartialMessage);
      Alert.alert(driverMessage("m1250"), buildPartialMessage());
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = async () => {
    const prompt = logoutPrompt(await checkSosBeforeLogout());
    Alert.alert(prompt.title, prompt.message, [
      { text: driverMessage("m0839"), style: "cancel" },
      {
        text: driverMessage("m1307"),
        style: "destructive",
        onPress: async () => {
          await revokeDriverDeviceBinding();
          router.replace("/onboarding");
        },
      },
    ]);
  };

  if (identityReady && !isProvisioned) {
    return <Redirect href="/onboarding" />;
  }

  if (!identityReady || loading) {
    return (
      <AppScreen scrollable={false}>
        <PageHeader title={driverStrings.settings.title} />
        <View style={styles.center}>
          <ActivityIndicator size="large" color={Tokens.colors.primary} />
          <Text style={styles.loadingLabel}>{driverMessage("m1461")}</Text>
        </View>
      </AppScreen>
    );
  }

  const saveDisabled = !dirty || hasValidation || saving;

  return (
    <View style={styles.root}>
      <AppScreen
        footer={
          <BottomActionBar>
            <ActionButton
              title={
                saving
                  ? driverMessage("m0439")
                  : hasValidation
                    ? driverMessage("m1566")
                    : dirty
                      ? driverMessage("m1624")
                      : driverMessage("m0522")
              }
              icon={saving ? undefined : "save-outline"}
              onPress={handleSave}
              loading={saving}
              disabled={saveDisabled}
              style={{ flex: 1 }}
            />
          </BottomActionBar>
        }
      >
        <View style={styles.heroHeader}>
          <Text style={styles.screenTitle}>{driverStrings.settings.title}</Text>
          <Text style={styles.screenSubtitle}>{driverMessage("m1775")}</Text>
        </View>

        <View style={styles.content}>
          {loadError ? (
            <ErrorBanner message={localizeDriverText(loadError)} />
          ) : null}
          {validationMessage ? (
            <ErrorBanner message={validationMessage} />
          ) : null}
          {saveError ? (
            <ErrorBanner message={localizeDriverText(saveError)} />
          ) : null}

          <FormSection
            title={driverWorkforceStrings.sectionTitle}
            description={driverWorkforceStrings.sectionDescription}
          >
            <View style={styles.utilityCard}>
              <UtilityRow
                label={driverRouteTitles.academy}
                detail={driverWorkforceStrings.academyDetail}
                testID="driver-settings-academy"
                onPress={() => router.push("/academy")}
              />
            </View>
          </FormSection>

          <FormSection
            title={driverMessage("m0279")}
            description={driverMessage("m1481")}
          >
            <View style={styles.profileHeroCard}>
              <View style={styles.profileAvatar}>
                <Text style={styles.profileAvatarText}>{profileInitial}</Text>
              </View>
              <View style={styles.profileIdentityBlock}>
                <Text style={styles.profileName}>
                  {profileValues.profileName.trim() || driverMessage("m0865")}
                </Text>
                <Text style={styles.profileMeta}>
                  {identitySummary || driverMessage("m1776")}
                </Text>
              </View>
              <StatusChip
                label={saveStatus.label}
                variant={saveStatus.variant}
                style={styles.profileStatusChip}
              />
            </View>

            <FormField
              label={driverMessage("m0842")}
              value={profileValues.profileName}
              onChangeText={(value) => updateProfile({ profileName: value })}
              placeholder={driverMessage("m0280")}
              error={localizeDriverText(profileErrors.profileName)}
              editable={profileLoaded && !saving}
            />
            <FormField
              label={driverStrings.settings.surname.label}
              accessibilityLabel={driverStrings.settings.surname.label}
              accessibilityHint={driverStrings.settings.surname.help}
              value={profileValues.profileSurname ?? ""}
              onChangeText={(value) => updateProfile({ profileSurname: value })}
              placeholder={driverStrings.settings.surname.placeholder}
              helpText={driverStrings.settings.surname.help}
              error={
                profileErrors.profileSurname
                  ? driverStrings.settings.surname.errors[
                      profileErrors.profileSurname
                    ]
                  : undefined
              }
              editable={profileLoaded && !saving}
            />
            <FormField
              label={driverMessage("m1466")}
              value={profileValues.profilePhone}
              onChangeText={(value) => updateProfile({ profilePhone: value })}
              placeholder="+886-900-000-000"
              keyboardType="phone-pad"
              error={localizeDriverText(profileErrors.profilePhone)}
              editable={profileLoaded && !saving}
            />
            <FormField
              label={driverMessage("m1464")}
              value={profileValues.profileEmail}
              onChangeText={(value) => updateProfile({ profileEmail: value })}
              placeholder="driver@example.com"
              keyboardType="email-address"
              autoCapitalize="none"
              error={localizeDriverText(profileErrors.profileEmail)}
              editable={profileLoaded && !saving}
            />
          </FormSection>

          <FormSection
            title={driverMessage("m1487")}
            description={driverMessage("m1486")}
          >
            <FormField
              label={driverMessage("m1632")}
              value={profileValues.emergencyName}
              onChangeText={(value) => updateProfile({ emergencyName: value })}
              placeholder={driverMessage("m1488")}
              error={localizeDriverText(profileErrors.emergencyName)}
              editable={profileLoaded && !saving}
            />
            <FormField
              label={driverMessage("m1633")}
              value={profileValues.emergencyPhone}
              onChangeText={(value) => updateProfile({ emergencyPhone: value })}
              placeholder="+886-900-000-001"
              keyboardType="phone-pad"
              error={localizeDriverText(profileErrors.emergencyPhone)}
              editable={profileLoaded && !saving}
            />
            <FormField
              label={driverMessage("m1664")}
              value={profileValues.emergencyRelationship}
              onChangeText={(value) =>
                updateProfile({ emergencyRelationship: value })
              }
              placeholder={driverMessage("m1128")}
              editable={profileLoaded && !saving}
            />
          </FormSection>

          <FormSection
            title={driverMessage("m1133")}
            description={driverMessage("m1777")}
          >
            <View style={styles.languageField}>
              <Text style={styles.languageLabel}>{driverMessage("m0209")}</Text>
              <View style={styles.languageControl}>
                {(
                  [
                    { label: "繁體中文", value: "zh-TW" },
                    { label: "English", value: "en" },
                  ] as const
                ).map((option) => {
                  const selected =
                    resolveDriverLocale(settingsValues.language) ===
                    option.value;
                  return (
                    <Pressable
                      key={option.value}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      disabled={!settingsLoaded || saving}
                      onPress={() => {
                        if (settingsLoaded && !saving) {
                          updateSettings({ language: option.value });
                        }
                      }}
                      style={[
                        styles.languageSegment,
                        selected && styles.languageSegmentSelected,
                      ]}
                    >
                      <Text
                        style={[
                          styles.languageSegmentLabel,
                          selected && styles.languageSegmentLabelSelected,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            <FormField
              label={driverMessage("m1254")}
              value={settingsValues.maxAcceptRadius}
              onChangeText={(value) =>
                updateSettings({ maxAcceptRadius: value })
              }
              placeholder={driverMessage("m0826")}
              keyboardType="numeric"
              error={localizeDriverText(settingsErrors.maxAcceptRadius)}
              helpText={driverMessage("m1096")}
              editable={settingsLoaded && !saving}
            />
            <View style={styles.switchCard}>
              <SwitchRow
                label={driverMessage("m1237")}
                description={driverMessage("m1666")}
                value={settingsValues.notificationsEnabled}
                onValueChange={(value) =>
                  updateSettings({ notificationsEnabled: value })
                }
                disabled={!settingsLoaded || saving}
              />
              <View style={styles.switchDivider} />
              <SwitchRow
                label={driverMessage("m0665")}
                description={driverMessage("m1778")}
                value={settingsValues.autoAcceptEnabled}
                onValueChange={(value) =>
                  updateSettings({ autoAcceptEnabled: value })
                }
                disabled={!settingsLoaded || saving}
              />
            </View>
          </FormSection>

          <FormSection
            title={driverAuthStrings.devices.title}
            description={driverAuthStrings.devices.subtitle}
          >
            {/* No rebind button: /onboarding shows the home screen while this
                phone is signed in, so signing out is the way to rebind. */}
            <ActionButton
              accessibilityHint={driverMessage("m1529")}
              accessibilityLabel={driverMessage("m1308")}
              icon="trash-outline"
              onPress={handleLogout}
              title={driverAuthStrings.devices.revokeAction}
              variant="danger"
            />
            <Text style={styles.deviceNotice}>
              {driverAuthStrings.devices.offlineProofNotice}
            </Text>
          </FormSection>

          {/* Read-only: the fleet binds external platform accounts. */}
          <FormSection title={driverMessage("m0351")}>
            <PlatformBinding showSectionTitle={false} />
          </FormSection>

          <FormSection title={driverMessage("m0832")}>
            <View style={styles.utilityCard}>
              <UtilityRow
                label={driverMessage("m0988")}
                detail={driverMessage("m0936")}
                onPress={() => router.push("/earnings")}
              />
            </View>
          </FormSection>
        </View>
      </AppScreen>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: Tokens.spacing.xxl,
  },
  fillState: { flex: 1 },
  loadingLabel: {
    marginTop: Tokens.spacing.sm,
    color: Tokens.colors.textMuted,
  },
  content: { paddingVertical: Tokens.spacing.lg, gap: Tokens.spacing.lg },
  heroHeader: {
    paddingTop: Tokens.spacing.sm,
    gap: Tokens.spacing.xs,
  },
  screenTitle: {
    ...Tokens.type.screenTitle,
    color: Tokens.colors.textStrong,
  },
  screenSubtitle: {
    ...Tokens.type.body,
    color: Tokens.colors.textMuted,
  },
  section: {
    backgroundColor: Tokens.colors.surface,
    borderRadius: Tokens.radius.lg,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
    padding: Tokens.spacing.lg,
    gap: Tokens.spacing.sm,
    ...Tokens.shadows.sm,
  },
  sectionHeader: { marginBottom: Tokens.spacing.md },
  sectionTitle: {
    ...Tokens.type.sectionTitle,
    color: Tokens.colors.textStrong,
  },
  sectionDescription: {
    ...Tokens.type.micro,
    color: Tokens.colors.textMuted,
    marginTop: 4,
  },
  sectionBody: { gap: Tokens.spacing.xs },
  profileHeroCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: Tokens.spacing.md,
    padding: Tokens.spacing.md,
    borderRadius: Tokens.radius.lg,
    backgroundColor: Tokens.colors.brandBg,
    borderWidth: 1,
    borderColor: Tokens.colors.ownedBorder,
    marginBottom: Tokens.spacing.md,
  },
  profileAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: Tokens.colors.brand,
    alignItems: "center",
    justifyContent: "center",
  },
  profileAvatarText: {
    color: Tokens.colors.textInverse,
    fontSize: 18,
    fontWeight: "700",
  },
  profileIdentityBlock: {
    flex: 1,
    gap: 2,
  },
  profileName: {
    ...Tokens.type.title,
    color: Tokens.colors.textStrong,
  },
  profileMeta: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  profileStatusChip: {
    alignSelf: "flex-start",
  },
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
  switchCard: {
    borderRadius: Tokens.radius.md,
    backgroundColor: Tokens.colors.surfaceLo,
    paddingHorizontal: Tokens.spacing.md,
  },
  switchDivider: {
    height: 1,
    backgroundColor: Tokens.colors.border,
  },
  utilityCard: {
    borderRadius: Tokens.radius.md,
    backgroundColor: Tokens.colors.surfaceLo,
    overflow: "hidden",
  },
  utilityPressable: {
    flex: 1,
  },
  utilityRow: {
    minHeight: 56,
    paddingHorizontal: Tokens.spacing.md,
    paddingVertical: Tokens.spacing.md,
    flexDirection: "row",
    alignItems: "center",
    gap: Tokens.spacing.md,
  },
  utilityTextBlock: {
    flex: 1,
    gap: 2,
  },
  utilityLabel: {
    ...Tokens.type.label,
    color: Tokens.colors.textStrong,
    fontWeight: "600",
  },
  utilityLabelDanger: {
    color: Tokens.colors.danger,
  },
  utilityDetail: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
  },
  deviceNotice: {
    ...Tokens.type.small,
    color: Tokens.colors.textMuted,
    marginTop: Tokens.spacing.xs,
  },
  languageField: {
    gap: Tokens.spacing.xs,
    marginBottom: Tokens.spacing.sm,
  },
  languageLabel: {
    ...Tokens.type.label,
    color: Tokens.colors.textStrong,
    fontWeight: "600",
  },
  languageControl: {
    flexDirection: "row",
    backgroundColor: Tokens.colors.surfaceLo,
    borderRadius: 12,
    padding: 2,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
  },
  languageSegment: {
    flex: 1,
    paddingVertical: Tokens.spacing.sm,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 10,
  },
  languageSegmentSelected: {
    backgroundColor: Tokens.colors.surface,
    ...Tokens.shadows.sm,
  },
  languageSegmentLabel: {
    ...Tokens.type.label,
    color: Tokens.colors.textMuted,
  },
  languageSegmentLabelSelected: {
    color: Tokens.colors.textStrong,
    fontWeight: "600",
  },
});
