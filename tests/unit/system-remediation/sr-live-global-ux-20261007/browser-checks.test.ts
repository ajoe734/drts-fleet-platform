import type { Page } from "@playwright/test";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  contrastStatus,
  measureKeyboard,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/browser-checks";

// Offline check of the tab-stop arithmetic only. jsdom has no layout and no Tab
// navigation and does not compute outlines, so those are stubbed and every case states the order Chromium
// is expected to follow (Blink RadioInputType::IsKeyboardFocusableSlow and
// HTMLDetailsElement). Real Tab behaviour still needs the hosted browser run.
type Sample = { domIndex: number; indicator: boolean; visible: boolean };

function fakePage(body: string, tabOrder: string[], focusStyled = "*") {
  const { window } = new JSDOM(`<!doctype html><body>${body}</body>`, {
    runScripts: "outside-only",
  });
  const { document } = window;
  // Closed <details> content keeps its box here: Chromium hides it with
  // content-visibility, so geometry alone cannot be relied on to exclude it.
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const gone = this.closest("[hidden]") !== null;
    const left = Number(this.dataset.left ?? 10);
    return new window.DOMRect(left, 10, gone ? 0 : 100, gone ? 0 : 20);
  };
  document.elementFromPoint = () =>
    document.activeElement?.hasAttribute("data-covered")
      ? document.body
      : document.activeElement;

  const computedStyle = window.getComputedStyle.bind(window);
  window.getComputedStyle = (el) => {
    const outlined = el.matches(":focus") && el.matches(focusStyled);
    return {
      visibility: computedStyle(el).visibility,
      outlineWidth: outlined ? "2px" : "0px",
      outlineStyle: outlined ? "solid" : "none",
      outlineColor: "rgb(0, 0, 255)",
      boxShadow: "none",
    } as CSSStyleDeclaration;
  };

  let presses = 0;
  let last: unknown;
  const page = {
    // Rebuild the callback from source inside the window, as Playwright does,
    // so a reference to anything outside the callback fails here too.
    evaluate: async (callback: (arg: never) => unknown, arg?: unknown) => {
      const result: unknown = window.eval(
        `(${callback.toString()})(${JSON.stringify(arg)})`,
      );
      last =
        result === undefined ? undefined : JSON.parse(JSON.stringify(result));
      return last;
    },
    keyboard: {
      press: async (key: string) => {
        expect(key).toBe("Tab");
        document.dispatchEvent(
          new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
        );
        const id = tabOrder[presses++];
        if (id === undefined) {
          // Past the last stop, focus leaves the page.
          (document.activeElement as HTMLElement | null)?.blur();
          return;
        }
        const target = document.getElementById(id);
        if (!target) throw new Error(`fixture has no #${id}`);
        target.focus();
        expect(document.activeElement?.id).toBe(id);
      },
    },
  };
  return {
    page: page as unknown as Page,
    presses: () => presses,
    // Playwright drops custom expect messages outside its own runner, so
    // rejections are told apart by the sample that caused them.
    lastSample: () => last as Sample,
    idAt: (index: number) => document.querySelectorAll("*")[index]?.id,
  };
}

const radio = (id: string, name: string, extra = "") =>
  `<input type="radio" id="${id}" name="${name}" ${extra}>`;
const button = (id: string, extra = "") =>
  `<button id="${id}" ${extra}>${id}</button>`;

