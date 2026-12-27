import {
  E04_CERTIFICATE_FIELD_LABELS as LABELS,
  formatE04MaskedSurname as formatMaskedSurname,
} from "@drts/contracts";
import type {
  CertificateArtifact,
  CertificateSupportView,
} from "./certificate-support.types";

const PDF_PAGE = { width: 595, height: 842, marginX: 44, marginY: 42 };
const PDF_FONT_SIZE = 10;
const PDF_LEADING = 15;
/**
 * MSung-Light is not embedded and its font dictionary declares no widths, so a
 * PDF reader advances every character by the CIDFont default of one full em.
 */
const PDF_CHARS_PER_LINE = Math.floor(
  (PDF_PAGE.width - 2 * PDF_PAGE.marginX) / PDF_FONT_SIZE,
);
const PDF_LINES_PER_PAGE =
  Math.floor((PDF_PAGE.height - 2 * PDF_PAGE.marginY) / PDF_LEADING) + 1;

export function renderCertificateArtifact(
  certificate: CertificateSupportView,
  format: "html" | "pdf",
): CertificateArtifact {
  return format === "html"
    ? {
        buffer: Buffer.from(renderHtml(certificate), "utf8"),
        contentType: "text/html; charset=utf-8",
        fileName: `${safeFileName(certificate.certificateNo)}.html`,
      }
    : {
        buffer: renderPdf(certificate),
        contentType: "application/pdf",
        fileName: `${safeFileName(certificate.certificateNo)}.pdf`,
      };
}

function renderHtml(certificate: CertificateSupportView) {
  const rows = certificateRows(certificate)
    .map(
      ([label, value]) =>
        `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>${escapeHtml(certificate.certificateNo)} 電子乘車證明</title>
  <style>
    body{margin:0;background:#f4f1e8;color:#173e3a;font-family:"Noto Sans TC",sans-serif}
    main{max-width:760px;margin:32px auto;padding:28px;background:#fff;border:1px solid #cbd9d4;border-radius:16px}
    h1{margin:0 0 6px;font-size:24px}p{color:#58706c}table{width:100%;border-collapse:collapse}
    th,td{padding:11px 8px;border-bottom:1px solid #e1e8e4;text-align:left;vertical-align:top}
    th{width:36%;color:#49635f}footer{margin-top:20px;font-size:12px;color:#667a76}
  </style>
</head>
<body>
  <main>
    <h1>電子乘車證明</h1>
    <p>${escapeHtml(certificate.certificateNo)} / ${escapeHtml(certificate.certificateVersion ?? "未取得")}</p>
    <table>${rows}</table>
    <footer>本文件由已保存的 canonical 電子乘車證明紀錄產生。</footer>
  </main>
</body>
</html>`;
}

function renderPdf(certificate: CertificateSupportView) {
  const lines = [
    "電子乘車證明 / Electronic Ride Certificate",
    `${certificate.certificateNo} / ${certificate.certificateVersion ?? "未取得"}`,
    ...certificateRows(certificate).map(
      ([label, value]) => `${label}: ${value}`,
    ),
    "本文件由已保存的 canonical 電子乘車證明紀錄產生。",
  ].flatMap(wrapPdfText);
  const pages: string[] = [];
  for (let start = 0; start < lines.length; start += PDF_LINES_PER_PAGE) {
    pages.push(
      [
        "BT",
        `/F1 ${PDF_FONT_SIZE} Tf`,
        `${PDF_PAGE.marginX} ${PDF_PAGE.height - PDF_PAGE.marginY} Td`,
        `${PDF_LEADING} TL`,
        ...lines
          .slice(start, start + PDF_LINES_PER_PAGE)
          .flatMap((line) => [`<${utf16Hex(line)}> Tj`, "T*"]),
        "ET",
      ].join("\n"),
    );
  }
  const metadata = `<?xpacket begin="\uFEFF"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:drts="https://drts.example/schema/certificate/1.0/"
      drts:certificateId="${escapeXml(certificate.certificateId)}"
      drts:orderId="${escapeXml(certificate.orderId)}"
      drts:tripId="${escapeXml(certificate.tripId ?? "")}"
      drts:routeSummary="${escapeXml(certificate.routeSummary ?? "")}" />
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
  // Objects 1-5 are shared; each page then adds its page and content objects.
  const pageObject = (index: number) => 6 + index * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /Metadata 5 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${pageObject(index)} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type0 /BaseFont /MSung-Light /Encoding /UniCNS-UTF16-H /DescendantFonts [4 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /MSung-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 7 >> >>",
    `<< /Type /Metadata /Subtype /XML /Length ${Buffer.byteLength(metadata, "utf8")} >>\nstream\n${metadata}\nendstream`,
    ...pages.flatMap((content, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE.width} ${PDF_PAGE.height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObject(index) + 1} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content, "utf8")} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  const chunks: Buffer[] = [
    Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "binary"),
  ];
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(totalLength(chunks));
    chunks.push(Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`, "utf8"));
  }
  const xrefOffset = totalLength(chunks);
  const xref = [
    `xref\n0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n `),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    `startxref\n${xrefOffset}\n%%EOF\n`,
  ].join("\n");
  chunks.push(Buffer.from(xref, "ascii"));
  return Buffer.concat(chunks);
}

