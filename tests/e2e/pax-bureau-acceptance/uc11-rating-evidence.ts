import type { Page, Request, Response, TestInfo } from "@playwright/test";

type Sample = { orderId: string; text: string } | null;
type RatingPost = {
  method: "POST";
  path: string;
  count: number;
  status: number | null;
  otherRidePost: boolean;
};

// Passed directly to the submit locator's evaluateHandle. Everything used by
// the capture listener must live in the page, including the allowlist.
export function observeRatingClick(button: Element, orderId: string) {
  const visible = (el: HTMLElement) =>
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const controls = button.closest("main")?.previousElementSibling;
  const sample = (phase: "click" | "confirmation") => {
    const ids = document.querySelectorAll<HTMLElement>(
      '[data-testid="review-order-id"]',
    );
    const id = ids[0];
    if (ids.length !== 1 || !id || !visible(id) || id.innerText !== orderId)
      return null;
    if (!controls || id.closest("section") !== controls) return null;
    const ride = controls.nextElementSibling;
    if (
      !ride?.matches("main") ||
      !ride.querySelector(
        `a[href="/rides/${encodeURIComponent(orderId)}/receipt"]`,
      )
    )
      return null;
    if (
      phase === "click" &&
      (!ride.contains(button) || button.textContent !== "送出評分")
    )
      return null;
    const messages = controls.querySelectorAll<HTMLElement>('p[role="status"]');
    const status = messages[0];
    if (messages.length !== 1 || !status || !visible(status)) return null;
    const text = status.innerText.trim();
    // Never serialize unrelated DOM content, even on a failed assertion.
    return [
      "付款完成",
      "正在確認付款狀態",
      "扣款失敗",
      "付款已授權，尚未扣款",
      "款項待客服處理",
      "已退款",
      "尚未選擇付款方式",
      "目前無法確認付款狀態",
      "補繳未完成，請確認登入與付款配置後重試。",
    ].includes(text)
      ? { orderId, text }
      : null;
  };
  let click: Sample = null;
  // A score GET can finish on either side of the first visible confirmation.
  // Capture in the page, even while that GET is in flight. Undefined means no
  // marker yet. Null is a final, invalid payment sample and must stay null.
  let confirmation: Sample | undefined;
  const readConfirmation = () => {
    const ride = controls?.nextElementSibling;
    if (!ride?.matches("main")) return;
    const submitted = [...ride.querySelectorAll<HTMLElement>("div")].some(
      (el) =>
        (el.textContent === "評分已送出" ||
          el.textContent === "感謝您的評價") &&
        visible(el),
    );
    if (submitted) return sample("confirmation");
  };
  const captureConfirmation = () => {
    if (confirmation !== undefined) return;
    confirmation = readConfirmation();
    if (confirmation !== undefined) changes.disconnect();
  };
  const changes = new document.defaultView!.MutationObserver(
    captureConfirmation,
  );
  const capture = () => {
    click = sample("click");
    if (!controls?.parentElement) return;
    changes.observe(controls.parentElement, {
      childList: true,
      characterData: true,
      attributes: true,
      subtree: true,
    });
  };
  button.addEventListener("click", capture, { capture: true, once: true });
  return {
    atClick: () => click,
    // Live comparison for the component tests. The journey consumes only
    // the immutable sample, including on exceptional exits.
    atConfirmation: () => readConfirmation() ?? null,
    firstConfirmation: () => confirmation,
    dispose: () => {
      changes.disconnect();
      button.removeEventListener("click", capture, true);
    },
  };
}

