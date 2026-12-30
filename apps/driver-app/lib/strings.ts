import type { DriverLocale } from "./driver-locale";
import type { DriverTaskAction } from "@drts/contracts";
import type { TripPrimaryActionKey } from "./trip-workflow";

export const driverRouteTitles = {
  onboarding: "裝置啟用",
  jobs: "任務收件匣",
  trip: "行程作業台",
  sos: "安全求援",
  earnings: "收益儀表板",
  platformPresence: "平台上線狀態",
  shift: "班次與出勤",
  settings: "設定",
  academy: "學院",
} as const;

export const driverWorkforceStrings = {
  sectionTitle: "出勤與學習",
  sectionDescription: "查看課程與接單所需的訓練。",
  academyDetail: "查看課程、完成學習與確認訓練資格",
} as const;

export const driverTaskActionLabels: Record<DriverTaskAction, string> = {
  accept: "接受任務",
  reject: "婉拒任務",
  depart: "前往接送點",
  arrived_pickup: "回報已抵達",
  start: "開始行程",
  complete: "完成行程",
};

export const driverTripActionSuccessLabels: Record<
  TripPrimaryActionKey,
  string
> = {
  accept: "接受任務",
  depart: "前往接送點",
  arrived: "抵達上車點",
  start: "開始行程",
  complete: "完成行程",
};

export const driverForwardedTaskStatusLabels = {
  offered: "可接單",
  broadcasted: "廣播中",
  accept_pending: "等待平台確認",
  confirmed: "平台已確認",
  confirmed_by_platform: "平台已確認",
  lost_race: "其他司機已接",
  taken: "其他司機已接",
  cancelled: "平台取消",
  cancelled_by_platform: "平台取消",
  sync_failed: "同步異常",
} as const;

export const driverJobFilterOptions = [
  { label: "全部", value: "all" },
  { label: "待處理", value: "needs_action" },
  { label: "進行中", value: "in_progress" },
  { label: "平台結案", value: "platform_closed" },
  { label: "需同步", value: "sync_issue" },
] as const;

export const driverEarningsPeriodOptions = [
  { label: "今日", value: "today" },
  { label: "本週", value: "week" },
  { label: "本月", value: "month" },
] as const;

export const driverIncidentSituations = [
  { id: "passenger_conflict", label: "乘客衝突" },
  { id: "traffic_collision", label: "交通事故" },
  { id: "vehicle_breakdown", label: "車輛故障" },
  { id: "medical_emergency", label: "醫療緊急" },
  { id: "route_threat", label: "路線威脅" },
  { id: "other", label: "其他" },
] as const;

export const driverActivationSteps = [
  {
    title: "裝置註冊",
    description:
      "點選核可簡訊或 Email 裡的啟用連結，或輸入車隊登記的手機號碼和六位數註冊碼。",
    state: "active",
  },
  {
    title: "身份確認",
    description: "確認這支手機登入您的司機帳號",
    state: "pending",
  },
  {
    title: "上班打卡",
    description: "打卡後就能接車隊派單",
    state: "pending",
  },
] as const;

// Taiwan has no daylight saving time, so UTC+8 is always local time.
export function getTaipeiGreeting(
  now: Date = new Date(),
  locale: DriverLocale = "zh-TW",
): string {
  const hour = (now.getUTCHours() + 8) % 24;
  if (hour >= 4 && hour < 11) {
    return locale === "en" ? "Good morning" : "早安";
  }
  if (hour >= 11 && hour < 18) {
    return locale === "en" ? "Good afternoon" : "午安";
  }
  return locale === "en" ? "Good evening" : "晚安";
}

export const driverSaveStatusLabels = {
  saving: { label: "儲存中…", variant: "info" },
  dirty: { label: "尚有未儲存變更", variant: "warning" },
  saved: { label: "已儲存", variant: "success" },
  error: { label: "儲存失敗", variant: "danger" },
  idle: { label: "尚未變更", variant: "default" },
} as const;

