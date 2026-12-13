import React from "react";
import {
  Alert,
  Linking,
  NativeModules,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  UIManager,
  View,
} from "react-native";
import MapView, { Marker, PROVIDER_GOOGLE } from "react-native-maps";
import type { DriverTaskRecord, OwnedOrderRecord } from "@drts/contracts";

import { driverCanvasTheme } from "@/components/canvas-primitives";
import { driverMessage } from "@/lib/locale-presentation";
import {
  buildDriverTripNavigationModel,
  formatDriverNavigationStopLabel,
  getDriverLocationFixState,
  isValidDriverCoordinate,
  openDriverNavigation,
  type DriverLocationFixInput,
  type DriverNavigationCoordinate,
  type DriverNavigationOpenResult,
  type DriverNavigationProvider,
  type DriverNavigationStop,
} from "@/lib/driver-navigation";

export type DriverTripMapLocation = NonNullable<DriverLocationFixInput>;

function hasMapAndMarkers(name: string) {
  return (
    UIManager.hasViewManagerConfig(name) &&
    UIManager.hasViewManagerConfig(name + "Marker")
  );
}

function getNativeMapProvider(): "google" | "apple" | null {
  if (
    (Platform.OS !== "android" && Platform.OS !== "ios") ||
    typeof UIManager?.hasViewManagerConfig !== "function"
  ) {
    return null;
  }
  const googleConfigured =
    NativeModules?.DRTSDriverMapConfig?.googleMapsConfigured === true;
  if (Platform.OS === "android") {
    return googleConfigured && hasMapAndMarkers("AIRMap") ? "google" : null;
  }
  if (Platform.OS === "ios") {
    if (googleConfigured && hasMapAndMarkers("AIRGoogleMap")) return "google";
    if (hasMapAndMarkers("AIRMap")) return "apple";
  }
  return null;
}

function buildNativeMapRegion(
  stops: DriverNavigationCoordinate[],
  driverLocation: DriverTripMapLocation | null,
) {
  const points = [
    ...stops,
    ...(driverLocation && isValidDriverCoordinate(driverLocation)
      ? [
          {
            latitude: driverLocation.latitude,
            longitude: driverLocation.longitude,
          },
        ]
      : []),
  ];
  const latitudes = points.map((point) => point.latitude);
  const longitudes = points.map((point) => point.longitude);
  const minLat = Math.min(...latitudes);
  const maxLat = Math.max(...latitudes);
  const minLng = Math.min(...longitudes);
  const maxLng = Math.max(...longitudes);

  return {
    latitude: (minLat + maxLat) / 2,
    longitude: (minLng + maxLng) / 2,
    latitudeDelta: Math.max(0.015, (maxLat - minLat) * 1.6),
    longitudeDelta: Math.max(0.015, (maxLng - minLng) * 1.6),
  };
}

type DriverTripMapProps = {
  task: DriverTaskRecord;
  order: OwnedOrderRecord | null;
  driverLocation: DriverTripMapLocation | null;
  sourcePlatformOffline?: boolean;
  nativeMapAvailable?: boolean;
  now?: number;
  onNavigationResult?: (result: DriverNavigationOpenResult) => void;
};

function toneStyle(tone: "success" | "warning" | "danger" | "info") {
  switch (tone) {
    case "success":
      return {
        color: driverCanvasTheme.success,
        backgroundColor: driverCanvasTheme.successBg,
        borderColor: driverCanvasTheme.successBorder,
      };
    case "warning":
      return {
        color: driverCanvasTheme.warn,
        backgroundColor: driverCanvasTheme.warnBg,
        borderColor: driverCanvasTheme.warnBorder,
      };
    case "danger":
      return {
        color: driverCanvasTheme.danger,
        backgroundColor: driverCanvasTheme.dangerBg,
        borderColor: driverCanvasTheme.dangerBorder,
      };
    case "info":
    default:
      return {
        color: driverCanvasTheme.info,
        backgroundColor: driverCanvasTheme.infoBg,
        borderColor: driverCanvasTheme.infoBorder,
      };
  }
}

