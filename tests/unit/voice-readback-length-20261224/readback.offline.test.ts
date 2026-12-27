/**
 * VOICE-READBACK-LENGTH-20261224, without a database, so the hosted unit gate
 * runs it on every candidate. See offline-call.ts for what is in memory and
 * readback.postgres.test.ts for storage, confirmation and orders.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  voiceToolExecutionResultSchema,
  type VoiceLocationClues,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import {
  estimateReadbackMs,
  MAX_READBACK_MS,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { encodeAsteriskWavFromPcm16 } from "../../../apps/voice-media-worker/src/server/provider-composition";
import { DROPOFF, LONG, PICKUP, place, trip, type Stops } from "./fixture";
import { book, LOOKS, ORDER_ID, startCall } from "./offline-call";

/** The paid run was recorded before the summary stated a fare. */
const RECORDED = `請確認本次即時叫車：上車地點 ${PICKUP}，下車地點 ${DROPOFF}，乘客 1 位。如果資料正確請告訴我確認。`;
const FARE = "，預估費率依跳表計費";
const PLAIN = RECORDED.replace("1 位。", `1 位${FARE}。`);
const SCHEDULED = {
  timing: {
    mode: "scheduled",
    pickup_at: "2026-12-25T09:30:00+08:00",
    time_zone: "Asia/Taipei",
  },
};

// The spoken date is fixed, so the clock is too: the day before the pickup.
beforeAll(() => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2026-12-24T09:30:00+08:00"),
  });
});
afterAll(() => {
  vi.useRealTimers();
});

describe("the readback does not repeat the address", () => {
  it.each<[string, VoiceLocationClues, string]>([
    ["the road", { road_names: ["中山路"] }, "道路：中山路"],
    [
      "road and number in Chinese numerals",
      { entrance_description: "中山路一百號", road_names: ["中山路"] },
      "中山路一百號、道路：中山路",
    ],
    [
      "a district without 區",
      { landmark: "中壢中山路100號" },
      "中壢中山路100號",
    ],
    ["the number alone", { entrance_description: "一百號" }, "一百號"],
    ["full-width digits", { landmark: "中山路１００號" }, "中山路１００號"],
  ])("drops %s and keeps it for the driver", async (_, clues, note) => {
    const { readback, driver } = await book(trip(clues));
    expect(readback).toBe(PLAIN);
    expect(driver.pickup).toBe(
      `${PICKUP}（乘客描述：${note.startsWith("道路") || note.startsWith("中山路一百") || note === "一百號" ? "" : "地標："}${note}）`,
    );
  });

  it("drops both roads of the paid run that could not be played", async () => {
    const { readback, driver } = await book(
      trip({ road_names: ["中山路"] }, { road_names: ["中央路"] }),
    );
    expect(readback).toBe(PLAIN);
    expect(driver).toEqual({
      pickup: `${PICKUP}（乘客描述：道路：中山路）`,
      dropoff: `${DROPOFF}（乘客描述：道路：中央路）`,
    });
  });

  it("drops a landmark that is already in the address", async () => {
    const { readback } = await book(
      trip({ landmark: "台北車站" }, undefined, {
        pickup: "臺北市中正區北平西路3號臺北車站",
      }),
    );
    expect(readback).not.toContain("乘客描述");
  });

  it.each([
    ["中山路一百號旁邊的便利商店", "旁邊的便利商店"],
    ["中山路上的便利商店", "便利商店"],
    ["中山路100號一樓大廳", "一樓大廳"],
    ["後門，中山路100號", "後門"],
  ])("reads only what %s adds", async (words, heard) => {
    const { readback, driver } = await book(
      trip({ entrance_description: words }),
    );
    expect(readback).toContain(`${PICKUP}（乘客描述：${heard}），`);
    expect(driver.pickup).toContain(words);
  });

  it.each(["不要停中山路", "中山路口", "3號出口", "急診門口"])(
    "leaves %s whole",
    async (words) => {
      const { readback } = await book(
        trip({ entrance_description: words }, undefined, {
          pickup: "桃園市中壢區中山路3號",
        }),
      );
      expect(readback).toContain(`（乘客描述：${words}）`);
    },
  );

  it("reads a need once when it is also a booking requirement", async () => {
    const { readback, driver } = await book(
      trip({ mobility_constraints: ["wheelchair", "不能走樓梯"] }),
      { required_capabilities: ["wheelchair"] },
    );
    expect(readback.match(/wheelchair|輪椅/g)).toHaveLength(1);
    expect(readback).toContain("（乘客描述：不能走樓梯）");
    expect(driver.pickup).toContain("wheelchair、不能走樓梯");
  });

  it.each([
    ["東側斜坡", undefined],
    ["東門", "東門"],
  ])("reads the chosen pickup point %s once", async (label, said) => {
    const stops: Stops = trip(
      said ? { entrance_description: said } : undefined,
    );
    stops.pickup.place = place("P", PICKUP, {
      curbsideStopAllowed: true,
      pickupPointOptions: [
        { pickup_point_ref: "p1", entrance_id: "e1", label },
        { pickup_point_ref: "p2", entrance_id: "e2", label: "正門" },
      ],
    });
    stops.pickup.point = "p1";
    const { readback } = await book(stops);
    expect(readback).toContain(`${PICKUP}（選定接送點：${label}），`);
  });
});

