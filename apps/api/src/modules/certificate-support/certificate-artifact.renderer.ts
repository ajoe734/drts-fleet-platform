import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { deflateSync } from "node:zlib";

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
/** Glyph widths and the line width are in thousandths of the font size. */
const PDF_LINE_WIDTH =
  ((PDF_PAGE.width - 2 * PDF_PAGE.marginX) * 1000) / PDF_FONT_SIZE;
const PDF_LINES_PER_PAGE =
  Math.floor((PDF_PAGE.height - 2 * PDF_PAGE.marginY) / PDF_LEADING) + 1;
const PDF_FONT_DIRECTORY = path.resolve(__dirname, "../../../assets/fonts");
/** The packaged fonts, in the order in which they are searched for a character. */
const PDF_FONTS = {
  /** Also used for the report and billing PDFs. */
  F1: {
    file: "NotoSansCJKtc-Regular.otf",
    name: "DRTSRC+NotoSansCJKtc-Regular",
    boundingBox: "-1002 -1048 2928 1808",
  },
  /** Rare Han characters such as "𧃽" that F1 does not have. */
  F3: {
    file: "PlangothicP1-Regular.otf",
    name: "DRTSPL+PlangothicP1-Regular",
    boundingBox: "-1371 -286 5239 1051",
  },
};
type PackagedFontKey = keyof typeof PDF_FONTS;
/** Characters that HTML shows as a blank or not at all; U+3000 keeps its width. */
const PDF_BLANK =
  /(?!\u3000)[\p{Cc}\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;

/** The part of fontkit, the font library inside pdfkit, that is used here. */
interface PackagedFont {
  hasGlyphForCodePoint(codePoint: number): boolean;
  glyphForCodePoint(codePoint: number): {
    id: number;
    advanceWidth: number;
    bbox: { maxX: number };
  };
  /** Position in `glyphs` is the glyph number in the subset; 0 is preset. */
  createSubset(): { glyphs: number[]; encode(): Uint8Array };
}
const packagedFonts: Partial<Record<PackagedFontKey, PackagedFont>> = {};

/** Reads a packaged font the first time it is needed. */
function packagedFont(key: PackagedFontKey) {
  return (packagedFonts[key] ??= (
    createRequire(require.resolve("pdfkit"))("fontkit") as {
      create(data: Buffer): PackagedFont;
    }
  ).create(
    fs.readFileSync(path.join(PDF_FONT_DIRECTORY, PDF_FONTS[key].file)),
  ));
}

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
  const font = createPdfFont();
  const lines = [
    "電子乘車證明 / Electronic Ride Certificate",
    `${certificate.certificateNo} / ${certificate.certificateVersion ?? "未取得"}`,
    ...certificateRows(certificate).map(
      ([label, value]) => `${label}: ${value}`,
    ),
    "本文件由已保存的 canonical 電子乘車證明紀錄產生。",
  ].flatMap((text) => wrapPdfGlyphs(font.glyphsOf(text)));
  const pages: string[] = [];
  for (let start = 0; start < lines.length; start += PDF_LINES_PER_PAGE) {
    pages.push(
      [
        "BT",
        `${PDF_PAGE.marginX} ${PDF_PAGE.height - PDF_PAGE.marginY} Td`,
        `${PDF_LEADING} TL`,
        ...lines
          .slice(start, start + PDF_LINES_PER_PAGE)
          .flatMap((line) => [...showPdfGlyphs(line), "T*"]),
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
  // F3 is in the file only when a character needs it.
  const extraFont = font.hasGlyphs("F3") ? font.embed("F3", 12) : [];
  // Each page adds its page and content objects after the shared objects.
  const pageObject = (index: number) => 12 + extraFont.length + index * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /Metadata 3 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${pageObject(index)} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    pdfStream("/Type /Metadata /Subtype /XML", metadata),
    ...font.embed("F1", 4),
    "<< /Type /Font /Subtype /Type0 /BaseFont /MSung-Light /Encoding /UniCNS-UTF16-H /DescendantFonts [11 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /MSung-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 7 >> >>",
    ...extraFont,
    ...pages.flatMap((content, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE.width} ${PDF_PAGE.height}] /Resources << /Font << /F1 4 0 R /F2 10 0 R${extraFont.length ? " /F3 12 0 R" : ""} >> >> /Contents ${pageObject(index) + 1} 0 R >>`,
      pdfStream("", content),
    ]),
  ];
  const chunks: Buffer[] = [
    Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "binary"),
  ];
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(totalLength(chunks));
    chunks.push(
      Buffer.from(`${index + 1} 0 obj\n`),
      typeof object === "string" ? Buffer.from(object, "utf8") : object,
      Buffer.from("\nendobj\n"),
    );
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

/** What is printed for one letter or character of the text. */
interface PdfGlyph {
  /** The original characters, also when they are printed as one letter. */
  text: string;
  font: PackagedFontKey | "F2";
  /** Character codes in the page content, two bytes each. */
  codes: string;
  width: number;
  printable: boolean;
}

/**
 * F1 and F3 embed the packaged fonts, so what is printed does not depend on the
 * fonts of the PDF reader. F2 is the reader's own font, for the few characters
 * such as "≒" that only it has.
 */
function createPdfFont() {
  const subsets: Partial<
    Record<PackagedFontKey, ReturnType<PackagedFont["createSubset"]>>
  > = {};
  /** What each code of a packaged font draws and stands for. */
  const codes: Array<{
    font: PackagedFontKey;
    code: string;
    /** Glyph number in the embedded font. */
    cid: number;
    width: number;
    text: string;
  }> = [];
  const glyphs = new Map<string, PdfGlyph>();

  // PDF.js draws nothing for a four-byte code of an embedded font. Everything
  // but a single character of the BMP therefore gets a free two-byte code from
  // the private use area, and so does a private use character. ToUnicode gives
  // back the original.
  let nextPrivateCode = 0xe000;
  const addCode = (
    font: PackagedFontKey,
    glyphId: number,
    width: number,
    text: string,
    needsFreeCode: boolean,
  ) => {
    const subset = (subsets[font] ??= packagedFont(font).createSubset());
    const code = utf16Hex(
      needsFreeCode ? String.fromCharCode(nextPrivateCode++) : text,
    );
    // One glyph per code: PDF.js draws a glyph for one code only, and the font
    // shares glyphs, for example between U+9999 and U+2FB9.
    const cid = subset.glyphs.push(glyphId) - 1;
    codes.push({ font, code, cid, width, text });
    return code;
  };

  /**
   * The character to print for the text, and the packaged font that has it. For
   * a letter written as several characters, such as "u" and U+0308, that is the
   * equivalent single character "ü".
   */
  const findPrinted = (text: string) => {
    for (const printed of new Set([text, text.normalize("NFC")])) {
      if (Array.from(printed).length > 1) continue;
      const codePoint = (PDF_BLANK.test(printed) ? " " : printed).codePointAt(
        0,
      )!;
      // Private use characters mean something else in each font.
      const font = /\p{Co}/u.test(printed)
        ? undefined
        : (Object.keys(PDF_FONTS) as PackagedFontKey[]).find((key) =>
            packagedFont(key).hasGlyphForCodePoint(codePoint),
          );
      if (font) return { font, codePoint };
    }
    return undefined;
  };

  const glyphOf = (text: string) => {
    let glyph = glyphs.get(text);
    if (!glyph) {
      const printed = findPrinted(text);
      const [first, ...marks] = Array.from(text) as [string, ...string[]];
      const needsFreeCode =
        marks.length > 0 || /[\p{Co}\u{10000}-\u{10FFFF}]/u.test(first);
      const embedded = printed !== undefined || needsFreeCode;
      const font = printed?.font ?? "F1";
      const source = packagedFont(font);
      // Without a glyph, this is the box that stands for a missing one.
      const { id, advanceWidth, bbox } = source.glyphForCodePoint(
        printed?.codePoint ?? first.codePointAt(0)!,
      );
      // A combining accent has no advance, but must not cover the next letter.
      const width = advanceWidth || Math.max(0, Math.ceil(bbox.maxX));
      let codes = embedded
        ? addCode(font, id, width, first, needsFreeCode)
        : utf16Hex(first);
      if (marks.length > 0) {
        // The text layer of PDF.js gives no width to a code that stands for a
        // letter and its accent. The accent therefore has a blank of its own.
        const blank = source.glyphForCodePoint(0x20).id;
        codes += addCode(font, blank, 0, marks.join(""), true);
      }
      glyph = {
        text,
        font: embedded ? font : "F2",
        codes,
        width,
        printable: printed !== undefined,
      };
      glyphs.set(text, glyph);
    }
    return glyph;
  };

  return {
    /**
     * A character missing from the packaged fonts may print as nothing or as a
     * box, so its Unicode number follows it, for example [U+E123].
     */
    glyphsOf(text: string) {
      const chars = Array.from(text);
      const result: PdfGlyph[] = [];
      for (let start = 0, end: number; start < chars.length; start = end) {
        // The longest sequence that a packaged font has as one letter. Unicode
        // has no letter that is written as more than four characters.
        end = Math.min(start + 4, chars.length);
        while (
          end > start + 1 &&
          !findPrinted(chars.slice(start, end).join(""))
        ) {
          end -= 1;
        }
        const glyph = glyphOf(chars.slice(start, end).join(""));
        result.push(glyph);
        if (!glyph.printable) {
          const number = glyph.text.codePointAt(0)!.toString(16).toUpperCase();
          result.push(...Array.from(`[U+${number.padStart(4, "0")}]`, glyphOf));
        }
      }
      return result;
    },
    hasGlyphs: (font: PackagedFontKey) => subsets[font] !== undefined,
    /**
     * The six objects of a packaged font, numbered from `first`. Call after all
     * lines are drawn: only the glyphs used so far are included.
     */
    embed(font: PackagedFontKey, first: number) {
      const { name, boundingBox } = PDF_FONTS[font];
      const used = codes.filter((entry) => entry.font === font);
      const widths = [1000];
      for (const { cid, width } of used) widths[cid] = width;
      return [
        `<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding ${first + 4} 0 R /DescendantFonts [${first + 1} 0 R] /ToUnicode ${first + 5} 0 R >>`,
        `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${first + 2} 0 R /DW 1000 /W [0 [${widths.join(" ")}]] >>`,
        `<< /Type /FontDescriptor /FontName /${name} /Flags 4 /FontBBox [${boundingBox}] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 733 /StemV 80 /FontFile3 ${first + 3} 0 R >>`,
        pdfStream(
          "/Subtype /CIDFontType0C /Filter /FlateDecode",
          deflateSync(subsets[font]!.encode()),
        ),
        pdfStream(
          `/Type /CMap /CMapName /DRTS-${font}-H /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /WMode 0`,
          pdfCMap(
            `DRTS-${font}-H`,
            1,
            "cidchar",
            used.map(({ code, cid }) => `<${code}> ${cid}`),
          ),
        ),
        pdfStream(
          "",
          pdfCMap(
            "Adobe-Identity-UCS",
            2,
            "bfchar",
            used.map(({ code, text }) => `<${code}> <${utf16Hex(text)}>`),
          ),
        ),
      ];
    },
  };
}

function showPdfGlyphs(line: PdfGlyph[]) {
  const runs: Array<Pick<PdfGlyph, "font" | "codes">> = [];
  for (const { font, codes } of line) {
    const run = runs.at(-1);
    if (run?.font === font) run.codes += codes;
    else runs.push({ font, codes });
  }
  return runs.map(
    ({ font, codes }) => `/${font} ${PDF_FONT_SIZE} Tf <${codes}> Tj`,
  );
}

function pdfCMap(
  name: string,
  type: 1 | 2,
  operator: "cidchar" | "bfchar",
  entries: string[],
) {
  const blocks: string[] = [];
  // A CMap block holds at most 100 entries.
  for (let start = 0; start < entries.length; start += 100) {
    const block = entries.slice(start, start + 100);
    blocks.push(`${block.length} begin${operator}`, ...block, `end${operator}`);
  }
  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (${type === 1 ? "Identity" : "UCS"}) /Supplement 0 >> def
/CMapName /${name} def
/CMapType ${type} def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${blocks.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
}

function pdfStream(entries: string, data: string | Uint8Array) {
  const body = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return Buffer.concat([
    Buffer.from(`<< ${entries} /Length ${body.length} >>\nstream\n`),
    body,
    Buffer.from("\nendstream"),
  ]);
}

/**
 * Breaks after a space or next to a CJK character. Text without such a place,
 * and too long for one line, is split between letters. A combining mark stays
 * with its base letter, and joining the lines gives the original text.
 */
function wrapPdfGlyphs(glyphs: PdfGlyph[]) {
  const widthOf = (part: PdfGlyph[]) =>
    part.reduce((sum, { width }) => sum + width, 0);
  /** One letter per glyph: Latin, mark, space or other. */
  const kindsOf = (part: PdfGlyph[]) =>
    part
      .map(({ text }) =>
        /^[!-~\u00A1-\u024F\u1E00-\u1EFF]/u.test(text)
          ? "L"
          : /^\p{M}/u.test(text)
            ? "M"
            : text === " "
              ? "S"
              : "O",
      )
      .join("");
  const split = (part: PdfGlyph[], pattern: RegExp) =>
    [...kindsOf(part).matchAll(pattern)].map(({ index, 0: { length } }) =>
      part.slice(index, index + length),
    );

  const lines: PdfGlyph[][] = [];
  let line: PdfGlyph[] = [];
  let width = 0;
  for (const word of split(glyphs, /(?:LM{0,4})+S*|.M{0,4}S*/g)) {
    const parts =
      widthOf(word) > PDF_LINE_WIDTH ? split(word, /.M{0,4}/g) : [word];
    for (const part of parts) {
      const partWidth = widthOf(part);
      if (width + partWidth > PDF_LINE_WIDTH) {
        lines.push(line);
        line = [];
        width = 0;
      }
      line.push(...part);
      width += partWidth;
    }
  }
  return [...lines, line];
}

/** UTF-16BE without a byte order mark. */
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
