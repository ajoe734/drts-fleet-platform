import type { LocalizedResource } from "../../lib/locale-config";

// A public announcement needs a real ISO calendar day; Date parsing alone
// normalizes impossible February dates and accepts non-ISO strings such as 0.
export function parsePublicFareEffectiveDate(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.+)?$/.test(value))
    return null;
  const instant = new Date(value);
  const calendarDate = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (
    !Number.isFinite(instant.getTime()) ||
    !Number.isFinite(calendarDate.getTime()) ||
    calendarDate.toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    return null;
  return instant;
}

/**
 * 證明編號 in the supplement's masking convention (RC-2607••-0186): the day
 * of the issue date and all but the last four characters of the serial are
 * hidden, e.g. MTX-20261102-4548B07022 → MTX-202611••-••7022. The full number
 * stays on the downloaded PDF.
 */
export function maskReceiptNo(receiptNo: string): string {
  const parts = receiptNo.split("-");
  if (parts.length >= 3 && /^\d{8}$/.test(parts[1]!)) {
    const serial = parts.slice(2).join("-");
    return `${parts[0]}-${parts[1]!.slice(0, 6)}••-${serial.length > 4 ? `••${serial.slice(-4)}` : serial}`;
  }
  return receiptNo.length > 8
    ? `${receiptNo.slice(0, 4)}••${receiptNo.slice(-4)}`
    : receiptNo;
}