/** Words that point to another place than the selected address. */
const CONTRADICTIONS: [string, VoiceLocationClues, string][] = [
  [
    "another road",
    { road_names: ["中山路", "中正路"] },
    "道路：中山路／中正路",
  ],
  ["another number", { entrance_description: "中山路200號" }, "中山路200號"],
  ["a shorter number", { entrance_description: "中山路10號" }, "中山路10號"],
  ["a sub-number", { landmark: "中山路100號之5" }, "中山路100號之5"],
  ["another section", { road_names: ["中山路二段"] }, "中山路二段"],
  ["another district", { landmark: "桃園區中山路" }, "桃園區中山路"],
  ["a longer road name", { road_names: ["新中山路"] }, "新中山路"],
  ["a road without 路", { road_names: ["中正"] }, "中正"],
];

describe("what contradicts the address is always read", () => {
  it.each(CONTRADICTIONS)("%s", async (_, clues, heard) => {
    const { readback } = await book(trip(clues));
    expect(readback).toContain(heard);
  });

  it.each(CONTRADICTIONS)(
    "%s, with everything else shortened",
    async (_, clues, heard) => {
      const { readback, driver } = await book(
        trip(
          {
            ...clues,
            entrance_description: [LOOKS, clues.entrance_description]
              .filter(Boolean)
              .join("，"),
          },
          { entrance_description: LOOKS },
        ),
        SCHEDULED,
      );
      expect(estimateReadbackMs(readback)).toBeLessThanOrEqual(MAX_READBACK_MS);
      expect(readback).toContain(heard);
      expect(readback).not.toContain("外套");
      expect(readback).toContain("其他描述會交給司機。");
      expect(driver.pickup).toContain(LOOKS);
      expect(driver.dropoff).toContain(LOOKS);
    },
  );

  it("finds the contradiction inside a very long description", async () => {
    const { readback } = await book(
      trip({ entrance_description: `${LOOKS}，在中正路二百號` }),
    );
    expect(estimateReadbackMs(readback)).toBeLessThanOrEqual(MAX_READBACK_MS);
    expect(readback).toContain("在中正路二百號");
  });

  it("does not mistake one stop's address for the other's", async () => {
    const same = {
      pickup: "桃園市中壢區中山路100號",
      dropoff: "桃園市中壢區中山路200號",
    };
    const right = await book(
      trip({ landmark: "中山路100號" }, { landmark: "中山路200號" }, same),
    );
    expect(right.readback).toContain(
      `上車地點 ${same.pickup}，下車地點 ${same.dropoff}，`,
    );
    const swapped = await book(
      trip({ landmark: "中山路200號" }, { landmark: "中山路100號" }, same),
    );
    expect(swapped.readback).toContain(
      `上車 ${same.pickup}（乘客描述：地標：中山路200號），下車 ${same.dropoff}（乘客描述：地標：中山路100號），`,
    );
  });
});

/** Clauses that mean something else once a part of them is missing. */
const WHOLE_CLAUSES = [
  "不要停在全家門口那邊的中正路",
  "我不是在很多人排隊的中正路二百號",
  "不要開進全家旁邊那條很窄的中正路",
  "不要停在全家門口、很多人排隊的中正路",
  // The address is on 中山路, so this contradicts it too.
  "不要停在很多人排隊的中正路、中山路",
];

/** Where, how or when to stop, and what looks like an aside but may decide it.
 * None of these can be told from its wording to be unnecessary. */
const REQUIRED = [
  // The conditions, entrances and sides of the review of 9e73100599.
  "請停中山路口",
  "請停在醫院的北門",
  "萬一救護車正在急診室門口進出",
  "請繞到醫院後門來接我",
  "急診室大門是救護車專用的出入口",
  "輪椅乘客只能從北門的坡道上車",
  "大門前有很多救護車正在進出",
  "務必停在對面超商門口接我",
  // Others of the same kinds.
  "在捷運中壢站5號出口的手扶梯旁邊等",
  "在很大間的家樂福對面的中正路口等車",
  "除非正門封閉",
  "看到警衛時請靠右側",
  "電梯在地下一樓東側",
  "無障礙坡道旁邊有一個非常大的特別招牌",
  "大樓旁邊的便利商店門口有很多人在排隊",
  "我在白色大樓的後面等",
  "外婆拄拐杖需要扶上車",
  "帶一隻導盲犬",
  "到了請先打電話",
  // Appearance, but as part of a condition or a request.
  "看到有人穿紅色外套就停",
  "穿紅色外套的人才是乘客",
  "请停在后门",
  "please use the north gate",
];

