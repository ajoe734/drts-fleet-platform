import { createRequire } from "node:module";
import { dirname } from "node:path";

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../../../apps/api/src/common/api-envelope";
import { CertificateSupportService } from "../../../../apps/api/src/modules/certificate-support/certificate-support.service";
import { renderCertificateArtifact } from "../../../../apps/api/src/modules/certificate-support/certificate-artifact.renderer";
import type {
  CertificateSupportRow,
  CertificateSupportView,
} from "../../../../apps/api/src/modules/certificate-support/certificate-support.types";

const mockCertificateView: CertificateSupportView = {
  certificateId: "cert-2026-001",
  orderId: "order-test-001",
  certificateNo: "RC-2026-0913-001",
  certificateVersion: "v2",
  state: "available",
  fareMinor: 45000,
  currency: "NTD",
  issuedAt: "2026-09-13T08:00:00.000Z",
  tripId: "trip-test-001",
  plateNo: "TDC-8899",
  pickupAt: "2026-09-13T07:15:00.000Z",
  dropoffAt: "2026-09-13T07:55:00.000Z",
  travelDurationSeconds: 2400,
  routeSummary: "臺北車站東三門 → 內湖科技園區瑞光路",
  distanceMeters: 11200,
  tollMinor: 0,
  consumerServicePhone: "0800-090-000",
  authorityComplaintPhone: "1999",
  htmlUrl: "/certificates/cert-2026-001.html",
  pdfUrl: "/certificates/cert-2026-001.pdf",
  supersededByCertificateId: null,
  artifactBlockers: [],
  regeneration: {
    enabled: false,
    reasonCode: null,
  },
};

const mockCertificateRow: CertificateSupportRow = {
  receiptId: "cert-2026-001",
  orderId: "order-test-001",
  receiptNo: "RC-2026-0913-001",
  receiptVersion: 2,
  isCurrent: true,
  supersedesReceiptId: null,
  regenerationIdempotencyKey: null,
  regeneratedByActorId: null,
  regenerationReason: null,
  regenerationAuditId: null,
  amountMinor: 45000,
  currency: "NTD",
  issuedAt: "2026-09-13T08:00:00.000Z",
  record: {
    tripId: "trip-test-001",
    plateNo: "TDC-8899",
    pickupAt: "2026-09-13T07:15:00.000Z",
    dropoffAt: "2026-09-13T07:55:00.000Z",
    travelDurationSeconds: 2400,
    routeSummary: "臺北車站東三門 → 內湖科技園區瑞光路",
    distanceMeters: 11200,
    tollMinor: 0,
    consumerServicePhone: "0800-090-000",
    authorityComplaintPhone: "1999",
    certificateVersion: "v2",
    htmlUrl: "/certificates/cert-2026-001.html",
    pdfUrl: "/certificates/cert-2026-001.pdf",
  },
};

function createCertificateService(rows: CertificateSupportRow[] = [mockCertificateRow]) {
  const repository = {
    isEnabled: vi.fn(() => true),
    list: vi.fn(async () => rows),
    findById: vi.fn(async (id: string) =>
      rows.find((r) => r.receiptId === id || r.receiptNo === id) ?? null,
    ),
  };
  return {
    repository,
    service: new CertificateSupportService(repository as never),
  };
}

