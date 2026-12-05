import React from "react";
import { SafeAreaView } from "react-native-safe-area-context";
import { PASSENGER_P5_COLORS as p5 } from "@drts/ui-tokens";
import { NativePassengerBootstrap } from "../lib/bootstrap";

export default function PassengerIndex() {
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: p5.bg }}>
      <NativePassengerBootstrap />
    </SafeAreaView>
  );
}