/** The caller rejects the selected address itself, 中山路100號. The place comes
 * first, so the start of the clause repeats what was just read. */
const REJECTS_ADDRESS = [
  "中山路不要停",
  "中山路100號不要停",
  "中壢區中山路不要停",
  "中山路人太多不要停",
  "中山路有很多車不要停",
  "中山路那邊不要停",
  "中山路不對",
  "中山路錯了",
  "中山路無法停車",
  "中山路禁止停車",
];

describe("a shortened note is never cut inside a clause", () => {
  /** Every parenthesis of the readback, in order: pickup, then dropoff. */
  const notesIn = (heard: string) =>
    [...heard.matchAll(/（乘客描述：([^）]*)）/gu)].map((match) => match[1]);

  const paths: [string, (stops: Stops) => Promise<VoiceToolExecutionResult>][] =
    [
      ["booking", async (stops) => (await book(stops, SCHEDULED)).result],
      ["change", (stops) => change(stops)],
    ];
  describe.each(paths)("%s", (_, prepare) => {
    async function heardFor(stops: Stops) {
      const result = await prepare(stops);
      expect(result.outcome, JSON.stringify(result)).toBe("ok");
      const heard = String(result.data.authoritative_readback);
      expect(estimateReadbackMs(heard)).toBeLessThanOrEqual(MAX_READBACK_MS);
      expect(heard).toContain("其他描述會交給司機。");
      return notesIn(heard);
    }

    it.each(REJECTS_ADDRESS)("reads all of %s when it fits", async (words) => {
      const result = await prepare(trip({ entrance_description: words }));
      const heard = String(result.data.authoritative_readback);
      expect(notesIn(heard)).toEqual([words]);
      expect(heard).not.toContain("其他描述會交給司機。");
    });

    it.each([...WHOLE_CLAUSES, ...REJECTS_ADDRESS])(
      "reads all of %s when shortened",
      async (words) => {
        // Shortened because of the other stop, then because of its own length.
        for (const entrance_description of [
          words,
          `${LOOKS}，${words}`,
          `${words}，${LOOKS}`,
        ])
          expect(
            await heardFor(
              trip({ entrance_description }, { entrance_description: LOOKS }),
            ),
          ).toEqual([words]);
      },
    );

    it.each(REQUIRED)("never leaves out %s", async (words) => {
      const stops = (entrance_description: string) =>
        trip(
          { entrance_description },
          { entrance_description: LOOKS },
          { dropoff: "中央路20號" },
        );
      const short = "我穿紅色外套";
      for (const said of [words, `${words}，${short}`, `${short}，${words}`])
        expect(await heardFor(stops(said))).toEqual([said]);
      for (const said of [`${words}，${LOOKS}`, `${LOOKS}，${words}`])
        expect(await prepare(stops(said))).toMatchObject({
          outcome: "needs_input",
          data: { reason: "readback_too_long" },
          suggested_next_actions: ["resolve_location", "request_handoff"],
        });
    });

    it("reads every clause of a description, or none of the trip", async () => {
      let heard = 0;
      let refused = 0;
      for (const first of REQUIRED)
        for (const second of REQUIRED) {
          if (first === second) continue;
          const said = `${first}，中山路不要停，${second}`;
          const result = await prepare(trip({ entrance_description: said }));
          if (result.outcome === "ok") {
            const text = String(result.data.authoritative_readback);
            expect(notesIn(text)).toEqual([said]);
            expect(text).not.toContain("其他描述會交給司機。");
            heard++;
          } else {
            expect(result.data.reason).toBe("readback_too_long");
            refused++;
          }
        }
      // Both happen, so neither branch above is empty.
      expect(heard).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
    });

    it("keeps the side of the road that the caller chose", async () => {
      const stops = (entrance_description: string) =>
        trip(
          { relation: "opposite", entrance_description },
          { entrance_description: LOOKS },
          { dropoff: "中央路20號" },
        );
      const [said] = await heardFor(stops("我穿紅色外套"));
      expect(said).toContain("對面");
      expect((await prepare(stops(LOOKS))).data.reason).toBe(
        "readback_too_long",
      );
    });

    // What is rejected is in the other words, or was the address itself. On
    // its own, the negation would reject the place that was read before it.
    it.each<[string, (other: string) => VoiceLocationClues, string]>([
      [
        "in the clause before",
        (other) => ({
          entrance_description: `請停中山路口，${other}，不要停在那裡`,
        }),
        "請停中山路口，@，不要停在那裡",
      ],
      [
        "before the place to stop",
        (other) => ({
          entrance_description: `${other}，請停中山路口，不要停在那裡`,
        }),
        "@，請停中山路口，不要停在那裡",
      ],
      [
        "in a clause that also names a road",
        (other) => ({
          entrance_description: `${other}，請停中山路口不要停在那裡`,
        }),
        "@，請停中山路口不要停在那裡",
      ],
      [
        "in a clause that asks to stop on a road",
        (other) => ({
          entrance_description: `${other}，請停中山路口別停門口`,
        }),
        "@，請停中山路口別停門口",
      ],
      [
        "in a clause about the traffic of a road",
        (other) => ({
          entrance_description: `${other}，中山路來的車不要停在那裡`,
        }),
        "@，中山路來的車不要停在那裡",
      ],
      [
        "at an entrance next to a road",
        (other) => ({
          entrance_description: `${other}，中正路那邊，不要停在門口`,
        }),
        "@，中正路那邊，不要停在門口",
      ],
      [
        "before another road",
        (other) => ({
          entrance_description: `中正路，${other}，不要停`,
        }),
        "中正路，@，不要停",
      ],
      [
        "in the clause after",
        (other) => ({
          entrance_description: `不要停那裡，${other}，中正路`,
        }),
        "不要停那裡，@，中正路",
      ],
      [
        "next to a reason",
        (other) => ({
          entrance_description: `請停中山路口，${other}，人太多不要停`,
        }),
        "請停中山路口，@，人太多不要停",
      ],
      [
        "at an unnamed crossing",
        (other) => ({
          entrance_description: `請停中山路口，${other}，不要停在旁邊的路口`,
        }),
        "請停中山路口，@，不要停在旁邊的路口",
      ],
      [
        "in the landmark",
        (landmark) => ({
          entrance_description: "請停中山路口，不要停那裡",
          landmark,
        }),
        "請停中山路口，不要停那裡、地標：@",
      ],
      [
        "in the road clue",
        (other) => ({
          entrance_description: `${other}，不要停在中正那邊`,
          road_names: ["中正路"],
        }),
        "@，不要停在中正那邊、道路：中正路",
      ],
      [
        "in the address",
        (other) => ({
          entrance_description: `${other}，中山路，不要停`,
        }),
        "@，不要停",
      ],
      [
        "in a road clue that is the address",
        (other) => ({
          entrance_description: `${other}，不要停那裡`,
          road_names: ["中山路"],
        }),
        "@，不要停那裡",
      ],
      [
        "in a landmark that is the address",
        (other) => ({
          entrance_description: `${other}，不要停那裡`,
          landmark: "中山路100號",
        }),
        "@，不要停那裡",
      ],
      // A road in the same clause is not always the rejected place.
      ...[
        "請停中山路正門，@，別停正門擋住救護車的通路",
        "請停中山路北門，@，別停北門請在中山路等我",
        "請停中山路北門，@，別停北門請停中山路",
        "請停中山路北門，@，別停北門請到很多人的中山路",
        "請停中山路北門，@，別停北門改全家門口的中正路",
        "請停中山路正門，@，不要停在醫院通路",
        "請停中山路正門，@，不要停在旁邊的小路",
        "請停中山路正門，@，不要停在它對面的中正路",
        "請停中山路正門，@，中山路正門不要停",
        // No address at all, so nothing of it is required.
        "請停在醫院北門，@，不要停在那裡",
        // A pause leaves open which of the places before it is rejected.
        "請停中山路北門，@，中正路那邊，不要停",
        "請停在醫院北門，@，那邊禁停",
        "@，大樓旁邊的便利商店門口人太多了不要停",
        // The same in simplified characters, Taiwanese and English.
        "請停中山路正門，@，别停在那裡",
        "請停中山路正門，@，没有要停那裡",
        "請停中山路正門，@，請离开那裡",
        "請停中山路正門，@，毋通停那裡",
        "請停中山路正門，@，嘸通停那裡",
        "請停中山路正門，@，袂使停那裡",
        "請停中山路正門，@，don't stop there",
        // A correction, which leaves the first place wrong on its own.
        "請停中山路正門，@，改停後門",
        "請停中山路正門，@，後門才對",
        // The other clause changes what is rejected.
        "@，下雨的話，中正路不要停",
        "@，中正路不要停，對面可以",
      ].map((said): [string, (other: string) => VoiceLocationClues, string] => [
        said,
        (other) => ({ entrance_description: said.replace("@", other) }),
        said,
      ]),
    ])(
      "never reads a negation without its place, %s",
      async (_name, clues, said) => {
        const heard = (other: string) =>
          trip(
            clues(other),
            { entrance_description: LOOKS },
            { dropoff: "中央路20號" },
          );
        for (const short of ["旁邊是急診入口", "我穿紅色外套"])
          expect(await heardFor(heard(short))).toEqual([
            said.replace("@", short),
          ]);
        for (const long of [LONG.pickup, LOOKS])
          expect(await prepare(heard(long))).toMatchObject({
            outcome: "needs_input",
            data: { reason: "readback_too_long" },
            suggested_next_actions: ["resolve_location", "request_handoff"],
          });
      },
    );

    it.each([
      LOOKS,
      "我穿著一件淺藍色的襯衫跟牛仔色",
      "身穿黑色洋裝、戴眼鏡和一頂白帽子，撐黃色雨傘",
    ])("leaves out %s only when it knows every word", async (said) => {
      expect(
        await heardFor(
          trip({ entrance_description: said }, { entrance_description: LOOKS }),
        ),
      ).toEqual(said.includes("牛仔色") ? [said] : []);
    });

    it("knows a road by the selected address, not by its last word", async () => {
      const said = "松壽路不要停";
      const stops = (pickup: string) =>
        trip(
          { entrance_description: `${LOOKS}，${said}` },
          { entrance_description: LOOKS },
          { pickup },
        );
      expect(await heardFor(stops("臺北市信義區松壽路20號"))).toEqual([said]);
      expect((await prepare(stops(PICKUP))).data.reason).toBe(
        "readback_too_long",
      );
    });

    it("asks for shorter words when a required clause is too long", async () => {
      const result = await prepare(
        trip({ entrance_description: `不要停在${LONG.pickup}的中正路` }),
      );
      expect(result).toMatchObject({
        outcome: "needs_input",
        data: { reason: "readback_too_long" },
        suggested_next_actions: ["resolve_location", "request_handoff"],
      });
    });
  });
});