describe("measureKeyboard tab stops", () => {
  it.each<[string, string, string[]]>([
    [
      "checked radio group stops on the checked radio",
      radio("r1", "g") + radio("r2", "g", "checked") + button("end"),
      ["r2", "end"],
    ],
    [
      "unchecked radio group stops on its first radio",
      radio("r1", "g") + radio("r2", "g") + button("end"),
      ["r1", "end"],
    ],
    [
      "unchecked radio group split by another control still stops once",
      radio("r1", "g") + button("mid") + radio("r2", "g") + button("end"),
      ["r1", "mid", "end"],
    ],
    [
      "checked radio that cannot take focus leaves the group reachable",
      radio("r1", "g", "checked disabled") +
        radio("r2", "g") +
        radio("r3", "g") +
        button("end"),
      ["r2", "end"],
    ],
    [
      "different names are separate groups",
      radio("a1", "a") +
        radio("a2", "a") +
        radio("b1", "b") +
        radio("b2", "b", "checked"),
      ["a1", "b2"],
    ],
    [
      "the same name in different forms is separate groups",
      `<form id="f1">${radio("a1", "g")}${radio("a2", "g", "checked")}</form>` +
        `<form id="f2">${radio("b1", "g")}${radio("b2", "g")}</form>` +
        radio("c1", "g") +
        radio("c2", "g") +
        radio("a3", "g", 'form="f1"'),
      ["a2", "b1", "c1"],
    ],
    [
      "radios without a name do not form a group",
      `<input type="radio" id="r1"><input type="radio" id="r2">`,
      ["r1", "r2"],
    ],
    [
      "closed details exposes only its summary",
      button("start") +
        `<details><summary id="s">s</summary>${button("inside")}` +
        `<details open><summary id="nested">n</summary>${button("deep")}</details>` +
        `</details>` +
        button("end"),
      ["start", "s", "end"],
    ],
    [
      "controls inside a closed summary stay reachable",
      `<details><summary id="s">s ${button("action")}</summary>${button("inside")}</details>`,
      ["s", "action"],
    ],
    [
      "open details exposes its summary and content",
      `<details open><summary id="s">s</summary>${button("inside")}` +
        `<details><summary id="nested">n</summary>${button("deep")}</details>` +
        `</details>` +
        button("end"),
      ["s", "inside", "nested", "end"],
    ],
    [
      "only the first direct summary child is a stop",
      `<details open><div><summary id="wrapped">w</summary></div>` +
        `<summary id="s">s</summary><summary id="second">x</summary></details>` +
        `<summary id="orphan">o</summary>`,
      ["s"],
    ],
    [
      "disabled, hidden and negative tabindex elements are not stops",
      button("off", "disabled") +
        `<fieldset disabled>${button("fieldset")}</fieldset>` +
        `<input type="hidden" id="value">` +
        button("gone", "hidden") +
        button("invisible", 'style="visibility: hidden"') +
        button("skipped", 'tabindex="-1"') +
        `<details><summary id="s" tabindex="-1">s</summary></details>` +
        `<a href="#x" id="link">link</a><div id="custom" tabindex="0">c</div>`,
      ["link", "custom"],
    ],
  ])("%s", async (_name, body, tabOrder) => {
    const fake = fakePage(body, tabOrder);
    const focus = await measureKeyboard(fake.page);
    expect(focus.map((sample) => fake.idAt(sample.domIndex))).toEqual(tabOrder);
    expect(fake.presses()).toBe(tabOrder.length);
  });
});

describe("measureKeyboard rejections", () => {
  it.each<[string, string, string[], string]>([
    ["button", button("a"), ["a"], "a"],
    [
      "summary",
      button("a") + `<details><summary id="s">s</summary></details>`,
      ["a", "s"],
      "s",
    ],
    [
      "radio",
      button("a") + radio("r1", "g") + radio("r2", "g", "checked"),
      ["a", "r2"],
      "r2",
    ],
  ])(
    "rejects a %s without a focus style",
    async (_name, body, tabOrder, unstyled) => {
      const fake = fakePage(body, tabOrder, `:not(#${unstyled})`);
      await expect(measureKeyboard(fake.page)).rejects.toThrow();
      expect(fake.idAt(fake.lastSample().domIndex)).toBe(unstyled);
      expect(fake.lastSample()).toMatchObject({
        indicator: false,
        visible: true,
      });
    },
  );

  it.each([
    ["outside the viewport", 'data-left="-50"'],
    ["covered", "data-covered"],
  ])("rejects a stop that is %s", async (_name, extra) => {
    const fake = fakePage(button("a", extra), ["a"]);
    await expect(measureKeyboard(fake.page)).rejects.toThrow();
    expect(fake.lastSample()).toMatchObject({
      indicator: true,
      visible: false,
    });
  });

  it("rejects a focus trap", async () => {
    const body = button("a") + button("b") + button("c");
    const fake = fakePage(body, ["a", "b", "a"]);
    await expect(measureKeyboard(fake.page)).rejects.toThrow(
      /Expected: 3\s+Received: 2/,
    );
    expect(fake.presses()).toBe(3);
  });

  it("rejects focus leaving the page before every stop is reached", async () => {
    const fake = fakePage(button("a") + button("b"), ["a"]);
    await expect(measureKeyboard(fake.page)).rejects.toThrow();
    expect(fake.presses()).toBe(2);
    expect(fake.lastSample()).toMatchObject({
      indicator: false,
      visible: false,
    });
  });

  it("rejects more than 200 stops before pressing Tab", async () => {
    const buttons = Array.from({ length: 201 }, (_, i) => button(`b${i}`));
    const fake = fakePage(buttons.join(""), []);
    await expect(measureKeyboard(fake.page)).rejects.toThrow(
      /Expected: <= 200\s+Received: +201/,
    );
    expect(fake.presses()).toBe(0);
  });
});