function certificateRows(
  certificate: CertificateSupportView,
): Array<[string, string]> {
  const fareBreakdown =
    certificate.actualFareBreakdown ?? certificate.e04Snapshot?.fareBreakdown;
  return [
    ["訂單 / 行程", `${certificate.orderId} / ${value(certificate.tripId)}`],
    [LABELS.plateNo, value(certificate.plateNo)],
    ...(certificate.e04Snapshot
      ? ([
          [LABELS.fleetOperatorName, certificate.e04Snapshot.fleetOperatorName],
          [
            "駕駛（姓氏＋執登證號遮碼）",
            `${formatMaskedSurname(certificate.e04Snapshot.driverSurname)} ${certificate.e04Snapshot.driverRegistrationMasked}`,
          ],
        ] as Array<[string, string]>)
      : []),
    ...(certificate.driverSurname?.trim()
      ? ([
          [
            "駕駛自填姓氏（非身分核驗）",
            formatMaskedSurname(certificate.driverSurname),
          ],
          ["姓氏來源", value(certificate.driverSurnameSource ?? null)],
          [
            "駕駛資料更新時間",
            value(certificate.driverSurnameProfileUpdatedAt ?? null),
          ],
        ] as Array<[string, string]>)
      : []),
    [LABELS.pickupAt, value(certificate.pickupAt)],
    [LABELS.dropoffAt, value(certificate.dropoffAt)],
    ["行駛時間（秒）", value(certificate.travelDurationSeconds)],
    [LABELS.routeSummary, value(certificate.routeSummary)],
    ["里程（公尺）", value(certificate.distanceMeters)],
    [
      "車資",
      money(
        certificate.fareMinor,
        certificate.currency,
        Boolean(certificate.e04Snapshot),
      ),
    ],
    ...(fareBreakdown
      ? ([
          [
            LABELS.fareStart,
            money(fareBreakdown.startMinor, certificate.currency, true),
          ],
          [
            LABELS.fareDistance,
            money(fareBreakdown.distanceMinor, certificate.currency, true),
          ],
          [
            LABELS.fareDelay,
            money(fareBreakdown.delayMinor, certificate.currency, true),
          ],
          [
            LABELS.fareNight,
            money(fareBreakdown.nightMinor, certificate.currency, true),
          ],
        ] as Array<[string, string]>)
      : []),
    ...(certificate.e04Snapshot
      ? ([
          [
            LABELS.fareTotal,
            money(certificate.fareMinor, certificate.currency, true),
          ],
          [LABELS.paymentMethod, certificate.e04Snapshot.paymentMethodDisplay],
        ] as Array<[string, string]>)
      : []),
    [
      "通行費",
      money(
        certificate.tollMinor,
        certificate.currency,
        Boolean(certificate.e04Snapshot),
      ),
    ],
    [LABELS.consumerServicePhone, value(certificate.consumerServicePhone)],
    [
      LABELS.authorityComplaintPhone,
      value(certificate.authorityComplaintPhone),
    ],
    ["簽發時間", certificate.issuedAt],
  ];
}

function value(input: string | number | null) {
  return input === null || input === "" ? "未取得" : String(input);
}

function money(input: number | null, currency: string, exact = false) {
  return input === null
    ? "未取得"
    : `${currency} ${(input / 100).toFixed(exact ? 2 : 0)}`;
}

/**
 * Breaks after a space or next to a CJK character. Text without such a place,
 * and too long for one line, is split between characters. A combining mark
 * stays with its base character, and joining the lines gives the original text.
 */
function wrapPdfText(text: string) {
  const lines: string[] = [];
  let line = "";
  let length = 0;
  const words =
    text.match(/(?:[!-~\u00A1-\u024F]\p{M}{0,4})+ *|.\p{M}{0,4} */gsu) ?? [];
  for (const word of words) {
    const parts =
      Array.from(word).length > PDF_CHARS_PER_LINE
        ? word.match(/.\p{M}{0,4}/gsu)!
        : [word];
    for (const part of parts) {
      const partLength = Array.from(part).length;
      if (length + partLength > PDF_CHARS_PER_LINE) {
        lines.push(line);
        line = "";
        length = 0;
      }
      line += part;
      length += partLength;
    }
  }
  return [...lines, line];
}

/** Character codes for UniCNS-UTF16-H, which has no byte order mark. */
function utf16Hex(value: string) {
  return Buffer.from(value, "utf16le").swap16().toString("hex").toUpperCase();
}

function totalLength(buffers: Buffer[]) {
  return buffers.reduce((sum, buffer) => sum + buffer.length, 0);
}

function safeFileName(value: string) {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeXml(value: string) {
  return escapeHtml(value);
}