describe("the readback fits, and never by leaving out a required detail", () => {
  const longer = {
    pickup: "桃園市大園區航站南路十五號第二航廈三樓出境大廳",
    dropoff: "新北市板橋區縣民大道二段七號板橋車站一樓東側大廳",
  };
  const cases = [trip(), trip(undefined, undefined, longer)].flatMap((base) =>
    [undefined, LOOKS, `${LOOKS}，在中正路二百號`].flatMap((note) =>
      [{}, SCHEDULED].flatMap((when) =>
        [[], ["wheelchair", "child_seat"]].map((needs) => ({
          base,
          note,
          when,
          needs,
        })),
      ),
    ),
  );

  it(`holds for ${cases.length} combinations`, async () => {
    const refused: string[] = [];
    for (const { base, note, when, needs } of cases) {
      const stops: Stops = {
        pickup: {
          ...base.pickup,
          ...(note ? { clues: { entrance_description: note } } : {}),
        },
        dropoff: {
          ...base.dropoff,
          ...(note ? { clues: { entrance_description: LOOKS } } : {}),
        },
      };
      const { result, readback, proposals } = await book(stops, {
        ...when,
        passenger_count: 3,
        required_capabilities: needs,
      });
      const detail = note?.includes("中正路")
        ? "（乘客描述：在中正路二百號）"
        : "";
      const spoken = "timing" in when ? "12月25日上午9點30分" : "即時叫車";
      const fare = "timing" in when ? "" : FARE;
      if (result.outcome !== "ok") {
        // Only when the required details alone are too long.
        expect(
          estimateReadbackMs(
            `${"timing" in when ? "預約" : ""}${spoken}，上車 ${base.pickup.place.address}${detail}，下車 ${base.dropoff.place.address}，乘客 3 位${needs.length ? "，需求 輪椅、兒童座椅" : ""}${fare}。${note ? "其他描述會交給司機。" : ""}請問正確嗎？`,
          ),
        ).toBeGreaterThan(MAX_READBACK_MS);
        expect(result.data.reason).toBe("readback_too_long");
        expect(proposals).toHaveLength(0);
        refused.push(`${spoken}${detail}${needs.length ? "+needs" : ""}`);
        continue;
      }
      expect(estimateReadbackMs(readback)).toBeLessThanOrEqual(MAX_READBACK_MS);
      for (const required of [
        base.pickup.place.address,
        base.dropoff.place.address,
        "乘客 3 位",
        spoken,
        `${fare}。`,
        ...(detail ? ["在中正路二百號"] : []),
      ])
        expect(readback).toContain(required);
      if (needs.length)
        expect(readback).toMatch(
          /需求 (?:wheelchair、child_seat|輪椅、兒童座椅)/,
        );
    }
    // Two addresses of more than 20 characters and a contradicting road, with
    // either a date or both needs and the fare. The caller is asked for a
    // shorter description.
    expect(refused).toEqual([
      "即時叫車（乘客描述：在中正路二百號）+needs",
      "12月25日上午9點30分（乘客描述：在中正路二百號）",
      "12月25日上午9點30分（乘客描述：在中正路二百號）+needs",
    ]);
  });

  it("asks for a shorter description when the required details are too long", async () => {
    const { result, proposals } = await book(
      trip({ mobility_constraints: [LONG.pickup] }),
    );
    expect(voiceToolExecutionResultSchema.parse(result)).toMatchObject({
      outcome: "needs_input",
      data: { reason: "readback_too_long" },
      suggested_next_actions: ["resolve_location", "request_handoff"],
    });
    expect(result.error_message).toContain("較短");
    expect(proposals).toHaveLength(0);
  });

  it("limits a long customer case", async () => {
    const call = startCall(trip());
    const filed = await call.tool({
      name: "prepare_customer_case",
      args: {
        mode: "create",
        category: "general_inquiry",
        description: "司機沒有在指定的出口等候".repeat(40),
      },
    });
    expect(filed.outcome, JSON.stringify(filed)).toBe("ok");
    const heard = String(filed.data.authoritative_readback);
    expect(estimateReadbackMs(heard)).toBeLessThanOrEqual(MAX_READBACK_MS);
    expect(heard).toContain("…，確認後會立即立案。");
  });
});