function StopCoordinateCard({
  stop,
  onOpenNavigation,
}: {
  stop: DriverNavigationStop;
  onOpenNavigation: (
    stop: DriverNavigationStop,
    provider: DriverNavigationProvider,
  ) => void;
}) {
  const hasCoordinate = stop.coordinate !== null;
  const coordinateTone = toneStyle(hasCoordinate ? "success" : "danger");
  // "Apple 導航" keeps a space after the Latin name; "系統導航" has none.
  const isIos = Platform.OS === "ios";
  const systemNavLabel = isIos
    ? driverMessage("m1758")
    : driverMessage("m1759");

  const displayLabel = formatDriverNavigationStopLabel(stop);

  return (
    <View style={styles.stopCard}>
      <View style={styles.stopHeader}>
        <Text style={styles.stopLabel}>{displayLabel}</Text>
        <View
          style={[
            styles.coordinateBadge,
            {
              backgroundColor: coordinateTone.backgroundColor,
              borderColor: coordinateTone.borderColor,
            },
          ]}
        >
          <Text
            style={[
              styles.coordinateBadgeText,
              { color: coordinateTone.color },
            ]}
          >
            {hasCoordinate ? driverMessage("m1067") : driverMessage("m1099")}
          </Text>
        </View>
      </View>
      <Text style={styles.addressText}>{stop.address}</Text>
      {hasCoordinate ? (
        <Text selectable style={styles.coordinateText}>
          {stop.coordinateLabel}
        </Text>
      ) : null}

      {hasCoordinate ? (
        <View style={styles.navigationRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={driverMessage("m1760", [displayLabel])}
            onPress={() => onOpenNavigation(stop, "google")}
            style={({ pressed }) => [
              styles.navButton,
              pressed ? styles.navButtonPressed : null,
            ]}
          >
            <Text style={styles.navButtonText}>{driverMessage("m1684")}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              isIos
                ? driverMessage("m1761", [displayLabel])
                : driverMessage("m1762", [displayLabel])
            }
            onPress={() => onOpenNavigation(stop, "system")}
            style={({ pressed }) => [
              styles.navButtonSecondary,
              pressed ? styles.navButtonPressed : null,
            ]}
          >
            <Text style={styles.navButtonSecondaryText}>{systemNavLabel}</Text>
          </Pressable>
        </View>
      ) : (
        <Text style={styles.degradedText}>{driverMessage("m1751")}</Text>
      )}
    </View>
  );
}

