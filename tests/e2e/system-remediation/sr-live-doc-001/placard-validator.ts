import { expect } from "vitest";
import type { PlacardVersionRecord } from "@drts/contracts";

// PDF text extraction reports a run of spaces as a single space.
const collapseSpaces = (text: string) => text.replace(/\s+/g, " ").trim();

async function extractPdfLines(pdfBuffer: Buffer): Promise<string[]> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: false,
    disableFontFace: true,
  });
  const pdf = await task.promise;
  const lines: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const text = content.items
      .map((item: any) => (item.hasEOL ? `${item.str}\n` : item.str))
      .join("");
    lines.push(...text.split("\n").map(collapseSpaces));
  }
  return lines;
}

/**
 * Checks a downloaded placard PDF against the metadata that listed it, using
 * the three identifiers printed in the PDF header: Version Code, Placard ID
 * and the version ID that ends the Public Info Source line.
 */
export async function validatePlacardArtifact(
  placard: PlacardVersionRecord,
  bytes: Buffer,
) {
  const { placardVersionId, versionCode, publicInfoVersionId } = placard;
  const subjectId = placard.downloadMetadata?.subjectId;

  // The metadata is parsed JSON, so its declared type proves nothing here.
  for (const [field, value] of Object.entries({
    placardVersionId,
    versionCode,
    publicInfoVersionId,
    "downloadMetadata.subjectId": subjectId,
  })) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`Missing ${field} in placard metadata`);
    }
  }
  expect(subjectId, "downloadMetadata.subjectId").toBe(placardVersionId);

  // The header comes first. Disclosure text further down is free-form and may
  // repeat these labels, so only the first line with each label counts.
  const lines = await extractPdfLines(bytes);
  const headerLine = (label: string) =>
    lines.find((line) => line.startsWith(`${label}: `));

  expect(headerLine("Version Code")).toBe(
    `Version Code: ${collapseSpaces(versionCode)}`,
  );
  expect(headerLine("Placard ID")).toBe(`Placard ID: ${placardVersionId}`);
  const sourceSuffix = ` (${publicInfoVersionId})`;
  expect(
    headerLine("Public Info Source")?.slice(-sourceSuffix.length),
    "Public Info Source version ID",
  ).toBe(sourceSuffix);
}