/** Order and case numbers that take the longest to read. The estimate counts
 * a digit as up to two syllables, a letter as one. The first two are the
 * order that the review of 06ac0fcd1 could not cancel, and the worst case. */
const SLOWEST_UUID = "99999999-9999-4999-8999-999999999999";
const SLOW_ORDERS = [
  "voice-30476a24-968f-4c1e-aa19-648064232839",
  `voice-${SLOWEST_UUID}`,
  SLOWEST_UUID,
];

describe("a long order or case number never blocks a request", () => {
  it.each(
    SLOW_ORDERS.flatMap((orderId) =>
      [undefined, 0, 99_999_999].map((fee) => [orderId, fee] as const),
    ),
  )("cancels %s with fee %s", async (orderId, fee) => {
    const call = startCall(trip(), {
      orderId,
      order: { cancellationFeeMinor: fee },
    });
    const result = await call.tool({
      name: "prepare_booking_cancellation",
      args: { booking_ref: orderId },
    });
    expect(result.outcome, JSON.stringify(result)).toBe("ok");
    const heard = String(result.data.authoritative_readback);
    expect(estimateReadbackMs(heard)).toBeLessThanOrEqual(MAX_READBACK_MS);
    const code = orderId.slice(-8).split("").join(" ");
    expect(heard).toBe(
      `請確認是否取消訂單 ${code}：${String(result.data.policy_note)}`,
    );
    // Only the spoken words are short. The order itself is still exact.
    expect(result.data.booking_ref).toBe(orderId);
    expect(call.proposals).toMatchObject([
      { payload: { bookingRef: orderId }, resourceRefs: [orderId] },
    ]);
  });

  it.each([`PAX-${SLOWEST_UUID}`, `C-20261224-FS-${SLOWEST_UUID}`])(
    "adds to case %s",
    async (caseRef) => {
      const result = await startCall(trip(), { caseRef }).tool({
        name: "prepare_customer_case",
        args: {
          mode: "append",
          category: "general_inquiry",
          case_ref: caseRef,
          description: LONG.pickup,
        },
      });
      expect(result.outcome, JSON.stringify(result)).toBe("ok");
      expect(
        estimateReadbackMs(String(result.data.authoritative_readback)),
      ).toBeLessThanOrEqual(MAX_READBACK_MS);
    },
  );
});

