// airport-site-data.ts — data model for the per-bank credit-card airport-transfer
// website, ported faithfully from the design canvas
// `docs/05-ui/drts-design-canvas/bank-sites/at-config.js` + `at-app.js`.
// Numbers / 權益 are design placeholders, not real published programs.
// Operated by 智慧運輸科技 (Smart Transport Technology); banks are program owners.

export type AirportBankId = "acme" | "contoso" | "fabrikam" | "northwind";

export const AIRPORT_BANK_ORDER: AirportBankId[] = [
  "acme",
  "contoso",
  "fabrikam",
  "northwind",
];

export interface AirportBankColors {
  primary: string;
  primaryDark: string;
  accent: string;
  accentSoft: string;
  tint: string;
}

export interface AirportBank {
  id: AirportBankId;
  host: string;
  nameZh: string;
  nameEn: string;
  mark: string;
  co: AirportBankColors;
  serif: boolean;
  card: string;
  tier: string;
  tierEn: string;
  quota: { used: number; total: number };
  hero: string;
  heroSub: string;
  support: string;
  holder: { name: string; last4: string; nameEn: string };
  airports: [string, string];
  regions: string[];
  perks: string[];
}

export const AIRPORT_BANKS: Record<AirportBankId, AirportBank> = {
  acme: {
    id: "acme",
    host: "ride.acme.example",
    nameZh: "艾克米銀行",
    nameEn: "Acme Bank",
    mark: "艾克米",
    co: {
      primary: "#12428B",
      primaryDark: "#0A2A5E",
      accent: "#C29A4E",
      accentSoft: "#FBF4E4",
      tint: "#EEF2FA",
    },
    serif: true,
    card: "Elite Demo 世界卡",
    tier: "ELITE DEMO",
    tierEn: "ELITE DEMO PRIVILEGE",
    quota: { used: 3, total: 12 },
    hero: "世界卡禮賓，從家門到登機門。",
    heroSub: "Elite Demo 卡友機場接送服務。航班異動請主動聯絡客服。",
    support: "0800-000-101",
    holder: { name: "陳〇明", last4: "8842", nameEn: "CHEN, M." },
    airports: ["桃園 TPE", "松山 TSA"],
    regions: [
      "台北 · 新北 · 基隆",
      "桃園 · 新竹",
      "台中 · 彰化",
      "台南 · 高雄",
    ],
    perks: [
      "示意方案每年 12 趟接送",
      "示意方案可升等商務車 2 趟",
      "航班異動可洽客服",
    ],
  },
  contoso: {
    id: "contoso",
    host: "ride.contoso.example",
    nameZh: "康拓索銀行",
    nameEn: "Contoso Bank",
    mark: "康拓索",
    co: {
      primary: "#0B7A4B",
      primaryDark: "#075235",
      accent: "#B89048",
      accentSoft: "#F2F6EC",
      tint: "#EAF4EE",
    },
    serif: true,
    card: "Prism 世界卡",
    tier: "WORLD CARD",
    tierEn: "CUBE WORLD CARD",
    quota: { used: 2, total: 8 },
    hero: "樹我視界，接送每一段安心旅程。",
    heroSub:
      "Prism 世界卡專屬接送禮遇，從你出發那一刻就開始照顧。可在行程頁查看接送進度。",
    support: "0800-000-102",
    holder: { name: "林〇芸", last4: "6071", nameEn: "LIN, Y." },
    airports: ["桃園 TPE", "松山 TSA"],
    regions: [
      "台北 · 新北 · 基隆",
      "桃園 · 新竹",
      "台中 · 彰化",
      "台南 · 高雄",
    ],
    perks: ["示意方案每年 8 趟接送", "都會區優先派車", "航班異動可洽客服"],
  },
  fabrikam: {
    id: "fabrikam",
    host: "ride.fabrikam.example",
    nameZh: "法碧康銀行",
    nameEn: "Fabrikam Bank",
    mark: "法碧康",
    co: {
      primary: "#B0335F",
      primaryDark: "#7C2241",
      accent: "#C7A06A",
      accentSoft: "#FBEFF3",
      tint: "#F7EDF1",
    },
    serif: true,
    card: "星軌無限卡",
    tier: "INFINITE",
    tierEn: "INFINITE PRIVILEGE",
    quota: { used: 1, total: 6 },
    hero: "以太陽之名，照亮你的每段旅程。",
    heroSub: "星軌無限卡尊榮接送，專屬司機與商務車型，讓出發與返家都從容優雅。",
    support: "0800-000-103",
    holder: { name: "王〇婷", last4: "3308", nameEn: "WANG, T." },
    airports: ["桃園 TPE", "松山 TSA"],
    regions: [
      "台北 · 新北 · 基隆",
      "桃園 · 新竹",
      "台中 · 彰化",
      "台南 · 高雄",
    ],
    perks: [
      "示意方案每年 6 趟接送",
      "示意方案可升等商務車 1 趟",
      "24 小時尊榮客服",
    ],
  },
  northwind: {
    id: "northwind",
    host: "ride.northwind.example",
    nameZh: "北風銀行",
    nameEn: "Northwind Bank",
    mark: "NORTHWIND",
    co: {
      primary: "#D72631",
      primaryDark: "#9B1B22",
      accent: "#1F2630",
      accentSoft: "#FCEDED",
      tint: "#FBEDEE",
    },
    serif: false,
    card: "Northwind Signature 尊榮卡",
    tier: "SIGNATURE",
    tierEn: "NORTHWIND SIGNATURE",
    quota: { used: 4, total: 10 },
    hero: "Live more, Bank less — 從容啟程。",
    heroSub:
      "Northwind Signature 專屬機場接送，全程禮遇，從登機到入境都有人為你打點。",
    support: "0800-808-889",
    holder: { name: "張〇豪", last4: "1205", nameEn: "CHANG, H." },
    airports: ["桃園 TPE", "松山 TSA"],
    regions: [
      "台北 · 新北 · 基隆",
      "桃園 · 新竹",
      "台中 · 彰化",
      "台南 · 高雄",
    ],
    perks: [
      "示意方案每年 10 趟接送",
      "示意方案可升等商務車 3 趟",
      "專屬禮賓秘書",
    ],
  },
};

