import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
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

  it("專屬渲染器產製真 PDF-1.7 格式證明檔，內嵌中文字型、備援字型與 XMP 中繼資料", () => {
    const artifact = renderCertificateArtifact(mockCertificateView, "pdf");

    expect(artifact.contentType).toBe("application/pdf");
    expect(artifact.fileName).toBe("RC-2026-0913-001.pdf");

    const pdfBuffer = artifact.buffer;
    const pdfHeader = pdfBuffer.subarray(0, 8).toString("utf-8");
    expect(pdfHeader).toContain("%PDF-1.7");

    const pdfString = pdfBuffer.toString("binary");
    // 驗證字型程式已嵌入檔案，紙面不靠閱讀器自備的字型
    expect(pdfString).toMatch(/\/FontName \/[A-Z]{6}\+NotoSansCJKtc-Regular /);
    expect(pdfString).toContain("/FontFile3 7 0 R");
    expect(pdfString).toContain("/Subtype /CIDFontType0C");
    // 驗證封裝字型沒有的字所用的備援字型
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
/** 每行可放的全形字數（每字 10pt）。 */
const GLYPHS_PER_LINE = 50;
const PDFJS_ROOT = dirname(
  createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
);
/** PDF.js 在 Node 畫頁面時使用的同一個畫布套件。 */
const { createCanvas } = createRequire(`${PDFJS_ROOT}/package.json`)(
  "@napi-rs/canvas",
) as {
  createCanvas(
    width: number,
    height: number,
  ): {
    getContext(kind: "2d"): CanvasRenderingContext2D;
  };
};

interface VisibleLine {
  page: number;
  y: number;
  left: number;
  right: number;
  text: string;
}

/** 不提供系統字型，等同閱讀器沒有任何中文字型。 */
function openPdf(pdf: Buffer) {
  return getDocument({
    data: new Uint8Array(pdf),
    cMapUrl: `${PDFJS_ROOT}/cmaps/`,
    cMapPacked: true,
    useSystemFonts: false,
    disableFontFace: true,
  });
}

/** 以 PDF.js 讀出紙面看得到的文字；落在頁面外的字形不會出現在結果裡。 */
async function readVisibleLines(pdf: Buffer) {
  const task = openPdf(pdf);
  try {
    const document = await task.promise;
    const lines: VisibleLine[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      expect(page.view).toEqual([0, 0, PAGE.width, PAGE.height]);
      for (const item of (
        await page.getTextContent({ disableNormalization: true })
      ).items) {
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

interface DrawnCharacter {
  /** 一格印出的內容；重音字是主字加上它的組合符號。 */
  char: string;
  page: number;
  line: number;
  /** 這個字所在格子裡，深色像素的相對位置；空字串表示紙上是空白。 */
  ink: string;
}

/** 以 PDF.js 把每一頁畫成點陣圖，逐字取出紙上的墨點。 */
async function readDrawnCharacters(pdf: Buffer) {
  const SCALE = 2;
  const task = openPdf(pdf);
  try {
    const document = await task.promise;
    const drawn: DrawnCharacter[] = [];
    let line = 0;
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const viewport = page.getViewport({ scale: SCALE });
      const canvas = createCanvas(viewport.width, viewport.height);
      const context = canvas.getContext("2d");
      await page.render({ canvas: null, canvasContext: context, viewport })
        .promise;
      const pixels = context.getImageData(
        0,
        0,
        viewport.width,
        viewport.height,
      ).data;
      const { fnArray, argsArray } = await page.getOperatorList();
      let [x, y, leading, size] = [0, 0, 0, 0];
      fnArray.forEach((operator, index) => {
        const args = argsArray[index];
        if (operator === OPS.moveText) [x, y] = args;
        if (operator === OPS.setLeading) leading = args[0];
        if (operator === OPS.setFont) size = args[1];
        if (operator === OPS.nextLine) {
          [x, y] = [PAGE.left, y - leading];
          line += 1;
        }
        if (operator !== OPS.showText) return;
        for (const glyph of args[0]) {
          const width = (glyph.width * size) / 1000;
          if (width === 0) {
            // 零寬的組合符號已經和前一字印成同一個字形。
            expect(glyph.unicode).toMatch(/^\p{M}+$/u);
            drawn.at(-1)!.char += glyph.unicode;
            continue;
          }
          const ink: string[] = [];
          const top = Math.round((PAGE.height - y - 9.5) * SCALE);
          const left = Math.round(x * SCALE);
          for (let row = 0; row < 12.5 * SCALE; row += 1) {
            for (let column = 0; column < width * SCALE; column += 1) {
              const offset = ((top + row) * viewport.width + left + column) * 4;
              if (pixels[offset]! < 160) ink.push(`${row},${column}`);
            }
          }
          drawn.push({
            char: glyph.unicode,
            page: number,
            line,
            ink: ink.join(" "),
          });
          x += width;
        }
      });
    }
    return drawn;
  } finally {
    await task.destroy();
  }
}

/** 每個非空白字在紙上都有墨點，且依序就是 HTML 的完整內容。 */
async function expectFullyDrawn(view: CertificateSupportView) {
  const drawn = (
    await readDrawnCharacters(renderCertificateArtifact(view, "pdf").buffer)
  ).filter(({ char }) => compact(char) !== "");
  expect(drawn.filter(({ ink }) => ink === "")).toEqual([]);
  expect(drawn.map(({ char }) => char).join("")).toBe(
    compact(expectedRows(view).join("")),
  );
  return drawn;
}

/** 空白不影響可見內容。 */
function compact(text: string) {
  return text.replace(/\s+/g, "");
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
    // 剛好填滿的一行，PDF.js 累加字寬會有極小的浮點誤差。
    expect(line.right, position).toBeLessThanOrEqual(
      PAGE.width - PAGE.left + 0.01,
    );
    expect(line.y, position).toBeGreaterThanOrEqual(PAGE.bottom);
    const previous = visible.lines[index - 1];
    expect(line.y, position).toBe(
      previous?.page === line.page ? previous.y - LINE_HEIGHT : PAGE.top,
    );
  });
  expect(compact(visible.lines.map((line) => line.text).join(""))).toBe(
    compact(expected.join("")),
  );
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

// 每項都要把頁面畫成點陣圖，忙碌的機器上可能超過預設的 5 秒。
describe("C098: PDF 紙面上的完整內容", { timeout: 30_000 }, () => {
  it("訂單與行程兩個完整 UUID 都在紙內，且各自沒有被拆開", async () => {
    const { pageCount, lines, pdf } = await expectFullyVisible(
      completeCertificateView,
    );
    await expectFullyDrawn(completeCertificateView);
    expect(writtenLines(pdf).join("")).toBe(
      expectedRows(completeCertificateView).join(""),
    );

    expect(pageCount).toBe(1);
    for (const id of [ORDER_UUID, TRIP_UUID]) {
      expect(lines.filter((line) => line.text.includes(id))).toHaveLength(1);
    }
  });

  it("行末放不下的編號整個移到下一行，不從中間切開", async () => {
    const id = "c3f8a1d2-5b6e-4f70-9a81-2d4c6e8f0b13";
    const { lines } = await expectFullyVisible({
      ...completeCertificateView,
      routeSummary: `${"甲".repeat(40)} ${id}`,
    });

    expect(lines.filter((line) => line.text === id)).toHaveLength(1);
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
        .repeat(24),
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

    expect(
      Math.max(...lines.map((line) => line.text.replace(/[^合]/g, "").length)),
    ).toBe(GLYPHS_PER_LINE);
  });

  it("罕用字「𠮷」在紙上印出原字，不是空白、方框或「吉」", async () => {
    const routes = ["𠮷祥路1號 → 站前2號", "吉祥路1號 → 站前2號", "\uE123祥路"];
    const [rare, common, box] = await Promise.all(
      routes.map(async (routeSummary, index) => {
        const view = { ...completeCertificateView, routeSummary };
        const drawn =
          index === 0
            ? await expectFullyDrawn(view)
            : await readDrawnCharacters(
                renderCertificateArtifact(view, "pdf").buffer,
              );
        // 路線的第一個字不會出現在其他欄位。
        const first = drawn.findIndex(
          ({ char }) => char === Array.from(routeSummary)[0],
        );
        return { first: drawn[first]!, next: drawn[first + 1]! };
      }),
    );

    expect(rare!.first.char).toBe("𠮷");
    expect(rare!.next.char).toBe("祥");
    expect(box!.first.ink).not.toBe("");
    expect(rare!.first.ink).not.toBe(common!.first.ink);
    expect(rare!.first.ink).not.toBe(box!.first.ink);
    expect(rare!.next).toEqual(common!.next);
  });

  it.each([0, 1])(
    "罕用字與組合字換行時字形完整，不會從字的中間切開（起點偏移 %i）",
    async (offset) => {
      const view: CertificateSupportView = {
        ...completeCertificateView,
        routeSummary: `${"甲".repeat(offset)}${"𠮷祥".repeat(60)}${"e\u0301".repeat(90)}`,
      };
      await expectFullyVisible(view);
      const drawn = await expectFullyDrawn(view);

      expect(drawn.filter(({ char }) => char === "𠮷")).toHaveLength(60);
      // 兩個偏移分別讓「𠮷」落在行首與行尾。
      const edges = drawn.filter(
        ({ char, line }, index) =>
          char === "𠮷" && drawn[offset ? index + 1 : index - 1]!.line !== line,
      );
      expect(edges.length).toBeGreaterThan(0);
      // 組合符號和它的主字印在同一格。
      expect(drawn.filter(({ char }) => char === "e\u0301")).toHaveLength(90);
    },
  );

  it("沒有對應單一字元的「m̄」分兩格印，符號仍和主字在同一行", async () => {
    // 第一行的行末放得下「m」，放不下它的符號。
    const view = {
      ...completeCertificateView,
      routeSummary: "m\u0304".repeat(90),
    };
    await expectFullyVisible(view);
    const drawn = await expectFullyDrawn(view);
    const marks = drawn.flatMap(({ char, line }, index) =>
      char === "\u0304" ? [{ line, base: drawn[index - 1]! }] : [],
    );

    expect(marks).toHaveLength(90);
    expect(new Set(marks.map(({ line }) => line)).size).toBeGreaterThan(1);
    expect(
      marks.filter(({ line, base }) => base.char !== "m" || base.line !== line),
    ).toEqual([]);
  });

  it("分解輸入的重音地名印得和一般輸入相同，不缺重音也不多出編號", async () => {
    const [decomposed, composed, plain] = await Promise.all(
      ["綠島 Lu\u0308dao 1號", "綠島 Lüdao 1號", "綠島 Ludao 1號"].map(
        async (place) => {
          const view = {
            ...completeCertificateView,
            routeSummary: `${place} → 站前2號`,
          };
          const { pdf } = await expectFullyVisible(view);
          expect(pdf.toString("utf8")).toContain(
            `drts:routeSummary="${view.routeSummary}"`,
          );
          const drawn = await expectFullyDrawn(view);
          const start = drawn.findIndex(({ char }) => char === "綠");
          return drawn.slice(start, start + "綠島Lüdao1號→站前2號".length);
        },
      ),
    );

    expect(decomposed!.map(({ char }) => char).join("")).toBe(
      "綠島Lu\u0308dao1號→站前2號",
    );
    // 每一格的位置與筆畫都和「ü」是單一字元時相同，包括後面的字。
    expect(decomposed!.map(({ ink }) => ink)).toEqual(
      composed!.map(({ ink }) => ink),
    );
    expect(decomposed![3]!.char).toBe("u\u0308");
    expect(decomposed![3]!.ink).not.toBe(plain![3]!.ink);
  });

  it("地名「番仔𧃽」與「𪹚龍路」在紙上印出原字，不是缺字方框或編號", async () => {
    const read = async (routeSummary: string) => {
      const drawn = await readDrawnCharacters(
        renderCertificateArtifact(
          { ...completeCertificateView, routeSummary },
          "pdf",
        ).buffer,
      );
      return drawn.slice(drawn.findIndex(({ char }) => char === "番"));
    };
    const view = {
      ...completeCertificateView,
      routeSummary: "番仔𧃽12號 → 𪹚龍路3號",
    };
    await expectFullyVisible(view);
    await expectFullyDrawn(view);
    const [route, swapped, firstBox, secondBox] = await Promise.all([
      read(view.routeSummary),
      read("番仔𪹚12號 → 𧃽龍路3號"),
      read("番仔\uE12312號 → 𪹚龍路3號"),
      read("番仔𧃽12號 → \uE123龍路3號"),
    ]);

    // 缺字方框和另一個罕用字都放在同一個位置比較。
    for (const [index, char, box, next] of [
      [2, "𧃽", firstBox, "1"],
      [9, "𪹚", secondBox, "龍"],
    ] as const) {
      expect(route[index]!.char).toBe(char);
      expect(route[index + 1]!.char).toBe(next);
      expect(box[index]!.char).toBe("\uE123");
      expect(box[index]!.ink).not.toBe("");
      expect(route[index]!.ink).not.toBe(box[index]!.ink);
      expect(route[index]!.ink).not.toBe(swapped[index]!.ink);
    }
  });

  it.each([
    ["罕用字", ["𧃽", "𪹚"], 1_100],
    ["分解輸入的重音字", ["u\u0308", "o\u0304"], 1_900],
  ])("整段%s換行並跨頁時，每個字都完整", async (_, letters, count) => {
    const view = {
      ...completeCertificateView,
      routeSummary: letters.join("").repeat(count),
    };
    await expectFullyVisible(view);
    const drawn = (await expectFullyDrawn(view)).filter(({ char }) =>
      letters.includes(char),
    );

    expect(drawn).toHaveLength(2 * count);
    expect(new Set(drawn.map(({ page }) => page)).size).toBeGreaterThan(1);
    const [first, second] = letters.map(
      (letter) =>
        new Set(
          drawn.filter(({ char }) => char === letter).map(({ ink }) => ink),
        ),
    );
    expect([...first!].filter((ink) => second!.has(ink))).toEqual([]);
  });

  it("罕用字字型未經修改，且連同授權與來源紀錄放進 API 映像檔", () => {
    const read = (file: string) =>
      readFileSync(
        fileURLToPath(new URL(`../../../../apps/api/${file}`, import.meta.url)),
      );
    const provenanceFile = "PlangothicP1-provenance.json";
    const { files } = JSON.parse(
      read(`assets/fonts/${provenanceFile}`).toString("utf8"),
    ) as { files: Array<{ file: string; bytes: number; sha256: string }> };
    const copied = read("Dockerfile")
      .toString("utf8")
      .split(" AS runtime\n")[1]!
      .split("\n")
      .filter((line) => /^COPY .* \/app\/assets\/fonts\/$/.test(line))
      .flatMap((line) => line.split(" ").slice(1, -1));

    expect(files.map(({ file }) => file)).toEqual([
      "PlangothicP1-Regular.otf",
      "PlangothicP1-OFL.txt",
    ]);
    for (const { file, bytes, sha256 } of files) {
      const data = read(`assets/fonts/${file}`);
      expect(data.length).toBe(bytes);
      expect(createHash("sha256").update(data).digest("hex")).toBe(sha256);
    }
    expect(copied).toEqual(
      expect.arrayContaining(
        [...files.map(({ file }) => file), provenanceFile].map(
          (file) => `apps/api/assets/fonts/${file}`,
        ),
      ),
    );
  });

  it("字型內共用字形的不同文字都各自印出", async () => {
    await expectFullyDrawn({
      ...completeCertificateView,
      routeSummary: "香\u2FB9路 → 立\u2F74街・合成•車站",
    });
  });

  it("欄位內的換行與隱形字元不會印成方框，也不會吃掉旁邊的字", async () => {
    const drawn = await readDrawnCharacters(
      renderCertificateArtifact(
        {
          ...completeCertificateView,
          routeSummary: "上車\r\n地址\u200B一\uFEFF → 下車\t地址二",
        },
        "pdf",
      ).buffer,
    );

    const hidden = drawn.filter(({ char }) => /[\p{Cc}\p{Cf}]/u.test(char));
    expect(hidden).toHaveLength(5);
    expect(hidden.filter(({ ink }) => ink !== "")).toEqual([]);
    expect(drawn.map(({ char }) => char).join("")).toContain(
      "上車\r\n地址\u200B一\uFEFF → 下車\t地址二",
    );
  });

  it("封裝字型沒有的字在紙上附上 Unicode 編號，不會無聲消失", async () => {
    const view: CertificateSupportView = {
      ...completeCertificateView,
      // 後兩個在罕用字字型裡有字形，但那是該字型自訂的意義，不能當成原字。
      routeSummary: "造\uE123字 \uE001\uE002 ≒3公里",
    };
    const pdf = renderCertificateArtifact(view, "pdf").buffer;
    const drawn = await readDrawnCharacters(pdf);

    expect(drawn.map(({ char }) => char).join("")).toContain(
      "造\uE123[U+E123]字 \uE001[U+E001]\uE002[U+E002] ≒[U+2252]3公里",
    );
    // 只有交給閱讀器自備字型的「≒」可能沒有墨點，它的編號仍印在紙上。
    expect(
      drawn.filter(({ char, ink }) => compact(char) !== "" && ink === ""),
    ).toMatchObject([{ char: "≒" }]);
    expect(pdf.toString("utf8")).toContain(
      `drts:routeSummary="${view.routeSummary}"`,
    );
  });

  it("內容恰好填滿一頁時不多出空白頁，多一行才換到第二頁", async () => {
    const base = await expectFullyVisible({
      ...completeCertificateView,
      routeSummary: "甲",
    });
    // 欄名「路線: 」佔去第一行兩個全形字的位置。
    const full = GLYPHS_PER_LINE * (LINES_PER_PAGE - base.lines.length + 1) - 2;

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
