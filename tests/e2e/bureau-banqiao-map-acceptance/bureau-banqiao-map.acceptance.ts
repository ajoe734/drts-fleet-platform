import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, test, type Locator } from "@playwright/test";

import {
  BANQIAO_CASE,
  EXPECTED_CALLCENTER_VIEWPORT,
  EXPECTED_DISPATCH_VIEWPORT,
  EXPECTED_HISTORICAL_MISSING_COUNTS_BY_ZOOM,
  EXPECTED_HISTORICAL_MISSING_TOTAL,
  EXPECTED_MOCK_TILE_URL_TEMPLATE,
  EXPECTED_PACKAGED_TILE_COUNT,
  EXPECTED_ROOT_MOCK_TILE_PATH,
  PARENT_CANDIDATE_SHA,
  PARENT_MERGE_SHA,
  PARENT_PRODUCT_PR,
  PARENT_TASK_ID,
  TASK_ID,
  assertNoSensitiveData,
  collectTrackedProductFileHashes,
  isValidCommitSha,
  isValidSchematicMapTileSvg,
  loadBanqiaoTileInventory,
  sha256Hex,
} from "./banqiao-acceptance-contract";

interface VerifiedTileRecord {
  path: string;
  status: number;
  contentType: string | null;
  validSvg: boolean;
  bodySha256: string;
  candidateShaHeader: string | null;
  source: "browser_response" | "direct_fetch";
}

interface ZoomReceipt {
  zoom: number;
  renderMode: string | null;
  tileTemplateAttr?: string | null;
  tileCount: number;
  tilePaths: string[];
  historicalMissingRendered: string[];
  markersVisible?: {
    pickup: boolean;
    dropoff: boolean;
    candidate: boolean;
    routeLine: boolean;
  };
  pinVisible?: boolean;
}

interface PanReceipt {
  zoom: number;
  direction: "north" | "south" | "west" | "east";
  beforeCenter: { lat: number; lng: number };
  afterCenter: { lat: number; lng: number };
  tileCount: number;
  tilePaths: string[];
}

function toCamelCase(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(toCamelCase);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase()),
        toCamelCase(entry),
      ]),
    );
  }
  return value;
}

async function waitForMapTilesLoaded(container: Locator): Promise<string[]> {
  await expect(
    container.locator('img[src*="/mock-map-tiles/"]').first(),
  ).toBeVisible({
    timeout: 15_000,
  });

  const result = await container.evaluate(async (element) => {
    const imgs = Array.from(
      element.querySelectorAll<HTMLImageElement>(
        'img[src*="/mock-map-tiles/"]',
      ),
    );
    await Promise.all(
      imgs.map(
        (img) =>
          new Promise<void>((resolveLoad) => {
            if (img.complete) {
              resolveLoad();
              return;
            }
            const finish = () => resolveLoad();
            img.addEventListener("load", finish, { once: true });
            img.addEventListener("error", finish, { once: true });
          }),
      ),
    );
    return imgs.map((img) => ({
      src: img.getAttribute("src") ?? "",
      complete: img.complete,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
    }));
  });

  expect(result.length).toBeGreaterThan(0);
  for (const tile of result) {
    expect(
      tile.complete && tile.naturalWidth > 0 && tile.naturalHeight > 0,
      `Tile image failed to load cleanly: ${JSON.stringify(tile)}`,
    ).toBe(true);
  }

  return result.map((tile) => new URL(tile.src, "http://localhost").pathname);
}