describe("measureKeyboard sequential focus starting point reset", () => {
  function statefulFocusPage(
    body: string,
    tabStops: string[],
    priorFocusId: string,
    initialBodyTabIndex?: string,
  ) {
    const { window } = new JSDOM(`<!doctype html><body>${body}</body>`, {
      runScripts: "outside-only",
    });
    const { document } = window;
    if (initialBodyTabIndex !== undefined) {
      document.body.setAttribute("tabindex", initialBodyTabIndex);
    }
    window.HTMLElement.prototype.getBoundingClientRect = function () {
      return new window.DOMRect(10, 10, 100, 20);
    };
    document.elementFromPoint = () => document.activeElement;
    const computedStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = (el) => {
      const outlined = el.matches(":focus");
      return {
        visibility: computedStyle(el).visibility,
        outlineWidth: outlined ? "2px" : "0px",
        outlineStyle: outlined ? "solid" : "none",
        outlineColor: "rgb(15, 118, 110)",
        boxShadow: "none",
      } as CSSStyleDeclaration;
    };

    // Model Chromium's sequential focus navigation starting point (SFNSP):
    // blur() clears activeElement without moving the cursor, whereas focusing
    // document.body resets the cursor back to the start of the document.
    let cursor = -1;
    const origFocus = window.HTMLElement.prototype.focus;
    window.HTMLElement.prototype.focus = function (options?: FocusOptions) {
      origFocus.call(this, options);
      if (this === document.body) {
        cursor = -1;
      } else {
        const idx = tabStops.indexOf(this.id);
        if (idx >= 0) cursor = idx;
      }
    };

    document.getElementById(priorFocusId)?.focus();
    const page = {
      evaluate: async (callback: (arg: never) => unknown, arg?: unknown) => {
        const result: unknown = window.eval(
          `(${callback.toString()})(${JSON.stringify(arg)})`,
        );
        return result === undefined
          ? undefined
          : JSON.parse(JSON.stringify(result));
      },
      keyboard: {
        press: async (key: string) => {
          expect(key).toBe("Tab");
          document.dispatchEvent(
            new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
          );
          cursor += 1;
          const id = tabStops[cursor];
          if (id === undefined) {
            (document.activeElement as HTMLElement | null)?.blur();
            return;
          }
          document.getElementById(id)?.focus();
        },
      },
    };
    return {
      page: page as unknown as Page,
      body: document.body,
      idAt: (index: number) => document.querySelectorAll("*")[index]?.id,
    };
  }

  it.each(["b3", "b2"])(
    "restarts from the first stop after prior focus moved to #%s and removes temporary body tabindex",
    async (priorFocusId) => {
      const fake = statefulFocusPage(
        button("b1") + button("b2") + button("b3"),
        ["b1", "b2", "b3"],
        priorFocusId,
      );
      const focus = await measureKeyboard(fake.page);
      expect(focus.map((sample) => fake.idAt(sample.domIndex))).toEqual([
        "b1",
        "b2",
        "b3",
      ]);
      expect(focus.every((sample) => sample.tag !== "BODY")).toBe(true);
      expect(fake.body.hasAttribute("tabindex")).toBe(false);
    },
  );

  it("restores pre-existing body tabindex attribute after resetting focus", async () => {
    const fake = statefulFocusPage(
      button("b1") + button("b2") + button("b3"),
      ["b1", "b2", "b3"],
      "b3",
      "-1",
    );
    const focus = await measureKeyboard(fake.page);
    expect(focus.map((sample) => fake.idAt(sample.domIndex))).toEqual([
      "b1",
      "b2",
      "b3",
    ]);
    expect(fake.body.getAttribute("tabindex")).toBe("-1");
  });
});

describe("solid-text contrast verdict", () => {
  it.each([null, 21])(
    "refuses zero samples even with a legacy minimum of %s",
    (minimum) => {
      expect(
        contrastStatus({ measured: 0, unmeasured: 12, failed: 0, minimum }),
      ).toBe("unmeasured");
    },
  );

  it("keeps an observed failure even when other text needs follow-up", () => {
    expect(
      contrastStatus({ measured: 1, unmeasured: 1, failed: 1, minimum: 2 }),
    ).toBe("failed");
  });

  it.each([null, NaN, Infinity, 0])(
    "rejects an invalid minimum %s",
    (minimum) => {
      expect(
        contrastStatus({ measured: 1, unmeasured: 0, failed: 0, minimum }),
      ).toBe("unmeasured");
    },
  );
});