describe("C098: 多元計程車電子證明 HTML/PDF 渲染與下載驗收", () => {
  it("專屬渲染器產製合法繁中 HTML 證明檔，具備完整路徑、車牌、金額與免責說明", () => {
    const artifact = renderCertificateArtifact(mockCertificateView, "html");

    expect(artifact.contentType).toBe("text/html; charset=utf-8");
    expect(artifact.fileName).toBe("RC-2026-0913-001.html");

    const html = artifact.buffer.toString("utf-8");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("RC-2026-0913-001 電子乘車證明");
    expect(html).toContain("TDC-8899");
    expect(html).toContain("臺北車站東三門 → 內湖科技園區瑞光路");
    expect(html).toContain("NTD 450");
    expect(html).toContain("0800-090-000");
    expect(html).toContain("1999");
    expect(html).toContain("本文件由已保存的 canonical 電子乘車證明紀錄產生。");
  });

  it("專屬渲染器產製真 PDF-1.7 格式證明檔，內含 MSung-Light CJK CIDFont 與 XMP 中繼資料", () => {
    const artifact = renderCertificateArtifact(mockCertificateView, "pdf");

    expect(artifact.contentType).toBe("application/pdf");
    expect(artifact.fileName).toBe("RC-2026-0913-001.pdf");

    const pdfBuffer = artifact.buffer;
    const pdfHeader = pdfBuffer.subarray(0, 8).toString("utf-8");
    expect(pdfHeader).toContain("%PDF-1.7");

    const pdfString = pdfBuffer.toString("binary");
    // 驗證內嵌 CJK CIDFont 定義
    expect(pdfString).toContain("/BaseFont /MSung-Light");
    expect(pdfString).toContain("/Encoding /UniCNS-UTF16-H");
    expect(pdfString).toContain("/CIDFontType0");
    expect(pdfString).toContain("/Registry (Adobe) /Ordering (CNS1)");

    // 驗證 XMP 元數據區塊
    expect(pdfString).toContain("<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">");
    expect(pdfString).toContain("drts:certificateId=\"cert-2026-001\"");
    expect(pdfString).toContain("drts:orderId=\"order-test-001\"");
    expect(pdfString).toContain("drts:tripId=\"trip-test-001\"");
    expect(pdfString).toContain("%%EOF");
  });

  it("透過 CertificateSupportService 下載有效證明檔案 (available / superseded)", async () => {
    const { service } = createCertificateService();

    // 1. 下載 HTML 證明
    const htmlArtifact = await service.getArtifact("cert-2026-001", "html");
    expect(htmlArtifact.contentType).toBe("text/html; charset=utf-8");
    expect(htmlArtifact.fileName).toBe("RC-2026-0913-001.html");

    // 2. 下載 PDF 證明
    const pdfArtifact = await service.getArtifact("cert-2026-001", "pdf");
    expect(pdfArtifact.contentType).toBe("application/pdf");
    expect(pdfArtifact.fileName).toBe("RC-2026-0913-001.pdf");
    expect(pdfArtifact.buffer.subarray(0, 8).toString("utf-8")).toContain("%PDF-1.7");
  });

  it("負向狀態防禦：未備妥或無效狀態之證明檔請求時拋出 409 CONFLICT", async () => {
    const unreadyRow: CertificateSupportRow = {
      ...mockCertificateRow,
      receiptId: "cert-unready-001",
      record: {
        ...mockCertificateRow.record,
        certificateState: "generating",
      },
    };
    const { service } = createCertificateService([unreadyRow]);

    try {
      await service.getArtifact("cert-unready-001", "pdf");
      expect.unreachable();
    } catch (err: any) {
      expect(err).toBeInstanceOf(ApiRequestError);
      expect(err.status).toBe(409);
      expect(err.response?.error?.code).toBe("CERTIFICATE_ARTIFACT_NOT_AVAILABLE");
    }
  });

  it("不存在之證明防呆：查詢無效 ID 時拋出 404 NOT_FOUND", async () => {
    const { service } = createCertificateService([]);

    try {
      await service.getArtifact("non-existent-cert", "pdf");
      expect.unreachable();
    } catch (err: any) {
      expect(err).toBeInstanceOf(ApiRequestError);
      expect(err.status).toBe(404);
      expect(err.response?.error?.code).toBe("CERTIFICATE_NOT_FOUND");
    }
  });
});

/** 可列印範圍：A4 紙左右各留 44pt，首行基線 800pt，上下邊界相同。 */
const PAGE = { width: 595, height: 842, left: 44, top: 800, bottom: 42 };
const LINE_HEIGHT = 15;
const LINES_PER_PAGE = 51;
/** 字型未宣告寬度，每個字都佔預設的一個全形字寬（10pt）。 */
const GLYPHS_PER_LINE = 50;
/** 證明使用 Adobe 預定義編碼，PDF.js 需要自帶的對照表才能讀出文字。 */
const PDFJS_ROOT = dirname(
  createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
);

interface VisibleLine {
  page: number;
  y: number;
  left: number;
  right: number;
  text: string;
}

/** 以 PDF.js 讀出紙面看得到的文字；落在頁面外的字形不會出現在結果裡。 */
async function readVisibleLines(pdf: Buffer) {
  const task = getDocument({
    data: new Uint8Array(pdf),
    cMapUrl: `${PDFJS_ROOT}/cmaps/`,
    cMapPacked: true,
    useSystemFonts: false,
    disableFontFace: true,
  });
  try {
    const document = await task.promise;
    const lines: VisibleLine[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      expect(page.view).toEqual([0, 0, PAGE.width, PAGE.height]);
      for (const item of (await page.getTextContent()).items) {
        if (!("str" in item) || item.width === 0) continue;
        const [left, y] = [
          Number(item.transform[4]),
          Number(item.transform[5]),
        ];
        const line = lines.at(-1);
        if (line?.page === number && line.y === y) {
          // 同一行的下一段文字必須接在前一段右側，不得疊字。
          expect(left).toBeGreaterThanOrEqual(line.right - 0.01);
          line.right = left + item.width;
          line.text += item.str;
        } else {
          const right = left + item.width;
          lines.push({ page: number, y, left, right, text: item.str });
        }
      }
    }
    return { pageCount: document.numPages, lines };
  } finally {
    await task.destroy();
  }
}

/** PDF.js 依 Adobe-CNS1 對照表把遮碼圓點讀成同形的 U+2027；空白不影響可見內容。 */
function compact(text: string) {
  return text.replace(/\s+/g, "").replaceAll("\u2027", "•");
}

/** 證明上應有的每一列，直接取自同一份證明的 HTML 檔。 */
function expectedRows(view: CertificateSupportView) {
  const html = renderCertificateArtifact(view, "html").buffer.toString("utf8");
  const unescape = (text: string) =>
    text
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&amp;", "&");
  const rows = [
    ...html.matchAll(/<th scope="row">([^<]*)<\/th><td>([^<]*)<\/td>/g),
  ].map((row) => `${unescape(row[1]!)}: ${unescape(row[2]!)}`);
  return [
    "電子乘車證明 / Electronic Ride Certificate",
    unescape(/<p>([^<]*)<\/p>/.exec(html)![1]!),
    ...rows,
    /<footer>([^<]*)<\/footer>/.exec(html)![1]!,
  ];
}

/** 內容串流實際寫入的每一行原字串。 */
function writtenLines(pdf: Buffer) {
  return [...pdf.toString("latin1").matchAll(/<([A-F0-9]+)> Tj/g)].map((line) =>
    Buffer.from(line[1]!, "hex").swap16().toString("utf16le"),
  );
}

/** 每一頁、每一行都在紙內、行距固定，且可見文字依序等於 HTML 的完整內容。 */
async function expectFullyVisible(view: CertificateSupportView) {
  const pdf = renderCertificateArtifact(view, "pdf").buffer;
  const expected = expectedRows(view);
  const visible = await readVisibleLines(pdf);
  visible.lines.forEach((line, index) => {
    const position = `第 ${line.page} 頁 y=${line.y} ${line.text}`;
    expect(line.left, position).toBeGreaterThanOrEqual(PAGE.left);
    expect(line.right, position).toBeLessThanOrEqual(PAGE.width - PAGE.left);
    expect(line.y, position).toBeGreaterThanOrEqual(PAGE.bottom);
    const previous = visible.lines[index - 1];
    expect(line.y, position).toBe(
      previous?.page === line.page ? previous.y - LINE_HEIGHT : PAGE.top,
    );
  });
  expect(compact(visible.lines.map((line) => line.text).join(""))).toBe(
    compact(expected.join("")),
  );
  expect(writtenLines(pdf).join("")).toBe(expected.join(""));
  return { ...visible, pdf };
}

const ORDER_UUID = "0b7c5de9-4043-40e5-ac80-d51b3d4bd655";
const TRIP_UUID = "9d10cd82-3e2f-484c-9545-a80de7c70709";

/** 合成資料：與正式完程證明相同的全部欄位。 */
const completeCertificateView: CertificateSupportView = {
  ...mockCertificateView,
  certificateId: "5f0f2c1e-6f0b-4d0e-8a55-0c9b7f1f2a10",
  orderId: ORDER_UUID,
  tripId: TRIP_UUID,
  tollMinor: 4000,
  consumerServicePhone: "02-2944-0985",
  driverSurname: "歐陽",
  driverSurnameSource: "driver_profile_declared",
  driverSurnameProfileUpdatedAt: "2026-09-12T01:02:03.000Z",
  e04Snapshot: {
    fleetOperatorName: "合成車隊 Synthetic Fleet & Co. <測試>",
    driverSurname: "歐陽",
    driverRegistrationMasked: "••••9001",
    fareBreakdown: {
      startMinor: 8500,
      distanceMinor: 30000,
      delayMinor: 4500,
      nightMinor: 2000,
    },
    paymentMethodDisplay: "合成信用卡 ••••0042",
  },
};

describe("C098: PDF 紙面上的完整內容", () => {
  it("訂單與行程兩個完整 UUID 都在紙內，且各自沒有被拆開", async () => {
    const { pageCount, lines } = await expectFullyVisible(
      completeCertificateView,
    );

    expect(pageCount).toBe(1);
    for (const id of [ORDER_UUID, TRIP_UUID]) {
      expect(lines.filter((line) => line.text.includes(id))).toHaveLength(1);
    }
  });

  it("中英文長欄位換行並跨頁，每欄依序完整，頁樹與交叉參照正確", async () => {
    const view: CertificateSupportView = {
      ...completeCertificateView,
      certificateVersion: "v12",
      routeSummary: [
        "新北市板橋區合成路一段七號中央轉運站無障礙接送專用候車區第二月台東側入口",
        "Synthetic North District Public Library, Accessible Vehicle Entrance No. 12",
        "新北市淡水區合成街８８號綜合醫療服務大樓復健科專用接送停靠處",
      ]
        .join(" → ")
        .repeat(8),
      consumerServicePhone: "02-2944-0985 轉 12345 合成客服中心 ".repeat(5),
      e04Snapshot: {
        ...completeCertificateView.e04Snapshot!,
        fleetOperatorName:
          "合成旅運服務股份有限公司 Synthetic Accessible Mobility Corporation ".repeat(
            5,
          ),
        paymentMethodDisplay:
          "模擬企業月結 Synthetic monthly settlement ••••0042 ".repeat(4),
      },
    };
    const { pageCount, lines, pdf } = await expectFullyVisible(view);

    expect(pageCount).toBe(2);
    const text = compact(lines.map((line) => line.text).join(""));
    for (const shown of ["v12", "歐陽○○••••9001", "NTD450.00", "NTD40.00"]) {
      expect(text).toContain(shown);
    }

    const raw = pdf.toString("latin1");
    const pages = /\/Type \/Pages \/Kids \[([^\]]*)\] \/Count (\d+)/.exec(raw)!;
    expect(pages[1]!.match(/\d+ 0 R/g)).toHaveLength(pageCount);
    expect(Number(pages[2])).toBe(pageCount);
    const xref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(raw)![1]);
    const entries = [...raw.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)];
    expect(raw.slice(xref)).toContain(`xref\n0 ${entries.length + 1}\n`);
    expect(raw.slice(xref)).toContain(`/Size ${entries.length + 1} `);
    entries.forEach((entry, index) => {
      expect(
        raw.slice(Number(entry[1])).startsWith(`${index + 1} 0 obj\n`),
      ).toBe(true);
    });
    expect(pdf.toString("utf8")).toContain(
      `drts:routeSummary="${view.routeSummary}"`,
    );
  });

  it("沒有空格的長字串在紙內斷行，每個字都完整可見", async () => {
    const { lines } = await expectFullyVisible({
      ...completeCertificateView,
      orderId: "0123456789".repeat(13),
      routeSummary: "合".repeat(130),
    });

    expect(Math.max(...lines.map((line) => line.text.length))).toBe(
      GLYPHS_PER_LINE,
    );
  });

  it.each([0, 1])(
    "罕用字與組合字不會從字的中間切開（起點偏移 %i）",
    (offset) => {
      const view: CertificateSupportView = {
        ...completeCertificateView,
        routeSummary: `${"X".repeat(offset)}${"𠮷".repeat(60)}${"e\u0301".repeat(60)}`,
      };
      const lines = writtenLines(renderCertificateArtifact(view, "pdf").buffer);

      for (const line of lines) {
        expect(Array.from(line).length).toBeLessThanOrEqual(GLYPHS_PER_LINE);
        expect(line).not.toMatch(/\p{Cs}|^\p{M}/u);
      }
      expect(lines.join("")).toBe(expectedRows(view).join(""));
    },
  );

  it("內容恰好填滿一頁時不多出空白頁，多一行才換到第二頁", async () => {
    const base = await expectFullyVisible({
      ...completeCertificateView,
      routeSummary: "甲",
    });
    const full =
      GLYPHS_PER_LINE * (LINES_PER_PAGE - base.lines.length + 1) -
      "路線: ".length;

    const exact = await expectFullyVisible({
      ...completeCertificateView,
      routeSummary: "甲".repeat(full),
    });
    expect(exact.pageCount).toBe(1);
    expect(exact.lines).toHaveLength(LINES_PER_PAGE);

    const overflow = await expectFullyVisible({
      ...completeCertificateView,
      routeSummary: "甲".repeat(full + 1),
    });
    expect(overflow.pageCount).toBe(2);
    expect(overflow.lines.filter((line) => line.page === 1)).toHaveLength(
      LINES_PER_PAGE,
    );
    expect(overflow.lines.filter((line) => line.page === 2)).toHaveLength(1);
  });
});