async function change(stops: Stops, over: Record<string, unknown> = {}) {
  const call = startCall(stops);
  const pickup = await call.stop("pickup");
  const dropoff = await call.stop("dropoff");
  return call.tool({
    name: "prepare_booking_change",
    args: {
      booking_ref: ORDER_ID,
      changes: {
        pickup_location_ref: pickup.ref,
        dropoff_location_ref: dropoff.ref,
        ...over,
      },
    },
  });
}

describe("changing a booking", () => {
  it("reads both new addresses, the time and the short order code", async () => {
    const result = await change(
      trip({ road_names: ["中山路"] }, { road_names: ["中央路"] }),
      SCHEDULED,
    );
    const heard = String(result.data.authoritative_readback);
    expect(heard).toContain("修改訂單 8 F 7 A 1 2 3 4：");
    expect(heard).toContain("12月25日上午9點30分");
    expect(heard).toContain(PICKUP);
    expect(heard).toContain(DROPOFF);
    expect(heard).not.toContain("乘客描述");
    expect(heard).not.toContain(ORDER_ID);
    expect(estimateReadbackMs(heard)).toBeLessThanOrEqual(MAX_READBACK_MS);
    // The model's own summary still carries no address.
    expect(result.data.diff_summary).not.toContain("中山路");
  });

  it("keeps a contradiction and shortens the rest", async () => {
    const result = await change(
      trip(
        { road_names: ["中正路"], entrance_description: LOOKS },
        { entrance_description: LOOKS },
      ),
    );
    const heard = String(result.data.authoritative_readback);
    expect(estimateReadbackMs(heard)).toBeLessThanOrEqual(MAX_READBACK_MS);
    for (const required of [PICKUP, DROPOFF, "道路：中正路", "交給司機"])
      expect(heard).toContain(required);
  });

  it("refuses a change that cannot be read in time", async () => {
    const result = await change(trip({ mobility_constraints: [LONG.pickup] }));
    expect(result).toMatchObject({
      outcome: "needs_input",
      data: { reason: "readback_too_long" },
    });
  });
});