export const driverStrings = {
  common: {
    refresh: "重新整理",
    retry: "重新整理",
    all: "全部",
    notUpdatedYet: "尚無更新",
    requestFailed: "要求失敗",
    loading: "載入中…",
  },
  onboarding: {
    heroEyebrow: "下一步動作",
    title: "裝置啟用",
    description: "連線車隊管理系統，啟用後此裝置可接收派單與平台訂單。",
    deviceNameLabel: "裝置名稱",
    deviceNamePlaceholder: "例如：我的手機",
    registerDevice: "註冊此裝置",
    registerDeviceLoading: "配置中…",
    activating: "正在驗證並啟用此裝置…",
    invalidLink:
      "啟用連結無效。請重新點選原簡訊或 Email 裡的連結，或手動輸入車隊登記的手機號碼和六位數註冊碼。",
    alreadySignedIn: "此裝置已有司機登入。如需綁定其他帳號，請先在設定登出。",
    manualRegistration: "手動輸入註冊碼",
    workspaceGreetingTitle: "工作台",
    platformSectionEyebrow: "平台連線",
    platformSectionTitle: "平台就緒狀態",
    quickLinksEyebrow: "快速入口",
    quickLinksTitle: "工作捷徑",
    quickLinkLabels: {
      jobs: "任務",
      trip: "行程",
      platform: "平台",
      shift: "班次",
      earnings: "收入",
      settings: "設定",
    },
    quickLinkHelpers: {
      trip: "目前行程",
      platform: "平台接單狀態",
      shift: "班次與出勤",
      earnings: "今日收益",
      settings: "帳號與綁定",
    },
    footerActions: {
      sos: "安全求援",
      refresh: "重新整理",
    },
    kpis: {
      pending: "待處理",
      shift: "班次",
      online: "已上線",
    },
    seeAll: "全部",
  },
  jobs: {
    title: "任務",
    subtitle: "同步收件匣",
    heroTitle: "任務",
    routeLocked: "路線鎖定",
    fixedFare: "固定車資",
    nextStep: "下一步",
    openTripWorkspace: "開啟行程作業",
    openCurrentTrip: "開啟目前行程",
    kpis: {
      total: "總計",
      needsAction: "需動作",
      external: "外部平台",
    },
    actionStateLabels: {
      action_required: "待司機處理",
      awaiting_platform: "等待平台回覆",
      in_progress: "進行中",
      blocked: "需派車台處理",
      completed: "已完成",
      read_only: "僅供查看",
    },
  },
  trip: {
    title: "行程作業台",
    subtitle: "同步目前指派的行程與狀態",
    routeLocked: "路線鎖定",
    waypointVisits: {
      title: "停靠站進度",
      arrive: "抵達",
      depart: "離開",
      hint: "依路線順序回報每站抵達與離站，最後抵達下車點後才能完成行程。",
      unavailable: "停靠站資料尚未完整同步，請重新整理後再回報。",
      completionBlocked: "請先依序完成所有停靠站的抵達與離站回報。",
    },
    fulfillment: {
      title: "服務行程資訊",
      notProvided: "未提供",
      direction: "接送方向",
      pickup: "接機",
      dropoff: "送機",
      flightNo: "航班",
      terminal: "航廈",
      luggageCount: "行李件數",
      contactRole: "接車聯絡角色",
      bookerContact: "叫車聯絡人",
      passengerContact: "乘車聯絡人",
      contactName: "接車聯絡人姓名",
      contactPhone: "接車聯絡電話",
      passengerCount: "乘車人數",
      luggageSize: "行李尺寸",
      standardLuggage: "標準",
      oversizedLuggage: "超規",
      groupCode: "團體代碼",
      groupSize: "團體人數",
      meetingPoint: "集合地點",
      itineraryLink: "行程連結",
      rosterPassengers: "旅客名單",
      guideName: "領隊／導遊聯絡人",
      guidePhone: "領隊／導遊電話",
      plannedStops: "規劃停靠點（非導航路線）",
      signage: "舉牌文字",
      claimNumber: "理賠案件編號",
      claimantName: "代步使用人",
      replacementVehicleClass: "代步車型",
      replacementStart: "代步起始",
      replacementEnd: "代步結束",
      caseHandler: "案件聯絡人",
    },
    actualFare: {
      title: "實際車資（新臺幣元）",
      hint: "請填寫本次行程實際發生的四項車資；全空可沿用原完單方式。若填寫，四項皆須明示，沒有發生的項目請填 0。",
      placeholder: "例如 35 或 35.50",
      aggregateHint: "填寫四項車資時，請另行明示實際總額。",
      fixedPriceHint: "固定價行程沿用訂單核定車資。",
      invalidTitle: "實際車資尚未填妥",
      fields: {
        startMinor: "實際起步費",
        distanceMinor: "實際里程費",
        delayMinor: "實際延滯費",
        nightMinor: "實際夜間加成",
        aggregate: "實際車資總額",
      },
      errors: {
        partial: "請填齊四項實際車資；未發生的項目請明示填 0。",
        invalid: "車資須為非負金額，最多兩位小數，且不可超出可保存範圍。",
        overflow: "四項車資合計超出可保存範圍，請核對實際金額。",
        aggregate: "請另行填寫有效的實際車資總額，最多兩位小數。",
        fixedFare: "訂單核定車資無法使用，請先重新整理行程。",
      },
    },
    sections: {
      availableActions: "可用操作與邊界",
      statusMetrics: "行程狀態與度量",
      compliance: "合規檢查",
      completionProof: "完單佐證",
    },
  },
  platformPresence: {
    title: "平台連線",
    subtitle: "檢查可接單平台狀態",
    managedByDrts: "車隊派單",
    external: "外部",
    // Nothing in the product binds an external platform account yet.
    noInAppBinding:
      "目前無法在 App 內綁定外部平台。車隊派單不用綁定，上班打卡後就能接單。",
    kpis: {
      available: "可接單",
      online: "上線中",
      attention: "需動作",
    },
    sectionTitle: "逐平台狀態",
  },
  earnings: {
    title: "收入",
    loadingSubtitle: "載入收益資料中",
    periodEyebrow: "結算期間",
    emptyPeriod: "這段期間還沒有收入。",
    metrics: {
      gross: "毛收",
      serviceFee: "平台抽成",
      external: "外部平台",
      pendingPayout: "待撥款",
    },
    sections: {
      ownedSettlement: "車隊結算",
      platformSettlement: "平台入帳",
      referenceOnly: "僅供參考",
      platformNote: "其他平台金額僅供參考，以該平台入帳為準。",
      platformBreakdown: "平台分項",
      monthlyStatements: "月結報表",
    },
    statement: {
      view: "查看明細",
      close: "收起明細",
      download: "下載對帳單",
      loading: "載入對帳單明細中…",
      opening: "更新並開啟下載連結中…",
      retry: "重新載入明細",
      errorTitle: "暫時無法讀取對帳單",
      errorFallback: "對帳單載入失敗，請重新載入後再試。",
      listError: "月結報表讀取失敗，其他收益資料仍可查看。",
      listRetry: "重新載入月結報表",
      receipt: "收據號碼",
      order: "訂單",
      gross: "毛收",
      fee: "平台抽成",
      subsidy: "補貼",
      net: "淨收入",
      lineItems: "逐趟明細",
      noLines: "此對帳單沒有逐趟明細。",
      reimbursement: "需代墊核銷",
      missing: "目前沒有可下載的報表，請重新載入明細後再試。",
      expired: "下載連結已過期，請重新載入後再試。",
      unavailable: "目前無法使用下載連結，請重新載入後再試。",
      downloadError: "無法開啟下載連結，請再試一次。",
      downloadHint: "下載會開啟目前有效的報表連結。",
    },
  },
  shift: {
    title: "班次",
    punchIn: "上線打卡",
    punchOut: "下線打卡",
  },
  settings: {
    title: "設定",
    surname: {
      label: "姓氏（自行提供）",
      placeholder: "尚未提供；請自行輸入姓氏",
      help: "可填寫複姓或外文姓氏，不會從姓名推定；此資料不代表身分或法律驗證。已保存的姓氏目前不能清空。",
      errors: {
        blank: "姓氏不可只含空白；尚未提供時可保留空欄。",
        clear: "已保存的姓氏不能清空；請保留原值或填寫正確姓氏。",
      },
    },
    sections: {
      identity: "司機身份",
      emergency: "緊急聯絡人",
      preferences: "偏好設定",
      bindings: "平台帳號綁定",
      misc: "其他",
    },
    utilityLabels: {
      emergencyContact: "緊急聯絡人",
      aboutDevice: "關於本機",
      viewEarnings: "查看收益",
      logout: "登出",
    },
  },
  components: {
    routeDisplay: {
      eyebrow: "行程路線",
      title: "路線資訊",
      locked: "路線鎖定",
      pickup: "上車點",
      dropoff: "下車點",
      waypoint: "途經點",
      noRouteData: "目前沒有可顯示的路線資料。",
      editRoute: "編輯路線",
    },
    platformTaskBadge: {
      ownedTitle: "車隊派單",
      ownedAuthority: "本地可操作",
      forwardedTitlePrefix: "平台主導 · ",
      forwardedAuthority: "來源平台規則生效",
    },
  },
} as const;

