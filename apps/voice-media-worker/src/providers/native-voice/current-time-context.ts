import { VOICE_BASELINE_SYSTEM_INSTRUCTIONS } from "@drts/contracts";

export const VOICE_TIME_ZONE = "Asia/Taipei" as const;

export type VoiceClock = () => Date;

export interface TaipeiCalendarDay {
  readonly date: string;
  readonly weekday: string;
}

export interface TaipeiTimeSnapshot {
  readonly timeZone: typeof VOICE_TIME_ZONE;
  readonly utcOffset: "+08:00";
  readonly date: string;
  readonly weekday: string;
  readonly time: string;
  readonly isoDateTime: string;
  readonly today: TaipeiCalendarDay;
  readonly tomorrow: TaipeiCalendarDay;
  readonly dayAfterTomorrow: TaipeiCalendarDay;
}

const TAIPEI_UTC_OFFSET = "+08:00" as const;

const WEEKDAYS_ZH = [
  "星期日",
  "星期一",
  "星期二",
  "星期三",
  "星期四",
  "星期五",
  "星期六",
] as const;

const TAIPEI_PARTS_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: VOICE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function taipeiCalendarDay(
  year: number,
  month: number,
  day: number,
  offsetDays: number,
): TaipeiCalendarDay {
  const shifted = new Date(Date.UTC(year, month - 1, day + offsetDays));
  return {
    date: `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`,
    weekday: WEEKDAYS_ZH[shifted.getUTCDay()]!,
  };
}

export function getTaipeiTimeSnapshot(
  now: Date = new Date(),
): TaipeiTimeSnapshot {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError("Invalid date provided to Taipei time context");
  }
  const parts = new Map<string, string>();
  for (const part of TAIPEI_PARTS_FORMATTER.formatToParts(now)) {
    if (part.type !== "literal") parts.set(part.type, part.value);
  }
  const year = Number(parts.get("year"));
  const month = Number(parts.get("month"));
  const day = Number(parts.get("day"));
  const rawHour = parts.get("hour") ?? "00";
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = parts.get("minute") ?? "00";
  const second = parts.get("second") ?? "00";

  const today = taipeiCalendarDay(year, month, day, 0);
  const tomorrow = taipeiCalendarDay(year, month, day, 1);
  const dayAfterTomorrow = taipeiCalendarDay(year, month, day, 2);
  const time = `${hour}:${minute}`;

  return {
    timeZone: VOICE_TIME_ZONE,
    utcOffset: TAIPEI_UTC_OFFSET,
    date: today.date,
    weekday: today.weekday,
    time,
    isoDateTime: `${today.date}T${hour}:${minute}:${second}${TAIPEI_UTC_OFFSET}`,
    today,
    tomorrow,
    dayAfterTomorrow,
  };
}

export function formatTaipeiCurrentTimeContext(now: Date = new Date()): string {
  const snap = getTaipeiTimeSnapshot(now);
  return [
    `目前時間（${snap.timeZone}，${snap.utcOffset}）：${snap.date}（${snap.weekday}）${snap.time}。今天是 ${snap.today.date}（${snap.today.weekday}），明天是 ${snap.tomorrow.date}（${snap.tomorrow.weekday}），後天是 ${snap.dayAfterTomorrow.date}（${snap.dayAfterTomorrow.weekday}）。`,
    `預約與改單時間換算規則：一律以 ${snap.timeZone}（${snap.utcOffset}）換算並輸出完整 ISO 8601 時刻（YYYY-MM-DDTHH:mm:ss+08:00）。「今天」為 ${snap.today.date}、「明天」為 ${snap.tomorrow.date}、「後天」為 ${snap.dayAfterTomorrow.date}；提到凌晨（00:00-05:59）或午夜前後可能跨日（例如深夜說「凌晨一點」通常指次日 01:00，午夜過 00:00 後說「今天／明天凌晨」易有歧義），務必對照目前時刻判斷是否跨日，必要時直接向來電者確認確切日期（幾月幾日星期幾）與時段，勿猜測或填入過去時間。`,
    `叫車模式規則：來電者提到未來日期、未來時刻或「預約」時，prepare_booking 的 timing 必須使用 scheduled 並帶上正確的 pickup_at 與 time_zone（${snap.timeZone}）；來電者表明「現在」「馬上」出發時才使用 on_demand；若不清楚是即時出發還是預約時間，必須先向來電者問清楚，不得直接以 on_demand 準備提案。`,
  ].join("\n");
}

export function buildMainDialogueSystemInstructions(
  clock: VoiceClock = () => new Date(),
): string {
  return [
    ...VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
    formatTaipeiCurrentTimeContext(clock()),
  ].join("\n");
}