export interface AirportVehicle {
  id: "sedan" | "business" | "van";
  name: string;
  en: string;
  seats: string;
  luggage: string;
  models: string;
  note: string;
  fare: number;
  carName: string;
}

export const AIRPORT_VEHICLES: AirportVehicle[] = [
  {
    id: "sedan",
    name: "一般轎車",
    en: "Sedan",
    seats: "1–3 人",
    luggage: "2 件",
    models: "Toyota Camry / Altis 同級",
    note: "日常出行 · 標準權益",
    fare: 1580,
    carName: "Toyota Camry · ARJ-3120",
  },
  {
    id: "business",
    name: "商務車",
    en: "Business MPV",
    seats: "1–4 人",
    luggage: "3 件",
    models: "Toyota Alphard / Benz V-Class",
    note: "尊榮舒適 · 可升等",
    fare: 2280,
    carName: "Toyota Alphard · ARJ-7720",
  },
  {
    id: "van",
    name: "七人座休旅",
    en: "7-Seater",
    seats: "4–6 人",
    luggage: "6 件",
    models: "Hyundai Custin / Toyota Sienna",
    note: "家庭 · 多人 · 大行李",
    fare: 2680,
    carName: "Hyundai Custin · ARJ-5530",
  },
];

export interface AirportFeature {
  t: string;
  d: string;
  p: string;
}

export const AIRPORT_FEATURES: AirportFeature[] = [
  {
    t: "準時保證",
    d: "系統預先調度、精準預估到車時間，提前派車不誤機。",
    p: "M12 7v5l3 2M12 3a9 9 0 100 18 9 9 0 000-18z",
  },
  {
    t: "專業認證司機",
    d: "背景查核、定期訓練，平均評分 4.8 星以上。",
    p: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 4-6 8-6s8 2 8 6",
  },
  {
    t: "航班異動通報",
    d: "請向客服提供預約編號及新航班時間，待專人確認接送安排。",
    p: "M3 11l19-9-9 19-2-8z",
  },
  {
    t: "確認付款方式",
    d: "實際費用和付款方式請向發卡機構確認。",
    p: "M3 7h18v10H3zM3 11h18",
  },
  {
    t: "查看行程進度",
    d: "更新行程即可查看最新派車狀態與可用的司機位置。",
    p: "M12 21s7-5.4 7-11a7 7 0 10-14 0c0 5.6 7 11 7 11zM12 12a2 2 0 100-4 2 2 0 000 4z",
  },
  {
    t: "24 小時客服",
    d: "全程專人協助，行程異動與問題即時處理。",
    p: "M4 5h4l2 5-2.5 1.5a11 11 0 005 5L14 14l5 2v4a2 2 0 01-2 2A16 16 0 013 6a2 2 0 011-1z",
  },
];

export interface AirportStep {
  n: string;
  t: string;
  d: string;
}

export const AIRPORT_STEPS: AirportStep[] = [
  {
    n: "01",
    t: "驗證卡別資格",
    d: "請向發卡機構確認接送權益與實際剩餘趟次。",
  },
  {
    n: "02",
    t: "填寫行程資訊",
    d: "選擇去程或回程、航廈與航班、上車地點、用車時間與車型。",
  },
  {
    n: "03",
    t: "確認權益與費用",
    d: "畫面趟次與費用為模擬示意，請向發卡機構確認適用權益。",
  },
  {
    n: "04",
    t: "完成預約 · 派車",
    d: "請保留預約編號，到確認頁查看派車狀態與取消期限。",
  },
  {
    n: "05",
    t: "查看行程",
    d: "航班異動請主動回報客服，確認改期後再更新行程。",
  },
];

export interface AirportFaq {
  q: string;
  a: string;
}

export const AIRPORT_FAQ: AirportFaq[] = [
  {
    q: "機場接送如何計算免費趟次？",
    a: "此處顯示的趟次為模擬示意。實際可用趟次及取消後是否回補，請向發卡機構確認。",
  },
  {
    q: "需要提前多久預約？",
    a: "可預約時段請依方案及實際預約結果確認，尖峰或連假期間建議提早安排。",
  },
  {
    q: "航班延誤或提早，司機會等候嗎？",
    a: "請主動向客服回報航班及抵達時間。接送時間不會自動順延，等候安排和費用須由專人依方案確認。",
  },
  {
    q: "費用怎麼支付？",
    a: "展示金額僅供參考，實際收費方式請向發卡機構或客服確認。",
  },
  {
    q: "可以指定上車地點與舉牌嗎？",
    a: "可以。市區任一地址皆可指定上車；入境接送可勾選「舉牌服務」，司機將於入境大廳持您指定的名牌等候。",
  },
  {
    q: "如何取消或改期？",
    a: "請在預約確認頁或收據頁查看該筆期限，可取消時請按「取消此預約」。改期另有期限，請儘早聯絡客服，經確認後更新行程查看新時間。費用與權益依適用方案確認。",
  },
];

export function getAirportBank(slug: string | undefined): AirportBank | null {
  if (!slug) return null;
  const key = slug.toLowerCase() as AirportBankId;
  return AIRPORT_BANKS[key] ?? null;
}