// Scope the listeners to the single real click through owned score readback.
// No routing, extra HTTP requests or access to headers, body or query values.
export function observeRatingPost(page: Page, orderId: string) {
  if (
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(orderId) ||
    new URL(page.url()).pathname !== `/rides/${orderId}`
  )
    throw new Error("UC11: expected the original B ride");
  const path = `/api/passenger-app/rides/${orderId}/ratings`;
  const target = new URL(path, page.url());
  let count = 0;
  let otherRidePost = false;
  let post: Request | undefined;
  let status: number | null = null;
  const request = (req: Request) => {
    if (req.method() !== "POST") return;
    const url = new URL(req.url());
    if (url.origin !== target.origin) return;
    if (url.pathname !== path) {
      if (/^\/api\/passenger-app\/rides\/[^/]+\/ratings$/.test(url.pathname))
        otherRidePost = true;
      return;
    }
    // The BFF routes by pathname. Count every attempt, but only the original
    // unmodified client request can supply the rating response.
    count++;
    if (!post && url.href === target.href) post = req;
  };
  const response = (res: Response) => {
    if (post && res.request() === post && status === null)
      status = res.status();
  };
  page.on("request", request);
  page.on("response", response);
  const stop = (): RatingPost => {
    page.off("request", request);
    page.off("response", response);
    return { method: "POST", path, count, status, otherRidePost };
  };
  return { stop, awaitingResponse: () => !!post && status === null };
}

// One expect.poll deadline. A committed score need not wait for the response
// or React render. Once read, never issue another GET to wait for either.
export function ratingReadback(
  readScore: () => Promise<number | undefined>,
  awaitingResponse: () => boolean,
  confirmationSeen: () => Promise<boolean>,
) {
  let scored = false;
  return async () => {
    if (!scored) scored = (await readScore()) === 1;
    return scored && !awaitingResponse() && (await confirmationSeen());
  };
}

// PG bigint amounts are decimal strings. The shared owned API returns numbers.
type PaymentRow = {
  order_id: string;
  payment_id: string;
  payment_status: string;
  attempt_count: number;
  amount_minor: number | string;
  score?: number | null;
};

// Run after attaching both samples and the original frames. A later success
// must never erase a failed click, a missing observation or a second POST.
export function verifyRatingEvidence(
  orderId: string,
  observation: { click: Sample; post: RatingPost; confirmation: Sample },
  payments: { first: PaymentRow | undefined; second: PaymentRow | undefined },
  attachments: TestInfo["attachments"],
) {
  const { click, post, confirmation } = observation;
  const { first, second } = payments;
  if (
    click?.orderId !== orderId ||
    !["付款完成", "正在確認付款狀態"].includes(click.text)
  )
    throw new Error("UC11: missing or inconsistent payment at rating click");
  if (
    post.path !== `/api/passenger-app/rides/${orderId}/ratings` ||
    post.method !== "POST" ||
    post.otherRidePost ||
    post.count !== 1 ||
    post.status !== 201
  )
    throw new Error("UC11: expected one successful same-order rating POST");
  if (confirmation?.orderId !== orderId || confirmation.text !== "付款完成")
    throw new Error("UC11: payment not confirmed with the rating");
  if (
    first?.order_id !== orderId ||
    second?.order_id !== orderId ||
    first.payment_id !== `pax-payment:${orderId}` ||
    first.payment_id !== second.payment_id ||
    first.payment_status !== "failed" ||
    first.attempt_count !== 1 ||
    second.payment_status !== "captured" ||
    second.attempt_count !== 2 ||
    second.score !== 1 ||
    !/^[1-9]\d*$/.test(String(first.amount_minor)) ||
    String(first.amount_minor) !== String(second.amount_minor)
  )
    throw new Error("UC11: inconsistent payment or rating readback");
  function original(name: string) {
    const frames = attachments.filter((item) => item.name === name);
    if (
      frames.length !== 1 ||
      frames[0]?.contentType !== "image/png" ||
      !frames[0].body?.length
    )
      throw new Error(`UC11: missing or ambiguous ${name}`);
    return frames[0].body;
  }
  const before = original("B-before-rating-click-pax");
  const after = original("B-captured-low-rating-case-pax");
  if (before.equals(after)) throw new Error("UC11: identical rating frames");
}
