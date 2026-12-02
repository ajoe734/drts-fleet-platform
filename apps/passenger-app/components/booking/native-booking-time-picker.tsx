import React, { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { PassengerBookingSettingsResponse } from "@drts/contracts";
import {
  BOOKING_PROPOSAL_MARGIN_MINUTES,
  BOOKING_PROPOSAL_REFRESH_MS,
  fromLocalDateTime,
  isBookingTimeAllowed,
  proposedBookingTime,
  toLocalDateTime,
} from "@drts/passenger-client";
import { PASSENGER_P5_COLORS as p5 } from "@drts/ui-tokens";
import { PassengerScreenHeader } from "../application/passenger-screen-header";

const pad = (part: number) => String(part).padStart(2, "0");
const hours = Array.from({ length: 24 }, (_, part) => pad(part));
const minutes = Array.from({ length: 12 }, (_, part) => pad(part * 5));
const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
const nearbyLabels = ["今天", "明天", "後天"];

function dateKey(date: Date) {
  return toLocalDateTime(date.toISOString()).slice(0, 10);
}

function monthStart(day: string) {
  return new Date(`${day.slice(0, 7)}-01T12:00`);
}

// The lead is checked again at the quote and at the submit. A time exactly on
// the lead fails those checks a minute later, so the picker keeps the same
// margin as the app's proposed time and never offers a time that cannot last
// until the passenger taps 下一步.
const PICK_MARGIN_MS = BOOKING_PROPOSAL_MARGIN_MINUTES * 60_000;

function timeAllowed(
  value: string,
  settings: PassengerBookingSettingsResponse,
  now: number,
) {
  try {
    return isBookingTimeAllowed(
      fromLocalDateTime(value),
      settings,
      now + PICK_MARGIN_MS,
    );
  } catch {
    return false;
  }
}

function Choice({
  id,
  label,
  accessibilityLabel = label,
  selected = false,
  disabled = false,
  calendarDay = false,
  onPress,
}: {
  id: string;
  label: string;
  accessibilityLabel?: string;
  selected?: boolean;
  disabled?: boolean;
  calendarDay?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      testID={id}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.choice,
        calendarDay && styles.calendarChoice,
        selected && styles.selected,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.text, selected && styles.selectedText]}>
        {label}
      </Text>
    </Pressable>
  );
}