export const driverAuthStrings = {
  states: {
    not_provisioned: {
      title: "裝置未啟用",
      badge: "未配置",
      description: "連線車隊管理系統，啟用後此裝置可接收派單與平台訂單。",
      action: "註冊此裝置",
    },
    session_expired: {
      title: "裝置憑證已過期",
      badge: "憑證失效",
      description: "登入已過期。請向車隊索取新的啟用通知，重新綁定這支手機。",
      action: "重新綁定裝置",
    },
    device_revoked: {
      title: "裝置綁定已撤銷",
      badge: "憑證撤銷",
      description:
        "這支手機已登出。請向車隊索取新的啟用通知。未上傳的完單照片仍會保留。",
      action: "重新註冊裝置",
    },
    driver_suspended: {
      title: "司機帳號已被停權",
      badge: "帳號停權",
      description:
        "您的司機帳號目前停權或證件審核未通過，暫時無法接單。請聯絡車隊。",
      action: "聯絡車隊管理員",
    },
  },
  devices: {
    title: "裝置與身份綁定",
    subtitle: "登出後，請向車隊索取新的啟用通知，再重新綁定這支手機。",
    statusLabel: "綁定狀態",
    issuedAtLabel: "核發時間",
    rebindAction: "重新綁定裝置",
    revokeAction: "登出並撤銷裝置",
    offlineProofNotice: "登出不會刪除還沒上傳的完單照片。",
  },
} as const;