/** The order keeps these next to the stops, and the driver acts on them. */
describe("what the caller asks for next to the stops is always read", () => {
  const NORTH = "請只停在北門，南門施工禁止停車";
  const said = (conditions: string) =>
    PLAIN.replace(`1 位${FARE}`, `1 位${conditions}${FARE}`);

  it.each<[string, Record<string, unknown>, string]>([
    [
      "an instruction",
      { passenger_instructions: NORTH },
      `，接送指示：${NORTH}`,
    ],
    [
      "an instruction of two sentences",
      { passenger_instructions: "請只停在北門。\n南門施工；禁止停車。" },
      "，接送指示：請只停在北門，南門施工，禁止停車",
    ],
    ["a number of bags", { luggage_count: 2 }, "，標準尺寸行李 2 件"],
    [
      "bags of the standard size",
      { luggage_count: 2, luggage_size: "standard" },
      "，標準尺寸行李 2 件",
    ],
    [
      "oversized bags",
      { luggage_count: 1, luggage_size: "oversized" },
      "，超規尺寸行李 1 件",
    ],
    [
      // The order would say this too, so the caller can correct it.
      "a size without a number",
      { luggage_size: "oversized" },
      "，超規尺寸行李 0 件",
    ],
    ["no bags", { luggage_count: 0, luggage_size: "standard" }, ""],
    [
      "all of them with a need",
      {
        required_capabilities: ["wheelchair"],
        luggage_count: 2,
        passenger_instructions: "請停北門",
      },
      "，需求 wheelchair，標準尺寸行李 2 件，接送指示：請停北門",
    ],
  ])("%s", async (_, over, conditions) => {
    const { readback, proposals } = await book(trip(), over);
    expect(readback).toBe(said(conditions));
    expect(proposals).toHaveLength(1);
    // The order gets the original words.
    expect(proposals[0]!.payload).toMatchObject({
      luggageCount: over.luggage_count ?? 0,
      luggageSize: over.luggage_size ?? "standard",
      passengerInstructions: over.passenger_instructions ?? null,
    });
  });

  it("holds in every wording, or the trip is not offered", async () => {
    const outcomes = { full: 0, brief: 0, refused: 0 };
    const luggage = { luggage_count: 2, luggage_size: "oversized" };
    for (const when of [{}, SCHEDULED])
      for (const note of [
        undefined,
        "請在南門等我",
        LOOKS,
        "我在醫院旁邊那家很大的便利商店等你，請到右邊的超商門口接我上車",
      ])
        for (const bags of [{}, luggage])
          for (const passenger_instructions of [
            undefined,
            NORTH,
            `${NORTH}，請司機到了以後先打電話給我，再繞到後面的巷子裡接我`,
          ]) {
            const { result, readback, proposals } = await book(
              trip(note ? { entrance_description: note } : undefined),
              {
                ...when,
                ...bags,
                ...(passenger_instructions ? { passenger_instructions } : {}),
              },
            );
            const spoken = "timing" in when ? "" : FARE;
            const conditions = `乘客 1 位${"luggage_count" in bags ? "，超規尺寸行李 2 件" : ""}${passenger_instructions ? `，接送指示：${passenger_instructions}` : ""}${spoken}。`;
            const stop = `${PICKUP}${note && note !== LOOKS ? `（乘客描述：${note}）` : ""}`;
            if (result.outcome === "ok") {
              expect(estimateReadbackMs(readback)).toBeLessThanOrEqual(
                MAX_READBACK_MS,
              );
              expect(readback).toContain(conditions);
              expect(readback).toContain(stop);
              outcomes[readback.startsWith("請確認") ? "full" : "brief"]++;
              continue;
            }
            const brief = `${"timing" in when ? "預約12月25日上午9點30分" : "即時叫車"}，上車 ${stop}，下車 ${DROPOFF}，${conditions}${note === LOOKS ? "其他描述會交給司機。" : ""}請問正確嗎？`;
            expect(estimateReadbackMs(brief)).toBeGreaterThan(MAX_READBACK_MS);
            expect(result).toMatchObject({
              outcome: "needs_input",
              data: { reason: "readback_too_long" },
            });
            expect(proposals).toHaveLength(0);
            outcomes.refused++;
          }
    // Every wording occurs, so none of the checks above is empty.
    expect(Math.min(...Object.values(outcomes))).toBeGreaterThan(4);
  });

  it("asks for a shorter instruction, which needs no new location", async () => {
    const over = { passenger_instructions: LONG.pickup };
    const { result, proposals } = await book(trip(), over);
    expect(voiceToolExecutionResultSchema.parse(result)).toMatchObject({
      outcome: "needs_input",
      data: { reason: "readback_too_long" },
      suggested_next_actions: [
        "prepare_booking",
        "resolve_location",
        "request_handoff",
      ],
    });
    expect(result.error_message).toContain("較短的地點描述或接送指示");
    expect(proposals).toHaveLength(0);
  });

  it("reads the same words once, and all of them", async () => {
    // How the passenger looks may be left out of a stop, not of a request.
    const looks = "乘客穿深紅色外套和黑色長褲，戴白色帽子";
    const stops = trip(
      { entrance_description: looks },
      { entrance_description: LOOKS },
    );
    const without = await book(stops);
    expect(without.readback).not.toContain(looks);
    const { readback } = await book(stops, {
      passenger_instructions: `${looks}。`,
    });
    expect(readback.split(looks)).toHaveLength(2);
    expect(readback).toContain(`${PICKUP}（乘客描述：${looks}）`);
    expect(readback).not.toContain("接送指示");

    const other = await book(trip({ entrance_description: "請在南門等我" }), {
      passenger_instructions: NORTH,
    });
    expect(other.readback).toContain(`${PICKUP}（乘客描述：請在南門等我）`);
    expect(other.readback).toContain(`，接送指示：${NORTH}`);
  });

  const changeOnly = async (changes: Record<string, unknown>) => {
    const { tool, proposals } = startCall(trip());
    const result = await tool({
      name: "prepare_booking_change",
      args: { booking_ref: ORDER_ID, changes },
    });
    return { result, proposals };
  };

  it("names the new instruction of a changed booking", async () => {
    const { result } = await changeOnly({ passenger_instructions: NORTH });
    expect(result.data).toMatchObject({
      authoritative_readback: `請確認修改訂單 8 F 7 A 1 2 3 4：接送指示改為 ${NORTH}。確認後才會送出變更。`,
      diff_summary: "更新接送指示",
    });

    const long = await changeOnly({
      passenger_instructions: LONG.pickup + LONG.dropoff,
    });
    expect(long.result).toMatchObject({
      outcome: "needs_input",
      data: { reason: "readback_too_long" },
      suggested_next_actions: [
        "prepare_booking_change",
        "resolve_location",
        "request_handoff",
      ],
    });
    expect(long.proposals).toHaveLength(0);
  });

  it("names the new instruction together with a new stop", async () => {
    const result = await change(trip({ entrance_description: LOOKS }), {
      passenger_instructions: NORTH,
    });
    expect(result.data.authoritative_readback).toMatch(
      new RegExp(`接送指示改為 ${NORTH}。`, "u"),
    );
  });
});