test("Banqiao Station to New Taipei City Hall mock-tile acceptance on Dispatch (720x360) and Callcenter (640x280)", async ({
  page,
}, testInfo) => {
  if (process.env.GITHUB_ACTIONS !== "true") {
    throw new Error(
      "Bureau Banqiao hosted mock-tile acceptance is GitHub-hosted only and must never run on the worker VM.",
    );
  }

  const opsOrigin = (
    process.env.OPS_CONSOLE_URL || "http://localhost:3003"
  ).replace(/\/$/, "");
  const productSha =
    process.env.PRODUCT_SHA ||
    process.env.CANDIDATE_SHA ||
    process.env.GITHUB_SHA ||
    "";
  const harnessSha = process.env.HARNESS_SHA || process.env.GITHUB_SHA || "";
  const workflowSha = process.env.WORKFLOW_SHA || process.env.GITHUB_SHA || "";
  const productRepoRoot = resolve(
    process.env.PRODUCT_REPO_ROOT || process.cwd(),
  );
  const evidenceDir = resolve(
    process.env.BUREAU_BANQIAO_EVIDENCE_DIR ||
      ".artifacts/bureau-banqiao-map-acceptance",
  );
  const receiptPath = resolve(
    process.env.BUREAU_BANQIAO_RECEIPT_PATH ||
      resolve(evidenceDir, "isolated-browser-receipt.json"),
  );

  expect(
    isValidCommitSha(productSha),
    `PRODUCT_SHA must be a 40-char lowercase SHA, got: ${productSha}`,
  ).toBe(true);
  expect(
    isValidCommitSha(harnessSha),
    `HARNESS_SHA must be a 40-char lowercase SHA, got: ${harnessSha}`,
  ).toBe(true);

  await mkdir(evidenceDir, { recursive: true });

  const tileInventory = loadBanqiaoTileInventory(productRepoRoot);
  expect(tileInventory.packagedCount).toBe(EXPECTED_PACKAGED_TILE_COUNT);
  expect(tileInventory.missingTiles).toHaveLength(
    EXPECTED_HISTORICAL_MISSING_TOTAL,
  );
  expect(tileInventory.missingCountsByZoom).toEqual(
    EXPECTED_HISTORICAL_MISSING_COUNTS_BY_ZOOM,
  );
  const historicalMissingPathSet = new Set(
    tileInventory.missingTiles.map((tile) => tile.path),
  );
  const productFileHashes = collectTrackedProductFileHashes(productRepoRoot);

  const verifiedTiles = new Map<string, VerifiedTileRecord>();
  const failedTileResponses: Array<{
    path: string;
    status: number;
    contentType: string | null;
    candidateShaHeader: string | null;
    reason: string;
  }> = [];
  const pageErrors: string[] = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });

  page.on("response", async (response) => {
    let pathname: string;
    try {
      pathname = new URL(response.url()).pathname;
    } catch {
      return;
    }
    if (!pathname.startsWith("/mock-map-tiles/")) {
      return;
    }
    const status = response.status();
    const contentType = response.headers()["content-type"] ?? null;
    const candidateShaHeader =
      response.headers()["x-drts-candidate-sha"] ?? null;
    if (status !== 200) {
      failedTileResponses.push({
        path: pathname,
        status,
        contentType,
        candidateShaHeader,
        reason: "unexpected_http_status",
      });
      return;
    }
    if (candidateShaHeader !== productSha) {
      failedTileResponses.push({
        path: pathname,
        status,
        contentType,
        candidateShaHeader,
        reason: "candidate_sha_mismatch",
      });
      return;
    }
    try {
      const body = await response.text();
      const validSvg = isValidSchematicMapTileSvg(contentType, body);
      if (!validSvg) {
        failedTileResponses.push({
          path: pathname,
          status,
          contentType,
          candidateShaHeader,
          reason: "invalid_svg_body_or_content_type",
        });
        return;
      }
      verifiedTiles.set(pathname, {
        path: pathname,
        status,
        contentType,
        validSvg,
        bodySha256: sha256Hex(body),
        candidateShaHeader,
        source: "browser_response",
      });
    } catch {
      // Response body may be evicted on rapid navigation; verifyTilePaths ensures HTTP 200 SVG verification.
    }
  });

  async function ensureTilePathsVerified(paths: string[]): Promise<void> {
    for (const tilePath of paths) {
      if (verifiedTiles.has(tilePath)) {
        continue;
      }
      const response = await page.request.get(`${opsOrigin}${tilePath}`);
      const status = response.status();
      const contentType = response.headers()["content-type"] ?? null;
      const candidateShaHeader =
        response.headers()["x-drts-candidate-sha"] ?? null;
      const body = await response.text();
      const validSvg = isValidSchematicMapTileSvg(contentType, body);
      expect(status, `Expected HTTP 200 for ${tilePath}`).toBe(200);
      expect(validSvg, `Expected valid schematic SVG for ${tilePath}`).toBe(
        true,
      );
      expect(candidateShaHeader).toBe(productSha);
      verifiedTiles.set(tilePath, {
        path: tilePath,
        status,
        contentType,
        validSvg,
        bodySha256: sha256Hex(body),
        candidateShaHeader,
        source: "direct_fetch",
      });
    }
  }

  async function captureScreenshot(name: string): Promise<string> {
    const fileName = `${name}.png`;
    const filePath = resolve(evidenceDir, fileName);
    await page.screenshot({ path: filePath, fullPage: true });
    await testInfo.attach(name, { path: filePath, contentType: "image/png" });
    return fileName;
  }

  // Keep candidate location well inside API's 90s LOCATION_FRESHNESS_WINDOW_MS
  // (apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service.ts).
  const DRIVER_HEARTBEAT_REFRESH_INTERVAL_MS = 30_000;
  let lastDriverHeartbeatAtMs = 0;

  async function refreshBanqiaoDriverHeartbeat(force = false): Promise<void> {
    const now = Date.now();
    if (
      !force &&
      now - lastDriverHeartbeatAtMs < DRIVER_HEARTBEAT_REFRESH_INTERVAL_MS
    ) {
      return;
    }
    const heartbeatResponse = await page.request.post(
      `${opsOrigin}/control-plane-proxy/regulatory-registry/driver-location`,
      {
        headers: { Origin: opsOrigin },
        data: {
          driverId: BANQIAO_CASE.driver.driverId,
          lat: BANQIAO_CASE.driver.lat,
          lng: BANQIAO_CASE.driver.lng,
          accuracyM: BANQIAO_CASE.driver.accuracyM,
          recordedAt: new Date().toISOString(),
        },
      },
    );
    expect(
      heartbeatResponse.status(),
      `Driver heartbeat failed: ${await heartbeatResponse.text()}`,
    ).toBeLessThan(300);
    lastDriverHeartbeatAtMs = Date.now();
  }

  let createdOrderId: string | null = null;
  let createdOrderNo: string | null = null;
  let createdDispatchJobId: string | null = null;
  const screenshots: string[] = [];

  try {
    await page
      .context()
      .addCookies([{ name: "drts-locale-v2", value: "zh", url: opsOrigin }]);

    // 1. Verify /api/map-provider-config proves mock/fallback schematic mode
    const configResponse = await page.request.get(
      `${opsOrigin}/api/map-provider-config`,
    );
    expect(configResponse.status()).toBe(200);
    expect(configResponse.headers()["x-drts-candidate-sha"]).toBe(productSha);
    const mapProviderConfig = (await configResponse.json()) as {
      provider: string;
      enabled: boolean;
      browserKey: string | null;
      mapId: string | null;
      reasonCode: string | null;
    };
    expect(mapProviderConfig).toEqual({
      provider: "fallback",
      enabled: false,
      browserKey: null,
      mapId: null,
      reasonCode: "provider_not_external",
    });

    // 2. Seed fresh Banqiao driver location heartbeat via real regulatory-registry API
    await refreshBanqiaoDriverHeartbeat(true);

    // 3. Create the synthetic Banqiao Station -> New Taipei City Hall order through the real API
    const createOrderResponse = await page.request.post(
      `${opsOrigin}/control-plane-proxy/orders`,
      {
        headers: {
          Origin: opsOrigin,
          "idempotency-key": randomUUID(),
        },
        data: {
          pickup: {
            address: BANQIAO_CASE.pickup.address,
            addressName: BANQIAO_CASE.pickup.label,
            lat: BANQIAO_CASE.pickup.lat,
            lng: BANQIAO_CASE.pickup.lng,
          },
          dropoff: {
            address: BANQIAO_CASE.dropoff.address,
            addressName: BANQIAO_CASE.dropoff.label,
            lat: BANQIAO_CASE.dropoff.lat,
            lng: BANQIAO_CASE.dropoff.lng,
          },
          passenger: {
            passengerId: BANQIAO_CASE.passenger.passengerId,
            name: BANQIAO_CASE.passenger.name,
            phone: BANQIAO_CASE.passenger.phone,
          },
        },
      },
    );
    expect(
      createOrderResponse.status(),
      `Create Banqiao order failed: ${await createOrderResponse.text()}`,
    ).toBe(201);
    const createdOrderPayload = toCamelCase(
      await createOrderResponse.json(),
    ) as {
      data: { orderId: string; orderNo: string; status: string };
    };
    createdOrderId = createdOrderPayload.data.orderId;
    createdOrderNo = createdOrderPayload.data.orderNo;

    // 4. Create the dispatch job through the real Ops workspace control
    const detailNav = await page.goto(
      `${opsOrigin}/dispatch/${createdOrderId}`,
      { waitUntil: "domcontentloaded" },
    );
    expect(detailNav?.status()).toBe(200);
    expect(detailNav?.headers()["x-drts-candidate-sha"]).toBe(productSha);
    await expect(
      page.locator(`[data-ops-order-id="${createdOrderId}"]`),
    ).toBeVisible();
    const createDispatchButton = page.locator(
      '[data-drt-operation="ops-dispatch-create"]',
    );
    await expect(createDispatchButton).toBeVisible();
    const [dispatchCreateResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname ===
            `/control-plane-proxy/orders/${createdOrderId}/dispatch`,
      ),
      createDispatchButton.click(),
    ]);
    expect(dispatchCreateResponse.status()).toBe(201);

    const dispatchTasksResponse = await page.request.get(
      `${opsOrigin}/control-plane-proxy/dispatch/tasks?recentDays=30`,
    );
    expect(dispatchTasksResponse.status()).toBe(200);
    const dispatchTasksPayload = toCamelCase(
      await dispatchTasksResponse.json(),
    ) as {
      data: { items: Array<{ dispatchJobId: string; orderId: string }> };
    };
    const banqiaoJob = dispatchTasksPayload.data.items.find(
      (item) => item.orderId === createdOrderId,
    );
    expect(banqiaoJob, "Banqiao dispatch job must exist").toBeTruthy();
    createdDispatchJobId = banqiaoJob!.dispatchJobId;

    const candidatesResponse = await page.request.get(
      `${opsOrigin}/control-plane-proxy/dispatch/tasks/${createdDispatchJobId}/candidates`,
    );
    expect(candidatesResponse.status()).toBe(200);
    const candidatesPayload = toCamelCase(await candidatesResponse.json()) as {
      data: {
        items: Array<{
          driverId: string;
          vehicleId: string;
          currentLocation?: { lat: number; lng: number } | null;
        }>;
      };
    };
    const banqiaoCandidate = candidatesPayload.data.items.find(
      (item) =>
        item.driverId === BANQIAO_CASE.driver.driverId &&
        Boolean(item.currentLocation),
    );
    expect(
      banqiaoCandidate,
      "Eligible Banqiao driver candidate with fresh location must be returned",
    ).toBeTruthy();

    // 5. Dispatch Map Board (720x360): zoom 3-18 + 4-direction pan + markers
    const dispatchZoomUrl = (zoom: number) =>
      `${opsOrigin}/dispatch?board=ready&mapLat=${BANQIAO_CASE.center.lat}&mapLng=${BANQIAO_CASE.center.lng}&mapZoom=${zoom}`;

    await refreshBanqiaoDriverHeartbeat(true);
    const dispatchNav = await page.goto(dispatchZoomUrl(8), {
      waitUntil: "domcontentloaded",
    });
    expect(dispatchNav?.status()).toBe(200);
    expect(dispatchNav?.headers()["x-drts-candidate-sha"]).toBe(productSha);

    const dispatchMap = page.locator("[data-ops-map-zoom]");
    await expect(dispatchMap).toBeVisible({ timeout: 15_000 });
    await expect(dispatchMap).toHaveAttribute("data-ops-map-zoom", "8", {
      timeout: 15_000,
    });
    await expect(dispatchMap).toHaveAttribute(
      "data-ops-map-render-mode",
      "tile",
    );
    await expect(dispatchMap).toHaveAttribute(
      "data-ops-map-tile-template",
      "configured",
    );

    const dispatchBaseLayer = dispatchMap.locator(
      "[data-google-map-base-layer]",
    );
    await expect(dispatchBaseLayer).toHaveAttribute(
      "data-google-map-provider",
      "fallback",
      { timeout: 15_000 },
    );
    await expect(dispatchBaseLayer).toHaveAttribute(
      "data-google-map-status",
      "fallback",
    );
    await expect(dispatchBaseLayer).toHaveAttribute(
      "data-google-map-reason",
      "provider_not_external",
    );

    const dispatchBox = await dispatchMap.boundingBox();
    expect(dispatchBox).not.toBeNull();
    expect(Math.round(dispatchBox!.height)).toBe(
      EXPECTED_DISPATCH_VIEWPORT.height,
    );
    expect(dispatchBox!.width).toBeGreaterThan(0);

    async function inspectDispatchAtZoom(
      expectedZoom: number,
    ): Promise<ZoomReceipt> {
      await expect(dispatchMap).toHaveAttribute(
        "data-ops-map-zoom",
        String(expectedZoom),
        { timeout: 15_000 },
      );
      await expect(dispatchMap).toHaveAttribute(
        "data-ops-map-render-mode",
        "tile",
      );
      await expect(dispatchMap).toHaveAttribute(
        "data-ops-map-tile-template",
        "configured",
      );
      const tilePaths = await waitForMapTilesLoaded(dispatchMap);
      await ensureTilePathsVerified(tilePaths);

      const pickupPin = dispatchMap.locator(
        `[data-ops-map-order-id="${createdOrderId}"][data-ops-map-point-kind="pickup"]`,
      );
      const dropoffPin = dispatchMap.locator(
        `[data-ops-map-order-id="${createdOrderId}"][data-ops-map-point-kind="dropoff"]`,
      );
      const candidatePin = dispatchMap.locator(
        `[data-ops-map-order-id="${createdOrderId}"][data-ops-map-job-id="${createdDispatchJobId}"][data-ops-map-point-kind="candidate"]`,
      );
      const routeLine = dispatchMap.locator(
        `[data-ops-map-route-layer="true"] [data-ops-map-route-line="${createdOrderId}:route"]`,
      );

      await expect(pickupPin).toBeVisible();
      await expect(pickupPin).toHaveText("P");
      await expect(dropoffPin).toBeVisible();
      await expect(dropoffPin).toHaveText("D");
      await expect(candidatePin).toBeVisible();
      await expect(candidatePin).toHaveText("C");
      await expect(candidatePin).toHaveAttribute(
        "data-ops-map-freshness",
        "fresh",
      );
      await expect(routeLine).toHaveCount(1);

      const historicalMissingRendered = tilePaths.filter((tilePath) =>
        historicalMissingPathSet.has(tilePath),
      );

      return {
        zoom: expectedZoom,
        renderMode: await dispatchMap.getAttribute("data-ops-map-render-mode"),
        tileTemplateAttr: await dispatchMap.getAttribute(
          "data-ops-map-tile-template",
        ),
        tileCount: tilePaths.length,
        tilePaths,
        historicalMissingRendered,
        markersVisible: {
          pickup: await pickupPin.isVisible(),
          dropoff: await dropoffPin.isVisible(),
          candidate: await candidatePin.isVisible(),
          routeLine: (await routeLine.count()) === 1,
        },
      };
    }

    const dispatchZoomReceiptsByLevel = new Map<number, ZoomReceipt>();
    const observedHistoricalMissingInDispatch = new Set<string>();

    // Step down from zoom 8 to zoom 3 via real Zoom Out UI control
    dispatchZoomReceiptsByLevel.set(8, await inspectDispatchAtZoom(8));
    screenshots.push(await captureScreenshot("01-dispatch-banqiao-zoom-8"));

    const zoomOutLink = page.getByRole("link", { name: "縮小", exact: true });
    const zoomInLink = page.getByRole("link", { name: "放大", exact: true });

    for (let z = 7; z >= 3; z -= 1) {
      await refreshBanqiaoDriverHeartbeat();
      await Promise.all([
        page.waitForURL(new RegExp(`mapZoom=${z}(?:&|$)`), {
          waitUntil: "domcontentloaded",
        }),
        zoomOutLink.click(),
      ]);
      const zoomReceipt = await inspectDispatchAtZoom(z);
      dispatchZoomReceiptsByLevel.set(z, zoomReceipt);
    }

    // Step up from zoom 3 to zoom 18 via real Zoom In UI control
    for (let z = 4; z <= 18; z += 1) {
      await refreshBanqiaoDriverHeartbeat();
      await Promise.all([
        page.waitForURL(new RegExp(`mapZoom=${z}(?:&|$)`), {
          waitUntil: "domcontentloaded",
        }),
        zoomInLink.click(),
      ]);
      const zoomReceipt = await inspectDispatchAtZoom(z);
      dispatchZoomReceiptsByLevel.set(z, zoomReceipt);
      for (const path of zoomReceipt.historicalMissingRendered) {
        observedHistoricalMissingInDispatch.add(path);
      }
      if (z === 15) {
        screenshots.push(
          await captureScreenshot("02-dispatch-banqiao-zoom-15"),
        );
      }
      if (z === 18) {
        screenshots.push(
          await captureScreenshot("03-dispatch-banqiao-zoom-18"),
        );
      }
    }

    expect(dispatchZoomReceiptsByLevel.size).toBe(16);
    expect(observedHistoricalMissingInDispatch.size).toBe(
      EXPECTED_HISTORICAL_MISSING_TOTAL,
    );
    expect(Array.from(observedHistoricalMissingInDispatch).sort()).toEqual(
      Array.from(historicalMissingPathSet).sort(),
    );

    // 4-direction pan via real UI controls at zoom 8 and zoom 16
    const dispatchPanReceipts: PanReceipt[] = [];
    const panDefinitions: ReadonlyArray<{
      direction: "north" | "south" | "west" | "east";
      label: string;
    }> = [
      { direction: "north", label: "北" },
      { direction: "south", label: "南" },
      { direction: "west", label: "西" },
      { direction: "east", label: "東" },
    ];

    for (const panZoom of [8, 16]) {
      for (const { direction, label } of panDefinitions) {
        await refreshBanqiaoDriverHeartbeat();
        await page.goto(dispatchZoomUrl(panZoom), {
          waitUntil: "domcontentloaded",
        });
        await expect(dispatchMap).toHaveAttribute(
          "data-ops-map-zoom",
          String(panZoom),
          { timeout: 15_000 },
        );
        await expect(dispatchMap).toHaveAttribute(
          "data-ops-map-center-lat",
          BANQIAO_CASE.center.lat.toFixed(6),
          { timeout: 15_000 },
        );
        await expect(dispatchMap).toHaveAttribute(
          "data-ops-map-center-lng",
          BANQIAO_CASE.center.lng.toFixed(6),
          { timeout: 15_000 },
        );
        const beforeLat = Number(
          await dispatchMap.getAttribute("data-ops-map-center-lat"),
        );
        const beforeLng = Number(
          await dispatchMap.getAttribute("data-ops-map-center-lng"),
        );

        const panLink = dispatchMap.getByRole("link", {
          name: label,
          exact: true,
        });
        const expectedHref = await panLink.getAttribute("href");
        expect(expectedHref).toBeTruthy();
        const expectedUrl = new URL(expectedHref!, opsOrigin);
        const expectedLat = Number(expectedUrl.searchParams.get("mapLat"));
        const expectedLng = Number(expectedUrl.searchParams.get("mapLng"));
        expect(Number.isFinite(expectedLat)).toBe(true);
        expect(Number.isFinite(expectedLng)).toBe(true);

        await Promise.all([
          page.waitForURL(
            (url) => `${url.pathname}${url.search}` === expectedHref,
            { waitUntil: "domcontentloaded" },
          ),
          panLink.click(),
        ]);

        // Wait for Next.js App Router soft-navigation RSC commit to update map center
        // before reading afterLat/afterLng and inspecting rendered tile <img> elements.
        await expect
          .poll(
            async () => {
              const lat = Number(
                await dispatchMap.getAttribute("data-ops-map-center-lat"),
              );
              const lng = Number(
                await dispatchMap.getAttribute("data-ops-map-center-lng"),
              );
              return (
                Number.isFinite(lat) &&
                Number.isFinite(lng) &&
                Math.abs(lat - expectedLat) < 1e-5 &&
                Math.abs(lng - expectedLng) < 1e-5 &&
                (direction === "north" || direction === "south"
                  ? lat !== beforeLat
                  : lng !== beforeLng)
              );
            },
            { timeout: 15_000 },
          )
          .toBe(true);

        const afterLat = Number(
          await dispatchMap.getAttribute("data-ops-map-center-lat"),
        );
        const afterLng = Number(
          await dispatchMap.getAttribute("data-ops-map-center-lng"),
        );
        if (direction === "north") {
          expect(afterLat).toBeGreaterThan(beforeLat);
        } else if (direction === "south") {
          expect(afterLat).toBeLessThan(beforeLat);
        } else if (direction === "west") {
          expect(afterLng).toBeLessThan(beforeLng);
        } else {
          expect(afterLng).toBeGreaterThan(beforeLng);
        }

        const tilePaths = await waitForMapTilesLoaded(dispatchMap);
        await ensureTilePathsVerified(tilePaths);
        dispatchPanReceipts.push({
          zoom: panZoom,
          direction,
          beforeCenter: { lat: beforeLat, lng: beforeLng },
          afterCenter: { lat: afterLat, lng: afterLng },
          tileCount: tilePaths.length,
          tilePaths,
        });
      }
    }

    // Verify Reset Map UI link
    const beforeResetCenterLng = await dispatchMap.getAttribute(
      "data-ops-map-center-lng",
    );
    const resetMapLink = page.getByRole("link", {
      name: "重設地圖",
      exact: true,
    });
    const resetHref = await resetMapLink.getAttribute("href");
    expect(resetHref).toBeTruthy();
    await Promise.all([
      page.waitForURL((url) => `${url.pathname}${url.search}` === resetHref, {
        waitUntil: "domcontentloaded",
      }),
      resetMapLink.click(),
    ]);
    await expect
      .poll(async () => dispatchMap.getAttribute("data-ops-map-center-lng"), {
        timeout: 15_000,
      })
      .not.toBe(beforeResetCenterLng);
    await expect(dispatchMap).toHaveAttribute(
      "data-ops-map-render-mode",
      "tile",
      { timeout: 15_000 },
    );
    await waitForMapTilesLoaded(dispatchMap);

    // 6. Callcenter Interactive Map (640x280): pickup (Banqiao Station) + dropoff (New Taipei City Hall)
    const callcenterNav = await page.goto(`${opsOrigin}/callcenter`, {
      waitUntil: "domcontentloaded",
    });
    expect(callcenterNav?.status()).toBe(200);
    expect(callcenterNav?.headers()["x-drts-candidate-sha"]).toBe(productSha);

    async function verifyCallcenterStopMap(
      stopKind: "pickup" | "dropoff",
      point: { lat: number; lng: number; label: string },
    ): Promise<{
      stopKind: "pickup" | "dropoff";
      viewBox: string | null;
      measuredBox: { width: number; height: number };
      baseLayer: {
        provider: string | null;
        status: string | null;
        reason: string | null;
      };
      zoomLevels: ZoomReceipt[];
      panChecks: PanReceipt[];
    }> {
      const picker = page.locator(
        `[data-address-map-picker="callcenter-${stopKind}-map"]`,
      );
      await expect(picker).toBeVisible({ timeout: 15_000 });

      const latInput = picker.getByLabel("緯度", { exact: true });
      const manualToggle = picker.getByRole("button", {
        name: "手動輸入座標",
        exact: true,
      });
      await expect
        .poll(
          async () => {
            if (await latInput.isVisible()) {
              return true;
            }
            if (await manualToggle.isVisible()) {
              await manualToggle.click();
            }
            return latInput.isVisible();
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      await latInput.fill(String(point.lat));
      await picker.getByLabel("經度", { exact: true }).fill(String(point.lng));
      const reasonInput = picker.getByLabel("手動定位原因", { exact: true });
      if (await reasonInput.isVisible()) {
        await reasonInput.fill(
          `Banqiao mock-tile hosted acceptance (${point.label})`,
        );
      }
      await picker
        .getByRole("button", { name: "使用這個位置", exact: true })
        .click();

      const mapRoot = picker.locator(
        `[data-callcenter-interactive-map="callcenter-${stopKind}-map-interactive-map"]`,
      );
      await expect(mapRoot).toBeVisible({ timeout: 15_000 });
      await expect(mapRoot).toHaveAttribute("data-map-render-mode", "tile");
      await expect(mapRoot).toHaveAttribute(
        "data-selected-lat",
        point.lat.toFixed(6),
      );
      await expect(mapRoot).toHaveAttribute(
        "data-selected-lng",
        point.lng.toFixed(6),
      );

      const overlaySvg = mapRoot.locator("svg[data-callcenter-map-overlays]");
      const viewBox = await overlaySvg.getAttribute("viewBox");
      expect(viewBox).toBe(
        `0 0 ${EXPECTED_CALLCENTER_VIEWPORT.width} ${EXPECTED_CALLCENTER_VIEWPORT.height}`,
      );

      const canvas = mapRoot.locator('[role="application"]');
      const canvasBox = await canvas.boundingBox();
      expect(canvasBox).not.toBeNull();
      expect(Math.round(canvasBox!.height)).toBe(
        EXPECTED_CALLCENTER_VIEWPORT.height,
      );
      expect(canvasBox!.width).toBeGreaterThan(0);

      const baseLayer = mapRoot.locator("[data-google-map-base-layer]");
      await expect(baseLayer).toHaveAttribute(
        "data-google-map-provider",
        "fallback",
        { timeout: 15_000 },
      );
      await expect(baseLayer).toHaveAttribute(
        "data-google-map-status",
        "fallback",
      );
      await expect(baseLayer).toHaveAttribute(
        "data-google-map-reason",
        "provider_not_external",
      );

      const pin = mapRoot.locator(`[data-callcenter-map-pin="${stopKind}"]`);
      await expect(pin).toBeVisible();

      const zoomOutBtn = mapRoot.getByRole("button", {
        name: "縮小地圖",
        exact: true,
      });
      const zoomInBtn = mapRoot.getByRole("button", {
        name: "放大地圖",
        exact: true,
      });

      // Step down from default zoom 14 to zoom 3
      let currentZoom = Number(await mapRoot.getAttribute("data-map-zoom"));
      while (currentZoom > 3) {
        await zoomOutBtn.click();
        currentZoom -= 1;
        await expect(mapRoot).toHaveAttribute(
          "data-map-zoom",
          String(currentZoom),
        );
      }
      await expect(zoomOutBtn).toBeDisabled();

      const zoomLevels: ZoomReceipt[] = [];
      for (let z = 3; z <= 18; z += 1) {
        if (z > 3) {
          await zoomInBtn.click();
        }
        await expect(mapRoot).toHaveAttribute("data-map-zoom", String(z));
        await expect(mapRoot).toHaveAttribute("data-map-render-mode", "tile");
        await expect(pin).toBeVisible();
        const tilePaths = await waitForMapTilesLoaded(mapRoot);
        await ensureTilePathsVerified(tilePaths);
        zoomLevels.push({
          zoom: z,
          renderMode: await mapRoot.getAttribute("data-map-render-mode"),
          tileCount: tilePaths.length,
          tilePaths,
          historicalMissingRendered: tilePaths.filter((tilePath) =>
            historicalMissingPathSet.has(tilePath),
          ),
          pinVisible: await pin.isVisible(),
        });
      }
      await expect(zoomInBtn).toBeDisabled();

      // Step back to zoom 16 and verify 4-direction interactive canvas shift
      await zoomOutBtn.click();
      await zoomOutBtn.click();
      await expect(mapRoot).toHaveAttribute("data-map-zoom", "16");

      const panChecks: PanReceipt[] = [];
      const clickOffsets: ReadonlyArray<{
        direction: "north" | "south" | "west" | "east";
        dxRatio: number;
        dyRatio: number;
      }> = [
        { direction: "north", dxRatio: 0.5, dyRatio: 0.2 },
        { direction: "south", dxRatio: 0.5, dyRatio: 0.8 },
        { direction: "west", dxRatio: 0.2, dyRatio: 0.5 },
        { direction: "east", dxRatio: 0.8, dyRatio: 0.5 },
      ];

      for (const { direction, dxRatio, dyRatio } of clickOffsets) {
        // Re-center to exact Banqiao coordinate before each direction
        await picker
          .getByLabel("緯度", { exact: true })
          .fill(String(point.lat));
        await picker
          .getByLabel("經度", { exact: true })
          .fill(String(point.lng));
        await picker
          .getByRole("button", { name: "使用這個位置", exact: true })
          .click();
        await expect(mapRoot).toHaveAttribute(
          "data-selected-lat",
          point.lat.toFixed(6),
        );

        const freshBox = await canvas.boundingBox();
        expect(freshBox).not.toBeNull();
        await canvas.click({
          position: {
            x: Math.round(freshBox!.width * dxRatio),
            y: Math.round(freshBox!.height * dyRatio),
          },
        });

        await expect
          .poll(async () => ({
            lat: Number(await mapRoot.getAttribute("data-selected-lat")),
            lng: Number(await mapRoot.getAttribute("data-selected-lng")),
          }))
          .not.toEqual({ lat: point.lat, lng: point.lng });

        const afterLat = Number(
          await mapRoot.getAttribute("data-selected-lat"),
        );
        const afterLng = Number(
          await mapRoot.getAttribute("data-selected-lng"),
        );
        if (direction === "north") {
          expect(afterLat).toBeGreaterThan(point.lat);
        } else if (direction === "south") {
          expect(afterLat).toBeLessThan(point.lat);
        } else if (direction === "west") {
          expect(afterLng).toBeLessThan(point.lng);
        } else {
          expect(afterLng).toBeGreaterThan(point.lng);
        }

        const tilePaths = await waitForMapTilesLoaded(mapRoot);
        await ensureTilePathsVerified(tilePaths);
        panChecks.push({
          zoom: 16,
          direction,
          beforeCenter: { lat: point.lat, lng: point.lng },
          afterCenter: { lat: afterLat, lng: afterLng },
          tileCount: tilePaths.length,
          tilePaths,
        });
      }

      // Restore exact Banqiao coordinate before screenshot
      await picker.getByLabel("緯度", { exact: true }).fill(String(point.lat));
      await picker.getByLabel("經度", { exact: true }).fill(String(point.lng));
      await picker
        .getByRole("button", { name: "使用這個位置", exact: true })
        .click();
      await expect(mapRoot).toHaveAttribute(
        "data-selected-lat",
        point.lat.toFixed(6),
      );
      await waitForMapTilesLoaded(mapRoot);

      return {
        stopKind,
        viewBox,
        measuredBox: {
          width: Math.round(canvasBox!.width),
          height: Math.round(canvasBox!.height),
        },
        baseLayer: {
          provider: await baseLayer.getAttribute("data-google-map-provider"),
          status: await baseLayer.getAttribute("data-google-map-status"),
          reason: await baseLayer.getAttribute("data-google-map-reason"),
        },
        zoomLevels,
        panChecks,
      };
    }

    const callcenterPickupReceipt = await verifyCallcenterStopMap(
      "pickup",
      BANQIAO_CASE.pickup,
    );
    const callcenterDropoffReceipt = await verifyCallcenterStopMap(
      "dropoff",
      BANQIAO_CASE.dropoff,
    );
    screenshots.push(
      await captureScreenshot("04-callcenter-banqiao-pickup-dropoff-maps"),
    );

    // 7. Direct HTTP verification of all 22 historically missing tiles, negative tile path, and original download route
    const historicalMissingDirectChecks = [];
    for (const tile of tileInventory.missingTiles) {
      const response = await page.request.get(`${opsOrigin}${tile.path}`);
      const status = response.status();
      const contentType = response.headers()["content-type"] ?? null;
      const candidateShaHeader =
        response.headers()["x-drts-candidate-sha"] ?? null;
      const body = await response.text();
      const validSvg = isValidSchematicMapTileSvg(contentType, body);
      const bodySha256 = sha256Hex(body);
      expect(
        status,
        `Historical missing tile ${tile.path} must return 200`,
      ).toBe(200);
      expect(validSvg).toBe(true);
      expect(bodySha256).toBe(tileInventory.rootTileSha256);
      expect(candidateShaHeader).toBe(productSha);
      historicalMissingDirectChecks.push({
        zoom: tile.zoom,
        x: tile.x,
        y: tile.y,
        path: tile.path,
        status,
        contentType,
        validSvg,
        bodySha256,
        matchesRootTileSha256: bodySha256 === tileInventory.rootTileSha256,
        candidateShaHeader,
      });
    }

    const nonCoordTileResponse = await page.request.get(
      `${opsOrigin}/mock-map-tiles/labels.svg`,
    );
    expect(nonCoordTileResponse.status()).toBe(404);
    expect(nonCoordTileResponse.headers()["x-drts-candidate-sha"]).toBe(
      productSha,
    );

    const incompleteDownloadPath =
      "/downloads/receipt/banqiao-acceptance-probe?token=synthetic-signature&lang=zh-TW";
    const incompleteDownloadResponse = await page.request.get(
      `${opsOrigin}${incompleteDownloadPath}`,
    );
    expect(incompleteDownloadResponse.status()).toBe(400);
    expect(incompleteDownloadResponse.headers()["x-drts-candidate-sha"]).toBe(
      productSha,
    );
    const incompleteDownloadJson =
      (await incompleteDownloadResponse.json()) as {
        error?: { code?: string };
      };
    expect(incompleteDownloadJson.error?.code).toBe(
      "CONTROLLED_DOWNLOAD_LINK_INCOMPLETE",
    );

    const invalidSigDownloadPath =
      "/downloads/receipt/banqiao-acceptance-probe?signed_at=2026-12-03T00%3A00%3A00.000Z&expires_at=2026-12-03T01%3A00%3A00.000Z&key_id=v1&manifest_hash=0000000000000000&sig=synthetic-invalid-signature&sig_v=1";
    const invalidSigDownloadResponse = await page.request.get(
      `${opsOrigin}${invalidSigDownloadPath}`,
    );
    expect(invalidSigDownloadResponse.status()).toBe(403);
    expect(invalidSigDownloadResponse.headers()["x-drts-candidate-sha"]).toBe(
      productSha,
    );
    const invalidSigDownloadJson =
      (await invalidSigDownloadResponse.json()) as {
        error?: { code?: string };
      };
    expect(invalidSigDownloadJson.error?.code).toBe(
      "CONTROLLED_DOWNLOAD_SIGNATURE_INVALID",
    );

    expect(failedTileResponses).toEqual([]);
    expect(pageErrors).toEqual([]);

    const receipt = {
      taskId: TASK_ID,
      parentTaskId: PARENT_TASK_ID,
      evidenceKind: "isolated_hosted_runner_browser_acceptance",
      parentTaskAcceptanceGranted: false,
      generatedAt: new Date().toISOString(),
      provenance: {
        productSha,
        harnessSha,
        workflowSha,
        parentProductPr: PARENT_PRODUCT_PR,
        parentCandidateSha: PARENT_CANDIDATE_SHA,
        parentMergeSha: PARENT_MERGE_SHA,
        packagedTileCount: tileInventory.packagedCount,
        rootMockTilePath: EXPECTED_ROOT_MOCK_TILE_PATH,
        rootMockTileSha256: tileInventory.rootTileSha256,
        buildNextPublicMapTileUrlTemplate: EXPECTED_MOCK_TILE_URL_TEMPLATE,
        runtimeMapProviderMode: "mock",
        trackedProductFiles: productFileHashes,
      },
      caseIdentity: {
        pickup: BANQIAO_CASE.pickup,
        dropoff: BANQIAO_CASE.dropoff,
        driver: {
          driverId: BANQIAO_CASE.driver.driverId,
          lat: BANQIAO_CASE.driver.lat,
          lng: BANQIAO_CASE.driver.lng,
        },
        createdOrderId,
        createdOrderNo,
        createdDispatchJobId,
      },
      schematicMapDistinction: {
        mapProviderConfig,
        dispatchBaseLayer: {
          provider: "fallback",
          status: "fallback",
          reason: "provider_not_external",
        },
        callcenterPickupBaseLayer: callcenterPickupReceipt.baseLayer,
        callcenterDropoffBaseLayer: callcenterDropoffReceipt.baseLayer,
      },
      dispatchMap720x360: {
        logicalViewport: EXPECTED_DISPATCH_VIEWPORT,
        measuredBox: {
          width: Math.round(dispatchBox!.width),
          height: Math.round(dispatchBox!.height),
        },
        zoomLevelsCount: dispatchZoomReceiptsByLevel.size,
        zoomLevels: Array.from(dispatchZoomReceiptsByLevel.entries())
          .sort(([a], [b]) => a - b)
          .map(([, entry]) => entry),
        panChecks: dispatchPanReceipts,
        observedHistoricalMissingCount:
          observedHistoricalMissingInDispatch.size,
      },
      callcenterMaps640x280: {
        logicalViewport: EXPECTED_CALLCENTER_VIEWPORT,
        pickup: callcenterPickupReceipt,
        dropoff: callcenterDropoffReceipt,
      },
      historicalMissing22DirectChecks: {
        expectedCount: EXPECTED_HISTORICAL_MISSING_TOTAL,
        expectedCountsByZoom: EXPECTED_HISTORICAL_MISSING_COUNTS_BY_ZOOM,
        passedCount: historicalMissingDirectChecks.length,
        tiles: historicalMissingDirectChecks,
      },
      routePreservation: {
        negativeNonCoordinateTile: {
          path: "/mock-map-tiles/labels.svg",
          status: nonCoordTileResponse.status(),
          candidateShaHeader:
            nonCoordTileResponse.headers()["x-drts-candidate-sha"] ?? null,
        },
        originalDownloadIncompleteProbe: {
          path: incompleteDownloadPath,
          status: incompleteDownloadResponse.status(),
          errorCode: incompleteDownloadJson.error?.code ?? null,
          candidateShaHeader:
            incompleteDownloadResponse.headers()["x-drts-candidate-sha"] ??
            null,
        },
        originalDownloadSignatureProbe: {
          path: "/downloads/receipt/banqiao-acceptance-probe",
          status: invalidSigDownloadResponse.status(),
          errorCode: invalidSigDownloadJson.error?.code ?? null,
          candidateShaHeader:
            invalidSigDownloadResponse.headers()["x-drts-candidate-sha"] ??
            null,
        },
      },
      networkSummary: {
        uniqueVerifiedTileCount: verifiedTiles.size,
        failedTileResponseCount: failedTileResponses.length,
        pageErrorCount: pageErrors.length,
      },
      screenshots,
    };

    assertNoSensitiveData(receipt);
    await writeFile(
      receiptPath,
      `${JSON.stringify(receipt, null, 2)}\n`,
      "utf8",
    );
  } finally {
    if (createdOrderId) {
      const cancelResponse = await page.request
        .post(
          `${opsOrigin}/control-plane-proxy/passenger/orders/${createdOrderId}/cancel`,
          {
            headers: { Origin: opsOrigin },
            data: { reason: "bureau_banqiao_mock_tile_acceptance_cleanup" },
          },
        )
        .catch(() => null);
      if (cancelResponse && cancelResponse.status() !== 201) {
        // Best-effort cleanup on disposable hosted DB; do not mask primary assertion failure.
        console.warn(
          `Cleanup cancel for ${createdOrderId} returned HTTP ${cancelResponse.status()}`,
        );
      }
    }
  }
});