export default function DriverTripMap({
  task,
  order,
  driverLocation,
  sourcePlatformOffline = false,
  nativeMapAvailable = true,
  now = Date.now(),
  onNavigationResult,
}: DriverTripMapProps) {
  const model = buildDriverTripNavigationModel({ task, order });
  const fixState = getDriverLocationFixState({
    task,
    location: driverLocation,
    now,
  });
  const fixTone = toneStyle(
    fixState.state === "fresh"
      ? "success"
      : fixState.state === "stale"
        ? "warning"
        : "info",
  );
  const nativePoints = model.orderedStops
    .map((stop) => stop.coordinate)
    .filter((point): point is DriverNavigationCoordinate => point !== null);
  const provider =
    nativeMapAvailable && nativePoints.length > 0
      ? getNativeMapProvider()
      : null;
  const initialRegion = provider
    ? buildNativeMapRegion(nativePoints, driverLocation)
    : null;

  const handleOpenNavigation = async (
    stop: DriverNavigationStop,
    provider: DriverNavigationProvider,
  ) => {
    const result = await openDriverNavigation({
      stop,
      provider,
      platform: Platform.OS,
      linking: Linking,
    });
    onNavigationResult?.(result);

    if (result.status === "missing_coordinates") {
      Alert.alert(driverMessage("m1101"), result.message);
      return;
    }

    if (result.status === "unavailable") {
      Alert.alert(driverMessage("m1300"), result.message);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{driverMessage("m1524")}</Text>

      {model.authority.notice ? (
        <View style={[styles.notice, styles.noticeForwarded]}>
          <Text style={styles.noticeBody}>{model.authority.notice}</Text>
        </View>
      ) : null}

      <View style={styles.previewPanel}>
        <View style={styles.previewHeader}>
          <Text style={styles.previewTitle}>{driverMessage("m1763")}</Text>
          <Text style={styles.previewStatus}>
            {provider === "google"
              ? driverMessage("m1764")
              : provider === "apple"
                ? driverMessage("m1765")
                : nativePoints.length > 0
                  ? driverMessage("m1766")
                  : driverMessage("m1767")}
          </Text>
        </View>
        {initialRegion ? (
          <MapView
            key={`${task.taskId}:${nativePoints.map((point) => `${point.latitude},${point.longitude}`).join(";")}`}
            accessibilityLabel={driverMessage("m1768")}
            initialRegion={initialRegion}
            mapType="standard"
            provider={provider === "google" ? PROVIDER_GOOGLE : undefined}
            showsMyLocationButton={fixState.state !== "stopped"}
            showsUserLocation={
              fixState.state === "fresh" || fixState.state === "stale"
            }
            style={styles.nativeMap}
          >
            {model.orderedStops.map((stop, index) =>
              stop.coordinate ? (
                <Marker
                  key={stop.target}
                  coordinate={stop.coordinate}
                  description={stop.address}
                  pinColor={
                    index === 0
                      ? driverCanvasTheme.success
                      : index === model.orderedStops.length - 1
                        ? driverCanvasTheme.danger
                        : driverCanvasTheme.info
                  }
                  title={`${index + 1}. ${formatDriverNavigationStopLabel(stop)}`}
                />
              ) : null,
            )}
          </MapView>
        ) : (
          <View style={styles.pinRow}>
            {model.orderedStops.map((stop, index) => (
              <React.Fragment key={stop.target}>
                {index > 0 ? <View style={styles.pinConnector} /> : null}
                <View
                  accessibilityLabel={`${index + 1}. ${formatDriverNavigationStopLabel(stop)}: ${stop.coordinateLabel}`}
                  style={[
                    styles.pin,
                    !stop.coordinate
                      ? styles.missingPin
                      : index === 0
                        ? styles.pickupPin
                        : index === model.orderedStops.length - 1
                          ? styles.dropoffPin
                          : styles.waypointPin,
                  ]}
                />
              </React.Fragment>
            ))}
          </View>
        )}
        <Text style={styles.previewMeta}>
          {model.hasNavigableRoute
            ? driverMessage("m1769")
            : driverMessage("m1770")}
        </Text>
      </View>

      <View
        style={[
          styles.notice,
          {
            backgroundColor: fixTone.backgroundColor,
            borderColor: fixTone.borderColor,
          },
        ]}
      >
        <Text style={[styles.noticeTitle, { color: fixTone.color }]}>
          {fixState.label}
        </Text>
        <Text style={styles.noticeBody}>{fixState.detail}</Text>
      </View>

      {sourcePlatformOffline ? (
        <Text style={styles.degradedText}>{driverMessage("m1771")}</Text>
      ) : null}

      {model.orderedStops.map((stop) => (
        <StopCoordinateCard
          key={stop.target}
          stop={stop}
          onOpenNavigation={(selectedStop, provider) =>
            void handleOpenNavigation(selectedStop, provider)
          }
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    gap: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: driverCanvasTheme.border,
    backgroundColor: driverCanvasTheme.surface,
  },
  title: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: "800",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  notice: {
    gap: 4,
    borderRadius: 12,
    borderWidth: 1,
    padding: 10,
  },
  noticeForwarded: {
    borderColor: driverCanvasTheme.infoBorder,
    backgroundColor: driverCanvasTheme.infoBg,
  },
  noticeTitle: {
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: "800",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  noticeBody: {
    fontSize: 12,
    lineHeight: 17,
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  previewPanel: {
    gap: 10,
    minHeight: 128,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: driverCanvasTheme.borderStrong,
    padding: 12,
    backgroundColor: driverCanvasTheme.surfaceLo,
  },
  nativeMap: {
    width: "100%",
    height: 240,
    borderRadius: 12,
  },
  previewHeader: {
    gap: 2,
  },
  previewTitle: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "800",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  previewStatus: {
    fontSize: 11.5,
    lineHeight: 16,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  previewMeta: {
    fontSize: 11,
    lineHeight: 15,
    color: driverCanvasTheme.textMuted,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  pinRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 10,
  },
  pin: {
    width: 18,
    height: 18,
    borderRadius: 9,
    shadowOpacity: 0.32,
    shadowRadius: 7,
    shadowOffset: { width: 0, height: 0 },
    elevation: 2,
  },
  pickupPin: {
    backgroundColor: driverCanvasTheme.success,
    shadowColor: driverCanvasTheme.success,
  },
  dropoffPin: {
    backgroundColor: driverCanvasTheme.danger,
    shadowColor: driverCanvasTheme.danger,
  },
  waypointPin: {
    backgroundColor: driverCanvasTheme.info,
    shadowColor: driverCanvasTheme.info,
  },
  missingPin: {
    backgroundColor: driverCanvasTheme.textMuted,
  },
  pinConnector: {
    flex: 1,
    maxWidth: 128,
    height: 2,
    borderTopWidth: 2,
    borderStyle: "dashed",
    borderColor: driverCanvasTheme.borderStrong,
  },
  stopCard: {
    gap: 7,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: driverCanvasTheme.border,
    padding: 12,
    backgroundColor: driverCanvasTheme.surfaceLo,
  },
  stopHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  stopLabel: {
    fontSize: 14,
    lineHeight: 19,
    fontWeight: "800",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  coordinateBadge: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  coordinateBadgeText: {
    fontSize: 10.5,
    lineHeight: 13,
    fontWeight: "800",
    fontFamily: driverCanvasTheme.fontFamily,
  },
  addressText: {
    fontSize: 12.5,
    lineHeight: 18,
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  coordinateText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "800",
    color: driverCanvasTheme.accentHi,
    fontFamily: driverCanvasTheme.monoFamily,
  },
  navigationRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 2,
  },
  navButton: {
    minHeight: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: driverCanvasTheme.accent,
  },
  navButtonSecondary: {
    minHeight: 36,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: driverCanvasTheme.borderStrong,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: driverCanvasTheme.surface,
  },
  navButtonPressed: {
    opacity: 0.82,
  },
  navButtonText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "800",
    color: "#05111F",
    fontFamily: driverCanvasTheme.fontFamily,
  },
  navButtonSecondaryText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "800",
    color: driverCanvasTheme.text,
    fontFamily: driverCanvasTheme.fontFamily,
  },
  degradedText: {
    fontSize: 12,
    lineHeight: 17,
    color: driverCanvasTheme.warn,
    fontFamily: driverCanvasTheme.fontFamily,
  },
});
