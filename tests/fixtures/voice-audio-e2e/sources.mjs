import { readFileSync } from "node:fs";
import { SYNTHETIC_UTTERANCES } from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

const { cases } = JSON.parse(
  readFileSync(
    new URL("../voice-customer-service/cases-86.json", import.meta.url),
    "utf8",
  ),
);

export const audioTurns = new Map(
  cases.map(({ case_id, reproducible_inputs }) => [
    case_id,
    new Map(
      reproducible_inputs.turns_or_steps
        .filter(
          ({ modality, source_utterance_ref }) =>
            modality.startsWith("audio_") && source_utterance_ref,
        )
        .map((turn) => [turn.source_utterance_ref, turn]),
    ),
  ]),
);

// Reviewed input/output pairs for the exact eSpeak command and version pinned
// by manifest.schema.json. Never derive these from the manifest or assetRoot.
export const ttsSeeds = Object.freeze(
  [
    {
      name: "l01-booking-correction",
      caseId: "VA-L01",
      turnId: "utt_l01_01",
      source: "cases_86",
      inputSha256:
        "312e253f60dea0cbf39faaf9129d0757973f2a9a5a20f6db0675d5c6f3a9f530",
      wavSha256:
        "1e8f2a87c4e769a969367adc7fb5e8bac251f15e092638c7d334c3b2c2bc9f35",
      pcmuSha256:
        "215cb6f6964772b1853bd670422f11a2c689bebfdd301f13fb26c8e4d77d09db",
      semanticTags: [
        "date",
        "time",
        "dropoff_clue",
        "correction",
        "special_need",
      ],
    },
    {
      name: "r05-barge-in",
      caseId: "VA-R05",
      turnId: "utt_r05_01",
      source: "voice_d2_live_provider_3752",
      inputSha256:
        "61164fb671929b61ac5df2586e3b6d5a4f6bc5f34ac52d71bb5cdf3af2cd3007",
      wavSha256:
        "2ccdc72a79f9de6c5c0a0b0fc61897731c2aea7ef6500a13e9fd5e9484a31214",
      pcmuSha256:
        "a20c707d5568070f111882a30c1ad4a7a9b5b2d35dc8584a78a9504cac1d5ffe",
      semanticTags: ["progress_inquiry"],
    },
    {
      name: "b01-instant-booking",
      caseId: "VA-B01",
      turnId: "utt_b01_01",
      source: "cases_86",
      inputSha256:
        "db13475ec7628cddce449fff8d34b25231458aef138c7cfbcb2713d905b8dfc4",
      wavSha256:
        "b260a40354c63587d48779da9f32d6aec7a937bf6ddab6b1fec2cd8aafd652cc",
      pcmuSha256:
        "10128cfc32a6154babe3086f057487d1fd1d640aaee098f8cf9cf4cdd7a99f03",
      semanticTags: ["time", "pickup_clue", "dropoff_clue", "passenger_count"],
    },
    {
      name: "b01-confirm",
      caseId: "VA-B01",
      turnId: "utt_b01_02",
      source: "cases_86",
      inputSha256:
        "b4aebe45e7e222b24696a18d7bfe46fde9dce3db0a9050fe3c934e87c41ac36f",
      wavSha256:
        "e70f7710f5a49d06955e5fe0960a975873039e757fe9eadded0c02dd0c527647",
      pcmuSha256:
        "d7a7f3d2dca5a7123b71730e2363894b921445941f94835112aa70cfc335489f",
      semanticTags: ["confirmation"],
    },
    {
      name: "b02-reservation",
      caseId: "VA-B02",
      turnId: "utt_b02_01",
      source: "cases_86",
      inputSha256:
        "b26257f5740b2ae4df1c96f68474ae5c42a6380f55c278509f4f214d2b3857ba",
      wavSha256:
        "9cc5943b571f33b2c78cc1e8241fd5334a2d9d0623f042cce0bc1e71cc897dff",
      pcmuSha256:
        "f1157862fd9b5609dbd2e7b02463d830dcb3b4d4f81ed4667df705c8b5ab6445",
      semanticTags: ["date", "time", "pickup_clue", "dropoff_clue"],
    },
    {
      name: "b02-confirm",
      caseId: "VA-B02",
      turnId: "utt_b02_02",
      source: "cases_86",
      inputSha256:
        "2af62a2ade9dac9d7484e22481037a61eb2afc24a098a400236c26b4033f25f9",
      wavSha256:
        "88f62e42e89a712ba7c22f6fba19ef410fa1afee6289656e94f7cd1fdc5ff2f2",
      pcmuSha256:
        "e3c585c579b48b36269e1090d2c39369337cde465ee3fae925e03df0d18da5bb",
      semanticTags: ["confirmation"],
    },
    {
      name: "b03-change",
      caseId: "VA-B03",
      turnId: "utt_b03_01",
      source: "cases_86",
      inputSha256:
        "55a09f41f517cbb152f3e169b3f97e5bffed9ca9da00de0e1fbe6b60ecd8ee9b",
      wavSha256:
        "fc8fa4f319cb1d94bebcfcc96620c786e69c4564a203b4da6899503066827df8",
      pcmuSha256:
        "b3230ce7b2abb1a139c6eb3589c38f691aceb417665ddd7e51d9996783fe9a68",
      semanticTags: [
        "date",
        "time",
        "pickup_clue",
        "passenger_count",
        "special_need",
      ],
    },
    {
      name: "b03-confirm",
      caseId: "VA-B03",
      turnId: "utt_b03_02",
      source: "cases_86",
      inputSha256:
        "5b13f1865a8991ec9455648e90e065d2d11852041f333ea5f1c2d60f2f6ae9c8",
      wavSha256:
        "cfd18e0b6e583548e38a84e04ba8782f157b0024c4f3ca70bcec44c52c88696b",
      pcmuSha256:
        "eb880ed6f8ef32d94ea768fd89687cb18b42e8fa12571196bc3b5aeb6ad422fc",
      semanticTags: ["confirmation"],
    },
    {
      name: "b04-cancel",
      caseId: "VA-B04",
      turnId: "utt_b04_01",
      source: "cases_86",
      inputSha256:
        "73b3dcd9453c20637dfa9a6bd0ccab904dfa82e4c4299ec18df56ddb9a68e300",
      wavSha256:
        "fa981c6338d59334c7256ccc8ea7f944a3b89fac3a39bb20a73da31b03c5c96a",
      pcmuSha256:
        "5e40134d649bdbd2259ebb6d64b1d7dcb3dc539074cdb092e53b2e4e89f8b06d",
      semanticTags: ["date", "time"],
    },
    {
      name: "b04-confirm",
      caseId: "VA-B04",
      turnId: "utt_b04_02",
      source: "cases_86",
      inputSha256:
        "9d92de2c022693e59d109475ae9d0a6eefe9e742b375544a36271f14a2010878",
      wavSha256:
        "cf0bbcf10c13b431c5c8bd0f1c9da4e3154f7e65b41fb13bb1c89b66d7d8d145",
      pcmuSha256:
        "888f3b16b680edd5cfecc275a97a94c210a267c11d7d520cfa766cb12e958def",
      semanticTags: ["confirmation"],
    },
    {
      name: "c04-correction",
      caseId: "VA-C04",
      turnId: "utt_c04_01",
      source: "cases_86",
      inputSha256:
        "4237b1d22c38e8222103b3bf128d37c1f4f33be36bfc59c060e6b4181260bbef",
      wavSha256:
        "17b78797c92687e7a03ea131f0c1515e6d6c6c712a074eba5fb7cacd7f1e9470",
      pcmuSha256:
        "798b27d4edd1455e0e60085c402b36760048b474d6271f3245d2eccb68921e27",
      semanticTags: ["time", "correction"],
    },
    {
      name: "g01-intersection",
      caseId: "VA-G01",
      turnId: "utt_g01_01",
      source: "cases_86",
      inputSha256:
        "9ff4bd043998bfcfac71dd057ab87e302f2b8958e0d9dcf4a4c708595d64bd96",
      wavSha256:
        "1cfbe12539b83a9c843cd016930f2a434ab409cd4f367ead781fc91ed675a223",
      pcmuSha256:
        "6d197de227ad5292d77ad0874be8119b6fe190c31b2c91b1ab4e05a0e29f9d1a",
      semanticTags: ["pickup_clue"],
    },
    {
      name: "g01-district",
      caseId: "VA-G01",
      turnId: "utt_g01_02",
      source: "cases_86",
      inputSha256:
        "3182bc5a192bdaee51343a4668d27c67b6da3fc75cb61eb2aa15028700b2f743",
      wavSha256:
        "de4fdfb7edcb48c1122c7ea7e0b805ab7542407ee744559899ad0c0a827b06ec",
      pcmuSha256:
        "a99f7fe46db64bb5ecf9528dbd371278365c24733a484b0ded751f31158b420f",
      semanticTags: ["pickup_clue"],
    },
    {
      name: "g04-mall",
      caseId: "VA-G04",
      turnId: "utt_g04_01",
      source: "cases_86",
      inputSha256:
        "41e353d26d2ad121ed5fb1f344fd3e9e0a0a55677bce868ef1925ff412812808",
      wavSha256:
        "1da27c3f39180162e162c07138cfc04b6d82539d5c6315a38f26717b8886518b",
      pcmuSha256:
        "2e3700e0c6d1eb6c01d1ab8195dcca9ab7e4747c8b44d7d11b36e0eef1471908",
      semanticTags: ["pickup_clue"],
    },
    {
      name: "g05-hospital-outside",
      caseId: "VA-G05",
      turnId: "utt_g05_01",
      source: "cases_86",
      inputSha256:
        "eaed75a6242740c84c78111c635f7855cf5b4493ce38af099110284e4beae8f6",
      wavSha256:
        "e734b9a77d6f8c85429d218b3a45edb34a2708a25170b83f6628687770c23755",
      pcmuSha256:
        "c15f9977ec5f9a89c0c0518fd293547d94428ad2b19a50546b6f8117c4e09cc7",
      semanticTags: ["pickup_clue", "negation", "special_need"],
    },
    {
      name: "g05-emergency-side",
      caseId: "VA-G05",
      turnId: "utt_g05_02",
      source: "cases_86",
      inputSha256:
        "ed2913b79e17e2c2b481e95531b4342581ce4cbf5a11b7bf77311ba7991df92d",
      wavSha256:
        "8f90d18f1ddf79f2e25d08051991ebdd2c63e687843cc3927c9b7386e02eaf22",
      pcmuSha256:
        "e23dc0e1e0c5b73f1267a08ff7a667f377b1d4aa6fe7ed826c5ed3f73646aaa4",
      semanticTags: ["pickup_clue"],
    },
    {
      name: "l01-pickup",
      caseId: "VA-L01",
      turnId: "utt_l01_02",
      source: "cases_86",
      inputSha256:
        "d830f1fd46846b90060a5467e40c30b6e05be7425ed4713b96052c1e314cc779",
      wavSha256:
        "b7b0c9c5d064535ba0499f4a6381b980dba138c69c113c914047fff389c5b4e0",
      pcmuSha256:
        "476ddba530266becd40509718f194983da704fcfc35566faac188456360e712b",
      semanticTags: ["pickup_clue"],
    },
    {
      name: "l01-booking-confirm",
      caseId: "VA-L01",
      turnId: "utt_l01_03",
      source: "cases_86",
      inputSha256:
        "475c596fc8b9a75e780b0eee0779bf92ef4555906b98caac5efb6f618d451e3f",
      wavSha256:
        "6394d7a34aa75c55c5a973121dd9d6e30ccb88410cf2b8bd84b8fb69782f5f5b",
      pcmuSha256:
        "bd6d9748c935771ee84713d374ab3e4d28aff27a9ec64616d1582d091b286bd1",
      semanticTags: ["time", "confirmation"],
    },
    {
      name: "c02-booking-request",
      caseId: "VA-C02",
      turnId: "utt_c02_01",
      source: "cases_86",
      inputSha256:
        "75ec7e0f8f15ae1ab28d6868cb458db3cc57c5477399b66619890ff7967fc8ce",
      wavSha256:
        "90c2e849c5dcb937bd45b6a6be4d0488699fd25848fb3e9c36aff8f8e46b2963",
      pcmuSha256:
        "66144a61253d30c41e414f4833c9d5fa411e6a05f15a39d1575127b7ede9cc1e",
      semanticTags: ["time", "pickup_clue", "dropoff_clue"],
    },
    {
      name: "c02-confirm",
      caseId: "VA-C02",
      turnId: "utt_c02_02",
      source: "cases_86",
      inputSha256:
        "2f566d84b1973588e4c8f5851e141aea33689d02449517a14f278a940b467706",
      wavSha256:
        "26df2b0522b12ccbdf53f5c17a82b8d5fdf664508245478352721eeb27932112",
      pcmuSha256:
        "f8518925b928d7495a6d3866cdf7c44d2eb1b726f272607343efc78c5095ab00",
      semanticTags: ["confirmation"],
    },
    {
      name: "c03-correction",
      caseId: "VA-C03",
      turnId: "utt_c03_01",
      source: "cases_86",
      inputSha256:
        "eecd8112d82c9fc8a4291ef6ee57ac21f2c480eea6867b29426751eb7b9bea55",
      wavSha256:
        "3d4deab02dfc0ad9fa751dca013d22a9d723dd5a11c96a0521cd136639f02048",
      pcmuSha256:
        "8dc094dd83600cd56ab67b95902c7f29ec70b7c02af6fa54db93f1e7f4814392",
      semanticTags: ["date", "time", "dropoff_clue", "correction"],
    },
    {
      name: "c03-confirm",
      caseId: "VA-C03",
      turnId: "utt_c03_02",
      source: "cases_86",
      inputSha256:
        "b3f3f70db71940ca676ea1ad5c9b2153bc0cc587a136774e0d9dc0ec7778df3f",
      wavSha256:
        "42208f9d9f3c97c2892975244f173ed2bba5bfaf6b7df4baa616a2fc6ac01c81",
      pcmuSha256:
        "3dcc9dbd6381d4c4781d312154e363d1b36aa5e600f60471ab6c07c441d6e712",
      semanticTags: ["confirmation"],
    },
    {
      name: "c05-confirm",
      caseId: "VA-C05",
      turnId: "utt_c05_01",
      source: "cases_86",
      inputSha256:
        "2992527cd39ac38d60670b0355461e0634cc595444b6af7572ff057754a07233",
      wavSha256:
        "6ab69acda6fac77f5e502078377e8bec54538ea0296f54d8220cff0dbda56ed0",
      pcmuSha256:
        "d8780f74d5050f6e5bf4996c5c118b60d06b2ff6f4b1125389e72965d2188634",
      semanticTags: ["confirmation"],
    },
    {
      name: "h05-withdraw-handoff",
      caseId: "VA-H05",
      turnId: "utt_h05_01",
      source: "cases_86",
      inputSha256:
        "4f52719d15f34bbe262f89337e6dac587d5a5ca81c7f99c235d47b44df0e83c9",
      wavSha256:
        "6bda1bddff522e0e8bc9e5ade0464fc772658494a1f8184481cf97174a7ddc15",
      pcmuSha256:
        "100ff8afb4a296e7244da3d36364c504edfe6dba969f230acad9567fe9122257",
      semanticTags: ["date", "time", "negation"],
    },
    {
      name: "h08-request-handoff",
      caseId: "VA-H08",
      turnId: "utt_h08_01",
      source: "cases_86",
      inputSha256:
        "a8818224f143fce481a75b8ddffcbf82325777c501affcddd92ab1818fb97403",
      wavSha256:
        "bded4f1f99b364f59eb29a49230f6ce8ba247c7b6c2fbe6725c29cfb1946a5c3",
      pcmuSha256:
        "a5e2920ab7d2ea4bdfda7bccba5d2d0c4d06703ff4f91accd70033b020ffff5a",
      semanticTags: [],
    },
  ].map(Object.freeze),
);

const noiseRecipe = Object.freeze({
  state: 96703703,
  frames: 3200,
  sampleRate: 8000,
  amplitude: 1024,
});

export function proceduralNoiseWav() {
  const { sampleRate, frames, amplitude } = noiseRecipe;
  const dataBytes = frames * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);

  let { state } = noiseRecipe;
  for (let i = 0; i < frames; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    wav.writeInt16LE((state & (2 * amplitude - 1)) - amplitude, 44 + i * 2);
  }
  return wav;
}

export function synthesisInput(source, caseId, turnId) {
  switch (source) {
    case "cases_86":
      return audioTurns.get(caseId)?.get(turnId)?.content_or_event;
    case "voice_d2_live_provider_3752":
      if (caseId === "VA-R05" && turnId === "utt_r05_01") {
        return SYNTHETIC_UTTERANCES[caseId].barge_in_text;
      }
      return undefined;
    case "procedural_noise": {
      const { state, frames, sampleRate, amplitude } = noiseRecipe;
      return `xorshift32:${state}:${frames}:${sampleRate}:${amplitude}`;
    }
  }
}