const driverStringResourcesZh = {
  driverRouteTitles,
  driverWorkforceStrings,
  driverTaskActionLabels,
  driverTripActionSuccessLabels,
  driverForwardedTaskStatusLabels,
  driverJobFilterOptions,
  driverEarningsPeriodOptions,
  driverIncidentSituations,
  driverActivationSteps,
  driverSaveStatusLabels,
  driverStrings,
  driverAuthStrings,
} as const;

type DriverLocalizedResource<T> = T extends string
  ? string
  : T extends readonly unknown[]
    ? { readonly [K in keyof T]: DriverLocalizedResource<T[K]> }
    : T extends object
      ? {
          [K in keyof T]: K extends "id" | "value" | "state" | "variant"
            ? T[K]
            : DriverLocalizedResource<T[K]>;
        }
      : T;

const driverStringResourcesEn = {
  driverRouteTitles: {
    onboarding: "Device activation",
    jobs: "Task inbox",
    trip: "Trip workspace",
    sos: "Safety assistance",
    earnings: "Earnings dashboard",
    platformPresence: "Platform availability",
    shift: "Shifts and attendance",
    settings: "Settings",
    academy: "Academy",
  } as const,
  driverWorkforceStrings: {
    sectionTitle: "Attendance and learning",
    sectionDescription:
      "View courses and the training required to accept tasks.",
    academyDetail:
      "View courses, complete learning and check training eligibility",
  } as const,
  driverTaskActionLabels: {
    accept: "Accept task",
    reject: "Decline task",
    depart: "Head to pickup",
    arrived_pickup: "Report arrival",
    start: "Start trip",
    complete: "Complete trip",
  },
  driverTripActionSuccessLabels: {
    accept: "Accept task",
    depart: "Head to pickup",
    arrived: "Arrive at pickup",
    start: "Start trip",
    complete: "Complete trip",
  },
  driverForwardedTaskStatusLabels: {
    offered: "Available",
    broadcasted: "Broadcasting",
    accept_pending: "Awaiting platform confirmation",
    confirmed: "Confirmed by platform",
    confirmed_by_platform: "Confirmed by platform",
    lost_race: "Accepted by another driver",
    taken: "Accepted by another driver",
    cancelled: "Cancelled by platform",
    cancelled_by_platform: "Cancelled by platform",
    sync_failed: "Synchronization issue",
  } as const,
  driverJobFilterOptions: [
    { label: "All", value: "all" },
    { label: "Pending", value: "needs_action" },
    { label: "In progress", value: "in_progress" },
    { label: "Closed by platform", value: "platform_closed" },
    { label: "Needs synchronization", value: "sync_issue" },
  ] as const,
  driverEarningsPeriodOptions: [
    { label: "Today", value: "today" },
    { label: "This week", value: "week" },
    { label: "This month", value: "month" },
  ] as const,
  driverIncidentSituations: [
    { id: "passenger_conflict", label: "Passenger conflict" },
    { id: "traffic_collision", label: "Traffic accident" },
    { id: "vehicle_breakdown", label: "Vehicle breakdown" },
    { id: "medical_emergency", label: "Medical emergency" },
    { id: "route_threat", label: "Route threat" },
    { id: "other", label: "Other" },
  ] as const,
  driverActivationSteps: [
    {
      title: "Register device",
      description:
        "Tap the activation link in your approval text or email, or enter the phone number registered with your fleet and the six-digit code.",
      state: "active",
    },
    {
      title: "Verify identity",
      description: "Confirm this phone is signed into your driver account",
      state: "pending",
    },
    {
      title: "Clock in",
      description: "Clock in to start receiving fleet dispatches",
      state: "pending",
    },
  ] as const,
  driverSaveStatusLabels: {
    saving: { label: "Saving…", variant: "info" },
    dirty: { label: "Unsaved changes", variant: "warning" },
    saved: { label: "Saved", variant: "success" },
    error: { label: "Save failed", variant: "danger" },
    idle: { label: "No changes", variant: "default" },
  } as const,
  driverStrings: {
    common: {
      refresh: "Refresh",
      retry: "Refresh",
      all: "All",
      notUpdatedYet: "No update yet",
      requestFailed: "Request failed",
      loading: "Loading…",
    },
    onboarding: {
      heroEyebrow: "Next action",
      title: "Device activation",
      description:
        "Connect to the fleet management system. Once activated, this device can receive dispatches and platform orders.",
      deviceNameLabel: "Device name",
      deviceNamePlaceholder: "For example: My phone",
      registerDevice: "Register this device",
      registerDeviceLoading: "Provisioning…",
      activating: "Verifying and activating this device…",
      invalidLink:
        "This activation link is invalid. Reopen the link in the original text or email, or enter the phone number registered with your fleet and the six-digit code.",
      alreadySignedIn:
        "A driver is already signed in on this device. To switch accounts, sign out in Settings first.",
      manualRegistration: "Enter registration code manually",
      workspaceGreetingTitle: "Workspace",
      platformSectionEyebrow: "Platform connections",
      platformSectionTitle: "Platform readiness",
      quickLinksEyebrow: "Quick access",
      quickLinksTitle: "Work shortcuts",
      quickLinkLabels: {
        jobs: "Tasks",
        trip: "Trip",
        platform: "Platforms",
        shift: "Shift",
        earnings: "Earnings",
        settings: "Settings",
      },
      quickLinkHelpers: {
        trip: "Current trip",
        platform: "Platform status",
        shift: "Shifts and attendance",
        earnings: "Today's earnings",
        settings: "Account and bindings",
      },
      footerActions: {
        sos: "Safety assistance",
        refresh: "Refresh",
      },
      kpis: {
        pending: "Pending",
        shift: "Shift",
        online: "Online",
      },
      seeAll: "All",
    },
    jobs: {
      title: "Tasks",
      subtitle: "Synchronized inbox",
      heroTitle: "Tasks",
      routeLocked: "Route locked",
      fixedFare: "Fixed fare",
      nextStep: "Next step",
      openTripWorkspace: "Open trip workspace",
      openCurrentTrip: "Open current trip",
      kpis: {
        total: "Total",
        needsAction: "Needs action",
        external: "External platforms",
      },
      actionStateLabels: {
        action_required: "Awaiting driver action",
        awaiting_platform: "Awaiting platform response",
        in_progress: "In progress",
        blocked: "Needs dispatch assistance",
        completed: "Completed",
        read_only: "View only",
      },
    },
    trip: {
      title: "Trip workspace",
      subtitle: "Synchronize the currently assigned trip and its status",
      routeLocked: "Route locked",
      waypointVisits: {
        title: "Stop progress",
        arrive: "Arrive",
        depart: "Depart",
        hint: "Report arrival and departure at each stop in route order. Complete the trip only after arriving at the final drop-off.",
        unavailable:
          "Stop details have not fully synchronized. Refresh before reporting progress.",
        completionBlocked:
          "Complete all required stop arrival and departure reports in order first.",
      },
      fulfillment: {
        title: "Service trip information",
        notProvided: "Not provided",
        direction: "Transfer direction",
        pickup: "Airport pickup",
        dropoff: "Airport drop-off",
        flightNo: "Flight",
        terminal: "Terminal",
        luggageCount: "Luggage count",
        contactRole: "Pickup contact role",
        bookerContact: "Booking contact",
        passengerContact: "Passenger contact",
        contactName: "Pickup contact name",
        contactPhone: "Pickup contact phone",
        passengerCount: "Passenger count",
        luggageSize: "Luggage size",
        standardLuggage: "Standard",
        oversizedLuggage: "Oversized",
        groupCode: "Group code",
        groupSize: "Group size",
        meetingPoint: "Meeting point",
        itineraryLink: "Itinerary link",
        rosterPassengers: "Passenger roster",
        guideName: "Tour leader / guide contact",
        guidePhone: "Tour leader / guide phone",
        plannedStops: "Planned stops (not the navigation route)",
        signage: "Greeting sign text",
        claimNumber: "Claim case number",
        claimantName: "Replacement vehicle user",
        replacementVehicleClass: "Replacement vehicle class",
        replacementStart: "Replacement start",
        replacementEnd: "Replacement end",
        caseHandler: "Case contact",
      },
      actualFare: {
        title: "Actual fare (TWD)",
        hint: "Enter the four actual fare components for this trip. Leave all fields blank to use the existing completion method. If entering a fare, specify all four components and enter 0 for any component that did not occur.",
        placeholder: "For example: 35 or 35.50",
        aggregateHint:
          "When entering all four fare components, also specify the actual total separately.",
        fixedPriceHint: "Fixed-price trips use the fare approved on the order.",
        invalidTitle: "Actual fare is incomplete",
        fields: {
          startMinor: "Actual starting fare",
          distanceMinor: "Actual distance fare",
          delayMinor: "Actual waiting fare",
          nightMinor: "Actual night surcharge",
          aggregate: "Actual fare total",
        },
        errors: {
          partial:
            "Enter all four actual fare components. Enter 0 for a component that did not occur.",
          invalid:
            "Fares must be non-negative amounts with no more than two decimal places and within the supported storage range.",
          overflow:
            "The four fare components exceed the supported storage range. Check the actual amounts.",
          aggregate:
            "Enter a valid actual fare total separately, with no more than two decimal places.",
          fixedFare:
            "The approved order fare is unavailable. Refresh the trip first.",
        },
      },
      sections: {
        availableActions: "Available actions and limits",
        statusMetrics: "Trip status and metrics",
        compliance: "Compliance checks",
        completionProof: "Completion evidence",
      },
    },
    platformPresence: {
      title: "Platform connections",
      subtitle: "Check which platforms can accept tasks",
      managedByDrts: "Fleet dispatch",
      external: "External",
      noInAppBinding:
        "External platforms cannot be bound in the app yet. Fleet dispatch needs no binding—clock in to accept tasks.",
      kpis: {
        available: "Available",
        online: "Online",
        attention: "Needs action",
      },
      sectionTitle: "Status by platform",
    },
    earnings: {
      title: "Earnings",
      loadingSubtitle: "Loading earnings",
      periodEyebrow: "Settlement period",
      emptyPeriod: "No earnings in this period yet.",
      metrics: {
        gross: "Gross earnings",
        serviceFee: "Platform fee",
        external: "External platforms",
        pendingPayout: "Pending payout",
      },
      sections: {
        ownedSettlement: "Fleet settlement",
        platformSettlement: "Platform payout",
        referenceOnly: "Reference only",
        platformNote:
          "Other platform amounts are for reference only; refer to that platform's payout.",
        platformBreakdown: "Platform breakdown",
        monthlyStatements: "Monthly statements",
      },
      statement: {
        view: "View details",
        close: "Hide details",
        download: "Download statement",
        loading: "Loading statement details…",
        opening: "Refreshing and opening the download link…",
        retry: "Reload details",
        errorTitle: "Statement temporarily unavailable",
        errorFallback:
          "The statement could not be loaded. Reload and try again.",
        listError:
          "Monthly statements could not be read. Other earnings remain available.",
        listRetry: "Reload monthly statements",
        receipt: "Receipt number",
        order: "Order",
        gross: "Gross earnings",
        fee: "Platform fee",
        subsidy: "Subsidy",
        net: "Net earnings",
        lineItems: "Trip line items",
        noLines: "This statement has no trip line items.",
        reimbursement: "Reimbursement required",
        missing:
          "No statement is currently available to download. Reload the details and try again.",
        expired: "The download link has expired. Reload and try again.",
        unavailable:
          "The download link is currently unavailable. Reload and try again.",
        downloadError:
          "The download link could not be opened. Please try again.",
        downloadHint: "The download opens the currently valid statement link.",
      },
    },
    shift: {
      title: "Shift",
      punchIn: "Clock in and go online",
      punchOut: "Clock out and go offline",
    },
    settings: {
      title: "Settings",
      surname: {
        label: "Surname (self-reported)",
        placeholder: "Not provided; enter your surname",
        help: "Compound and non-Chinese surnames are accepted and are not inferred from your full name. This information does not establish identity or legal verification. A saved surname cannot currently be cleared.",
        errors: {
          blank:
            "A surname cannot contain only spaces. Leave it empty if you have not provided one.",
          clear:
            "A saved surname cannot be cleared. Keep the original value or enter the correct surname.",
        },
      },
      sections: {
        identity: "Driver identity",
        emergency: "Emergency contact",
        preferences: "Preferences",
        bindings: "Platform account bindings",
        misc: "Other",
      },
      utilityLabels: {
        emergencyContact: "Emergency contact",
        aboutDevice: "About this device",
        viewEarnings: "View earnings",
        logout: "Log out",
      },
    },
    components: {
      routeDisplay: {
        eyebrow: "Trip route",
        title: "Route information",
        locked: "Route locked",
        pickup: "Pickup",
        dropoff: "Drop-off",
        waypoint: "Waypoint",
        noRouteData: "No route information is currently available.",
        editRoute: "Edit route",
      },
      platformTaskBadge: {
        ownedTitle: "Fleet dispatch",
        ownedAuthority: "Local actions available",
        forwardedTitlePrefix: "Platform-controlled · ",
        forwardedAuthority: "Source platform rules apply",
      },
    },
  } as const,
  driverAuthStrings: {
    states: {
      not_provisioned: {
        title: "Device not activated",
        badge: "Not provisioned",
        description:
          "Connect to the fleet management system. Once activated, this device can receive dispatches and platform orders.",
        action: "Register this device",
      },
      session_expired: {
        title: "Device credentials expired",
        badge: "Credentials expired",
        description:
          "Your sign-in has expired. Ask your fleet for a new activation message to register this phone again.",
        action: "Rebind device",
      },
      device_revoked: {
        title: "Device binding revoked",
        badge: "Credentials revoked",
        description:
          "This phone has been signed out. Ask your fleet for a new activation message. Your unsent completion photos are saved on this phone.",
        action: "Register device again",
      },
      driver_suspended: {
        title: "Driver account suspended",
        badge: "Account suspended",
        description:
          "Your driver account is currently suspended or document review did not pass, so you cannot accept tasks. Contact your fleet.",
        action: "Contact fleet administrator",
      },
    },
    devices: {
      title: "Device and identity binding",
      subtitle:
        "After signing out, ask your fleet for a new activation message to register this phone again.",
      statusLabel: "Binding status",
      issuedAtLabel: "Issued at",
      rebindAction: "Rebind device",
      revokeAction: "Log out and revoke device",
      offlineProofNotice:
        "Logging out will not delete unsent completion photos.",
    },
  } as const,
} as const satisfies DriverLocalizedResource<typeof driverStringResourcesZh>;

export function getDriverStringResources(
  locale: DriverLocale = "zh-TW",
): DriverLocalizedResource<typeof driverStringResourcesZh> {
  return locale === "en" ? driverStringResourcesEn : driverStringResourcesZh;
}