export function NativeBookingTimePicker({
  localTime,
  settings,
  now,
  onConfirm,
  onCancel,
}: {
  localTime: string;
  settings: PassengerBookingSettingsResponse;
  now: () => number;
  onConfirm(localTime: string): void;
  onCancel(): void;
}) {
  const [date, setDate] = useState(localTime.slice(0, 10));
  const [hour, setHour] = useState(localTime.slice(11, 13));
  const [minute, setMinute] = useState(localTime.slice(14, 16));
  const [calendarMonth, setCalendarMonth] = useState<Date | null>(null);
  const [clock, setClock] = useState(now);
  useEffect(() => {
    const timer = setInterval(
      () => setClock(now()),
      BOOKING_PROPOSAL_REFRESH_MS,
    );
    return () => clearInterval(timer);
  }, [now]);

  const earliest = proposedBookingTime(settings, clock);
  const firstDate = earliest.slice(0, 10);
  const today = new Date(clock);
  const nearbyDates = nearbyLabels.map((label, offset) => {
    const day = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() + offset,
      12,
    );
    return { label, key: dateKey(day) };
  });
  const selectedTime = `${date}T${hour}:${minute}`;
  const valid = timeAllowed(selectedTime, settings, clock);
  const minuteOptions = minutes.includes(minute)
    ? minutes
    : [...minutes, minute].sort();

  function shiftMonth(amount: number) {
    if (!calendarMonth) return;
    setCalendarMonth(
      new Date(
        calendarMonth.getFullYear(),
        calendarMonth.getMonth() + amount,
        1,
        12,
      ),
    );
  }
  function confirm() {
    const current = now();
    setClock(current);
    if (timeAllowed(selectedTime, settings, current)) onConfirm(selectedTime);
  }

  const month = calendarMonth?.getMonth();
  const year = calendarMonth?.getFullYear();
  const days =
    month === undefined || year === undefined
      ? []
      : Array.from(
          { length: new Date(year, month + 1, 0).getDate() },
          (_, index) => dateKey(new Date(year, month, index + 1, 12)),
        );
  return (
    <View testID="booking-time-picker" style={styles.screen}>
      <PassengerScreenHeader
        title="預約時間"
        onBack={onCancel}
        backTestID="booking-time-back"
      />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.notice}>
          <Text style={styles.heading}>
            最早可預約 {earliest.replace("T", " ")}
          </Text>
          <Text style={styles.note}>
            需在上車時間前 {settings.minLeadTimeMinutes} 分鐘完成預約。
          </Text>
        </View>
        <Text style={styles.heading}>日期</Text>
        <View style={styles.options}>
          {nearbyDates.map(({ key, label }, index) => (
            <Choice
              key={key}
              id={`booking-time-day-${index}`}
              label={`${label} ${key.slice(5).replace("-", "/")}`}
              selected={date === key}
              disabled={key < firstDate}
              onPress={() => {
                setDate(key);
                setCalendarMonth(null);
              }}
            />
          ))}
          <Choice
            id="booking-time-other-date"
            label="其他日期"
            selected={
              !!calendarMonth || nearbyDates.every(({ key }) => key !== date)
            }
            onPress={() =>
              setCalendarMonth(monthStart(date < firstDate ? firstDate : date))
            }
          />
        </View>
        {calendarMonth && (
          <View style={styles.panel}>
            <View style={styles.monthBar}>
              <Choice
                id="booking-time-month-previous"
                label="‹"
                accessibilityLabel="上個月"
                disabled={
                  dateKey(calendarMonth).slice(0, 7) <= firstDate.slice(0, 7)
                }
                onPress={() => shiftMonth(-1)}
              />
              <Text style={styles.heading}>
                {year} 年 {(month ?? 0) + 1} 月
              </Text>
              <Choice
                id="booking-time-month-next"
                label="›"
                accessibilityLabel="下個月"
                onPress={() => shiftMonth(1)}
              />
            </View>
            <View style={styles.calendar}>
              {weekdays.map((day) => (
                <Text key={day} style={[styles.calendarCell, styles.weekday]}>
                  {day}
                </Text>
              ))}
              {Array.from({ length: calendarMonth.getDay() }, (_, index) => (
                <View key={index} style={styles.calendarCell} />
              ))}
              {days.map((day) => (
                <View key={day} style={styles.calendarCell}>
                  <Choice
                    id={`booking-time-date-${day}`}
                    label={String(Number(day.slice(8)))}
                    accessibilityLabel={day}
                    selected={date === day}
                    disabled={day < firstDate}
                    calendarDay
                    onPress={() => {
                      setDate(day);
                      setCalendarMonth(null);
                    }}
                  />
                </View>
              ))}
            </View>
          </View>
        )}
        <Text style={styles.heading}>上車時間</Text>
        <View style={styles.panel}>
          <Text style={styles.note}>小時</Text>
          <View style={styles.options}>
            {hours.map((value) => (
              <Choice
                key={value}
                id={`booking-time-hour-${value}`}
                label={value}
                accessibilityLabel={`${value} 時`}
                selected={hour === value}
                onPress={() => setHour(value)}
              />
            ))}
          </View>
          <Text style={styles.note}>分鐘</Text>
          <View style={styles.options}>
            {minuteOptions.map((value) => (
              <Choice
                key={value}
                id={`booking-time-minute-${value}`}
                label={value}
                accessibilityLabel={`${value} 分`}
                selected={minute === value}
                onPress={() => setMinute(value)}
              />
            ))}
          </View>
        </View>
      </ScrollView>
      <View style={styles.footer}>
        <Text testID="booking-time-selection" style={styles.heading}>
          預約上車 {selectedTime.replace("T", " ")}
        </Text>
        {!valid && (
          <Text
            testID="booking-time-error"
            accessibilityRole="alert"
            style={styles.error}
          >
            請選擇 {earliest.replace("T", " ")} 起可預約的時間。
          </Text>
        )}
        <Pressable
          testID="booking-time-confirm"
          accessibilityRole="button"
          accessibilityState={{ disabled: !valid }}
          disabled={!valid}
          onPress={confirm}
          style={[styles.confirm, !valid && styles.disabled]}
        >
          <Text style={styles.confirmText}>確定</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: p5.bg },
  content: { padding: 16, gap: 12 },
  panel: { backgroundColor: p5.surface, borderRadius: 12, padding: 8, gap: 8 },
  notice: {
    backgroundColor: p5.brandBg,
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  heading: { fontSize: 15, fontWeight: "700", color: p5.ink },
  text: { fontSize: 15, color: p5.ink },
  note: { fontSize: 14, color: p5.mut },
  error: { fontSize: 14, color: p5.danger },
  options: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  choice: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: p5.line,
    borderRadius: 8,
    backgroundColor: p5.surface,
  },
  selected: { borderColor: p5.brand, backgroundColor: p5.brandBg },
  selectedText: { color: p5.brandDark, fontWeight: "700" },
  disabled: { opacity: 0.45 },
  monthBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  calendar: { flexDirection: "row", flexWrap: "wrap", paddingVertical: 4 },
  calendarCell: { width: "14.28%", padding: 1 },
  calendarChoice: { minWidth: 0 },
  weekday: { textAlign: "center", color: p5.mut, paddingBottom: 6 },
  footer: {
    backgroundColor: p5.surface,
    borderTopWidth: 1,
    borderColor: p5.line,
    padding: 16,
    gap: 8,
  },
  confirm: {
    minHeight: 48,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: p5.brand,
    borderRadius: 12,
  },
  confirmText: { fontSize: 16, fontWeight: "700", color: p5.surface },
});