export const t = {
  FareChangeRule:
    "若乘客要求變更目的地、增加停靠點，或因依法需支付通行費，實際車資可能調整。固定報價行程以確認時之應付金額為準。",
  EstRouteAndFare: "預估路線與車資",
  RetryOrContactSupport: "請稍後重試或聯絡客服",
  FareChangeRuleShort:
    "若乘客要求變更目的地、增加停靠點，或因依法需支付通行費，實際車資可能調整。",
  PaymentStatus: "付款狀態",
  EReceipt: "電子乘車證明",
  ReceiptPreparing: "乘車證明準備中",
  ReceiptNotGenerated: "證明尚未產生。可重新讀取，但此頁不會要求後端重新開立。",
  CannotReadReceipt: "無法讀取完整乘車證明",
  NoMockData: "系統不會以展示資料補齊缺少欄位。錯誤代碼：",
  RatingSubmitted: "評分已送出",
  RatingPrefix: "本趟評分為",
  RatingSuffix: "星；評分送出後不可修改。",
  ServiceRating: "服務評分",
  RequiredMark: "*必填",
  PickStarScore: "請點選星等",
  SubmitRating: "送出評分",
  RatingUnavailable: "目前無法評分",
  LeaveComment: "補充意見（選填）",
  NeedSupportContact: "需要客服與您聯繫嗎？",
  // Every 1–2 star rating opens a complaint case; the switch records contact consent.
  NeedSupportContactDetail: "開啟後送出將自動建立客訴案件",
  TripSummary: "本次行程",
  SummaryPickup: "上車",
  SummaryDropoff: "下車",
  SummaryTime: "時間",
  SummaryPlateDriver: "車牌 · 駕駛",
  SummaryFare: "車資",
  FareBreakdownCollapse: "收合 ▴",
  FareBreakdownExpand: "展開 ▾",
  CertificateFootnote: (receiptNo: string) =>
    `證明編號 ${maskReceiptNo(receiptNo)} · 個資已遮碼`,
  ThanksForRating: "感謝您的評價",
  RatingHelps: "您的意見會協助我們維持服務品質。",
  CannotContactDriver: "目前無法直接聯絡司機",
  RetryContactDriver: "重試聯絡司機",
  ContactSupportInstead: "請改聯絡客服，我們會協助轉達。",
  ContactSupportPhone: "聯絡客服 02-2944-0985",
  SeatbeltReminder: "上車後請全程繫妥安全帶",
  SeatbeltBoth: "前後座乘客都需要繫安全帶。",
  ReservationOnly: "本服務僅提供預約叫車",
  AuthoritativeContact: "聯絡與申訴資訊以本趟行程資料為準",
  CancelRide: "取消行程",
  CancelFree: "取消不收費",
  CancelFreeDuringReassign: "改派期間取消不收費",
  PublicFareLoading: "正在取得公開費率...",
  PublicFareUnavailable: "目前無法取得公開費率，請稍後重試。",
  ViewReceipt: "查看電子乘車證明",
  BackToHome: "回到首頁",
  BackToRide: "返回行程",
  Refresh: "重新整理",
  ContactSupport: "聯絡客服",
  Requote: "重新取得報價",
  NoConfirmBeforeQuote: "正式報價完成前不會為您確認訂單",
  DispatchIncomplete: "派車資訊尚未完整",
  CurrentRegulation: "本頁依主管機關公告之現行運價揭露",
  ArrangingVehicle: "正在為您安排合適的車輛",
  WheelchairRequirement: "輪椅需求",
  ArrangingAnother: "正在為您安排另一輛車",
  Unassigned: "已取消指派",
  DriverContact: "聯繫司機",
  Vehicle: "車",
  GettingDriverLocation: "正在取得司機位置",
  RideMap: "行程地圖",
  PickupLabel: "上車：",
  DropoffLabel: "下車：",
  LocationUpdated5sAgo: "位置更新於 5 秒前",
  DriverLocationDelayed: "司機位置更新稍有延遲",
  LiveRouteEstimateUnavailable: "目前無法預估抵達時間與剩餘距離",
  YourVehicleAndDriver: "您的車輛與駕駛",
  LicenseValid: "執登有效",
  ValidUntil: "· 有效至",
  ReviewsCount: "則評價",
  NewDriver: "新進駕駛",
  NoReviewsYet: "尚無乘車評價",
  CurrentFareTable: "現行計費表",
  AlreadyEffective: "已生效",
  VersionInfo: (version: string, effectiveAt: string) => {
    const versionStamp = `版本 ${version} · 生效日 ${effectiveAt}`;
    const effectiveDate = parsePublicFareEffectiveDate(effectiveAt);
    if (!effectiveDate) return versionStamp;
    const parts = new Intl.DateTimeFormat("zh-TW-u-ca-roc", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(effectiveDate);
    const date = ["year", "month", "day"]
      .map((type) => parts.find((part) => part.type === type)?.value)
      .join("/");
    return `依臺北市政府公告計程車運價（${date}起實施） · ${versionStamp}`;
  },
  FareChangeRuleTitle: "車資變更規則",
  Cancel: "取消",
  AppTitle: "智行叫車",
  Loading: "載入中...",
  MyRides: "我的行程",
  InProgress: "進行中",
  History: "歷史紀錄",
  NoRideHistory: "尚無行程紀錄",
  WriteReview: "⭐ 填寫評價",
  ComplaintAndLostFound: "客訴與遺失物表單",
  FormSubmitted: "表單已送出",
  ComplaintPlaceholder: "請描述您的問題，如為遺失物請說明特徵...",
  Retry: "重試",
  ComplaintServiceIssue: "駕駛服務品質",
  ComplaintFareIssue: "費用問題",
  ComplaintLostItem: "尋找遺失物",
  ComplaintOther: "其他",
  LostItemPlaceholder: "遺失物描述",
  AgreeToContact: "同意客服人員透過 02-2944-0985 或您留存的聯絡方式與您聯繫",
  ComplaintSubmitted: "已送出",
  ConfirmSubmit: "確認送出",
  Submitting: "送出中...",
  StarLabels: ["很差", "不滿意", "普通", "滿意", "非常滿意"],
  RatingNotice:
    "評分送出後不可修改；評分以匿名方式提供駕駛，並用於駕駛服務品質管理",
  DownloadPdf: "下載 PDF",
  DownloadHtml: "下載 HTML",
  EReceiptIframeTitle: "Electronic Receipt",
  CannotLoadReceiptDetails: "無法載入完整電子收據明細",
  WellDone: "做得好（可複選）",
  NeedsImprovement: "待改善（可複選）",
  DesignPending: "(畫面設計待補)",
  RideCancelledThisTrip: "此行程已取消",
  RideCancelledNote: "行程已取消，未產生後續扣款。",
  RideHistory: "行程紀錄",
  NoActiveRides: "目前沒有行程紀錄",
  BookRide: "預約叫車",
  ActiveRideTitle: "進行中行程",
  ViewRide: "查看行程",
  ComplaintReceived: "我們已收到您的問題",
  ComplaintCaseNumber: "申訴案號",
  ComplaintCaseReferenceHint:
    "請保留此案號，聯絡客服時可提供案號及原行程資訊。",
  ComplaintResultUnconfirmed: "尚未取得申訴案號，請保留原內容稍後重試。",
  ComplaintProcessingNotice: "客服專員將盡快為您處理，如有需要會主動與您聯繫。",
  IssueCategory: "問題類別",
  LostItemDesc: "遺失物描述",
  DetailDescription: "詳細說明",
  RideCancelledDetail: "此行程已取消。如需乘車請重新預約，或聯絡客服協助。",
  OrderNumber: "訂單編號",
  CancellationTime: "取消時間",
  PickupLocation: "上車地點",
  DropoffLocation: "下車地點",
  SharePdfPreparing: "正在準備可分享的 PDF...",
  SharePdfReady: "PDF 已就緒，可以分享",
  SharePdf: "分享",
  ShareInProgress: "正在分享...",
  ShareFinished: "分享流程已完成",
  ShareCancelled: "已取消分享",
  ShareUnsupported: "此瀏覽器不支援檔案分享，請改用「下載 PDF」",
  ShareFailed: "分享失敗，請重試或改用「下載 PDF」",
  ShareRetry: "重試準備分享",
  LocationUpdatedAgo: (seconds: number) => `位置更新於 ${seconds} 秒前`,
  VehicleModelYear: (year: number) => `${year} 年出廠`,
  VehicleDoorCount: (count: number) => `${count} 門`,
  DriverInitial: "駕",
  FareBaseLabel: (kilometers: number) => `起程運價（${kilometers} 公里）`,
  FareDistanceLabel: (meters: number) => `續程運價（每 ${meters} 公尺）`,
  FareDelayLabel: (seconds: number) => `延滯計時（每 ${seconds} 秒）`,
  FareNightLabel: (start: string, end: string) => `夜間加成（${start}–${end}）`,
  FareNightValue: (amount: number) => `每趟加 NT$ ${amount}`,
  StarCount: (score: number) => `${score} 星`,
  RideUnavailableDetail: (code: string) =>
    `請稍後重新整理頁面。錯誤代碼：${code}`,
  PickupEta: (minutes: number | null) => `預計 ${minutes} 分鐘抵達`,
  PickupEtaDetail: (updatedAt: string, clock: string | null) =>
    `更新於 ${updatedAt} · 約 ${clock} 抵達`,
  DropoffEta: (clock: string | null) => `約 ${clock} 抵達目的地`,
  DropoffEtaDetail: (kilometers: string, updatedAt: string) =>
    `剩餘 ${kilometers} 公里 · 更新於 ${updatedAt}`,
  RouteDistance: (kilometers: string) => `約 ${kilometers} 公里`,
  RouteDuration: (minutes: number) => `約 ${minutes} 分鐘`,
  TripDistance: (kilometers: string) => `${kilometers} 公里`,
  TripDuration: (minutes: number) => `${minutes} 分鐘`,
};

export const enUS: LocalizedResource<typeof t> = {
  FareChangeRule:
    "The fare may change if you request a different destination or additional stops, or if a toll is legally payable. For a fixed-price ride, the amount payable at confirmation applies.",
  EstRouteAndFare: "Estimated route and fare",
  RetryOrContactSupport: "Try again later or contact customer support",
  FareChangeRuleShort:
    "The fare may change if you request a different destination or additional stops, or if a toll is legally payable.",
  PaymentStatus: "Payment status",
  EReceipt: "Electronic ride certificate",
  ReceiptPreparing: "Preparing your ride certificate",
  ReceiptNotGenerated:
    "The certificate has not been generated. You can read it again, but this page does not request reissuance from the backend.",
  CannotReadReceipt: "Unable to read the complete ride certificate",
  NoMockData:
    "Missing fields are not filled with demonstration data. Error code: ",
  RatingSubmitted: "Rating submitted",
  RatingPrefix: "You rated this ride ",
  RatingSuffix: " stars. Ratings cannot be changed after submission.",
  ServiceRating: "Service rating",
  RequiredMark: "*Required",
  PickStarScore: "Select a star rating",
  SubmitRating: "Submit rating",
  RatingUnavailable: "Rating is currently unavailable",
  LeaveComment: "Additional comments (optional)",
  NeedSupportContact: "Would you like customer support to contact you?",
  NeedSupportContactDetail:
    "Submitting with this enabled automatically creates a complaint case",
  TripSummary: "This ride",
  SummaryPickup: "Pickup",
  SummaryDropoff: "Destination",
  SummaryTime: "Time",
  SummaryPlateDriver: "License plate · driver",
  SummaryFare: "Fare",
  FareBreakdownCollapse: "Collapse ▴",
  FareBreakdownExpand: "Expand ▾",
  CertificateFootnote: (receiptNo: string) =>
    `Certificate number ${maskReceiptNo(receiptNo)} · personal data masked`,
  ThanksForRating: "Thank you for your rating",
  RatingHelps: "Your feedback helps us maintain service quality.",
  CannotContactDriver: "The driver cannot be contacted directly right now",
  RetryContactDriver: "Try contacting the driver again",
  ContactSupportInstead:
    "Contact customer support instead; we can help relay your message.",
  ContactSupportPhone: "Contact support: 02-2944-0985",
  SeatbeltReminder: "Keep your seat belt fastened throughout the ride",
  SeatbeltBoth: "Passengers in both front and rear seats must wear seat belts.",
  ReservationOnly: "This service accepts advance bookings only",
  AuthoritativeContact:
    "Use the contact and complaint information recorded for this ride",
  CancelRide: "Cancel ride",
  CancelFree: "No cancellation fee",
  CancelFreeDuringReassign: "No cancellation fee during reassignment",
  PublicFareLoading: "Loading public fares…",
  PublicFareUnavailable:
    "Public fares are currently unavailable. Please try again later.",
  ViewReceipt: "View electronic ride certificate",
  BackToHome: "Back to home",
  BackToRide: "Back to ride",
  Refresh: "Refresh",
  ContactSupport: "Contact support",
  Requote: "Get a new quote",
  NoConfirmBeforeQuote:
    "Your order will not be confirmed before the formal quote is ready",
  DispatchIncomplete: "Dispatch information is incomplete",
  CurrentRegulation:
    "This page discloses the current fares announced by the competent authority",
  ArrangingVehicle: "Arranging a suitable vehicle for you",
  WheelchairRequirement: "Wheelchair requirements",
  ArrangingAnother: "Arranging another vehicle for you",
  Unassigned: "Assignment cancelled",
  DriverContact: "Contact driver",
  // Shown inside the 26 px map marker.
  Vehicle: "Car",
  GettingDriverLocation: "Getting driver location",
  RideMap: "Ride map",
  PickupLabel: "Pickup: ",
  DropoffLabel: "Destination: ",
  LocationUpdated5sAgo: "Location updated 5 seconds ago",
  DriverLocationDelayed: "Driver location updates are slightly delayed",
  LiveRouteEstimateUnavailable:
    "Arrival time and remaining distance cannot currently be estimated",
  YourVehicleAndDriver: "Your vehicle and driver",
  LicenseValid: "Practice registration valid",
  ValidUntil: "· Valid until",
  ReviewsCount: "reviews",
  NewDriver: "New driver",
  NoReviewsYet: "No ride reviews yet",
  CurrentFareTable: "Current fare table",
  AlreadyEffective: "In effect",
  VersionInfo: (version: string, effectiveAt: string) => {
    const versionStamp = `Version ${version} · effective date ${effectiveAt}`;
    const effectiveDate = parsePublicFareEffectiveDate(effectiveAt);
    if (!effectiveDate) return versionStamp;
    const date = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(effectiveDate);
    return `Taxi fares announced by Taipei City Government (effective ${date}) · ${versionStamp}`;
  },
  FareChangeRuleTitle: "Fare change rules",
  Cancel: "Cancel",
  AppTitle: "SmartTransport",
  Loading: "Loading…",
  MyRides: "My rides",
  InProgress: "In progress",
  History: "History",
  NoRideHistory: "No ride history yet",
  WriteReview: "⭐ Leave a rating",
  ComplaintAndLostFound: "Complaints and lost-property form",
  FormSubmitted: "Form submitted",
  ComplaintPlaceholder:
    "Describe your issue. For lost property, describe the item…",
  Retry: "Try again",
  ComplaintServiceIssue: "Driver service quality",
  ComplaintFareIssue: "Fare issue",
  ComplaintLostItem: "Find lost property",
  ComplaintOther: "Other",
  LostItemPlaceholder: "Lost-item description",
  AgreeToContact:
    "I agree to customer support contacting me through 02-2944-0985 or the contact information I provided",
  ComplaintSubmitted: "Submitted",
  ConfirmSubmit: "Confirm submission",
  Submitting: "Submitting…",
  StarLabels: [
    "Very poor",
    "Unsatisfied",
    "Average",
    "Satisfied",
    "Very satisfied",
  ],
  RatingNotice:
    "Ratings cannot be changed after submission. They are shared anonymously with the driver and used to manage driver service quality.",
  DownloadPdf: "Download PDF",
  DownloadHtml: "Download HTML",
  EReceiptIframeTitle: "Electronic Receipt",
  CannotLoadReceiptDetails:
    "Unable to load the complete electronic receipt details",
  WellDone: "What went well? (select all that apply)",
  NeedsImprovement: "What could improve? (select all that apply)",
  DesignPending: "(Screen design pending)",
  RideCancelledThisTrip: "This ride was cancelled",
  RideCancelledNote: "The ride was cancelled. No subsequent charge was made.",
  RideHistory: "Ride records",
  NoActiveRides: "There are currently no ride records",
  BookRide: "Book a ride",
  ActiveRideTitle: "Ride in progress",
  ViewRide: "View ride",
  ComplaintReceived: "We have received your issue",
  ComplaintCaseNumber: "Complaint case number",
  ComplaintCaseReferenceHint:
    "Keep this case number. Provide it and the original ride information when contacting customer support.",
  ComplaintResultUnconfirmed:
    "No complaint case number has been received. Keep your original message and try again later.",
  ComplaintProcessingNotice:
    "Customer support will handle your issue as soon as possible and contact you if needed.",
  IssueCategory: "Issue category",
  LostItemDesc: "Lost-item description",
  DetailDescription: "Details",
  RideCancelledDetail:
    "This ride was cancelled. Make a new booking if you still need a ride, or contact customer support for help.",
  OrderNumber: "Order number",
  CancellationTime: "Cancellation time",
  PickupLocation: "Pickup location",
  DropoffLocation: "Destination",
  SharePdfPreparing: "Preparing a PDF to share…",
  SharePdfReady: "PDF ready to share",
  SharePdf: "Share",
  ShareInProgress: "Sharing…",
  ShareFinished: "Sharing completed",
  ShareCancelled: "Sharing cancelled",
  ShareUnsupported:
    "This browser does not support file sharing. Use Download PDF instead.",
  ShareFailed: "Sharing failed. Try again or use Download PDF.",
  ShareRetry: "Retry preparing the file to share",
  LocationUpdatedAgo: (seconds: number) =>
    `Location updated ${seconds} seconds ago`,
  VehicleModelYear: (year: number) => `Model year ${year}`,
  VehicleDoorCount: (count: number) => `${count} doors`,
  DriverInitial: "D",
  FareBaseLabel: (kilometers: number) => `Base fare (${kilometers} km)`,
  FareDistanceLabel: (meters: number) => `Distance fare (per ${meters} m)`,
  FareDelayLabel: (seconds: number) => `Delay fare (per ${seconds} seconds)`,
  FareNightLabel: (start: string, end: string) =>
    `Night surcharge (${start}–${end})`,
  FareNightValue: (amount: number) => `Additional NT$ ${amount} per trip`,
  StarCount: (score: number) => `${score} ${score === 1 ? "star" : "stars"}`,
  RideUnavailableDetail: (code: string) =>
    `Refresh the page later. Error code: ${code}`,
  PickupEta: (minutes: number | null) => `Arriving in ${minutes} min`,
  PickupEtaDetail: (updatedAt: string, clock: string | null) =>
    `Updated ${updatedAt} · Arriving around ${clock}`,
  DropoffEta: (clock: string | null) =>
    `Arriving at destination around ${clock}`,
  DropoffEtaDetail: (kilometers: string, updatedAt: string) =>
    `${kilometers} km remaining · Updated ${updatedAt}`,
  RouteDistance: (kilometers: string) => `About ${kilometers} km`,
  RouteDuration: (minutes: number) => `About ${minutes} min`,
  TripDistance: (kilometers: string) => `${kilometers} km`,
  TripDuration: (minutes: number) => `${minutes} min`,
};