describe("the length estimate", () => {
  /** Recorded by the owner of the paid run with espeak-ng at 155: the same
   * trip with different notes. See the README for the source. */
  const pickupNote = (note: string) =>
    RECORDED.replace("，下車", `${note}，下車`);
  const both = (a: string, b: string) =>
    pickupNote(a).replace("，乘客", `${b}，乘客`);
  it.each([
    [24_387, RECORDED],
    [28_795, pickupNote("（乘客描述：道路：中山路）")],
    [33_164, both("（乘客描述：道路：中山路）", "（乘客描述：道路：中央路）")],
    [
      38_104,
      both(
        "（乘客描述：中山路一百號、道路：中山路）",
        "（乘客描述：中央路二十號、道路：中央路）",
      ),
    ],
  ])("follows real audio of %i ms", (recorded, text) => {
    expect(recorded / estimateReadbackMs(text)).toBeGreaterThan(1.45);
    expect(recorded / estimateReadbackMs(text)).toBeLessThan(1.55);
  });

  it("leaves 15% before the media worker refuses the audio", () => {
    const audio = (ms: number) => new Uint8Array(Math.floor(ms / 20) * 320);
    expect(() =>
      encodeAsteriskWavFromPcm16(audio(MAX_READBACK_MS * 1.15)),
    ).not.toThrow();
    expect(() => encodeAsteriskWavFromPcm16(audio(30_100))).toThrow(
      "exceeds maximum",
    );
  });
});
