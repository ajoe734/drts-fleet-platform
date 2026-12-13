import type { ComponentProps } from "react";
import { act } from "react-test-renderer";
import { NativeBookingTimePicker } from "../../../components/booking/native-booking-time-picker";

interface BookingTestTree {
  root: {
    findByProps(props: { testID: string }): { props: unknown };
  };
}

/** Existing workflow fixtures supply their captured time at the picker boundary. */
export async function applyFixtureBookingTime(
  tree: BookingTestTree,
  localTime: string,
) {
  const root = tree.root as BookingTestTree["root"] & {
    findByType(type: typeof NativeBookingTimePicker): {
      props: ComponentProps<typeof NativeBookingTimePicker>;
    };
  };
  await act(() => {
    (
      root.findByProps({ testID: "booking-time" }).props as { onPress(): void }
    ).onPress();
  });
  await act(() => {
    root.findByType(NativeBookingTimePicker).props.onConfirm(localTime);
  });
}
