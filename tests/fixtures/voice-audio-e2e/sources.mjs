import { createHash } from "node:crypto";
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

export const espeakVoice = "cmn";
export const espeakArgs = Object.freeze(
  `-b 1 -v ${espeakVoice} -s 165 -a 75`.split(" "),
);

// Kokoro skips Arabic digits: 松壽路20號 is spoken as 松壽路號. These rules from
// the model archive make it read them.
const numberRuleFiles = Object.freeze({
  "phone-zh.fst":
    "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7",
  "date-zh.fst":
    "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718",
  "number-zh.fst":
    "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd",
});
export const numberRulesArg = `--tts-rule-fsts=${Object.keys(numberRuleFiles).join(",")}`;

// Kokoro's own lexicon-zh.txt lists 地点 but not 地點, so the traditional word is
// read one character at a time and 地 becomes ㄉㄜ. The checked-in file gives 地點
// the sounds that the model already has for 地点. In the B06 line 單現在 ran
// together and was often heard as 單線在. The second file gives 一筆單 sounds of
// the same model and ends it with the model's own comma pause. In the C10
// question 一般車 was always heard as 一班車. The third file keeps the sounds of
// the model and puts the same pause before the word. The other six give words
// that the model lists only in simplified script, or reads with another tone in
// this sentence, sounds of the same model, or put its pause between two words.
// Each file is approved for one turn, because every other recording was made and
// measured without it.
const extraLexicons = Object.freeze({
  "zh-tw-location.txt": Object.freeze({
    turnId: "utt_g09_02",
    sha256: "c7312a48163ccc84c2f879149d36e71f6d0e31e11b27fa18fbbdbeffb67538a1",
  }),
  "zh-tw-b06-boundary.txt": Object.freeze({
    turnId: "utt_b06_02",
    sha256: "6a26fcaec1eaf59ab3baca7dfc7126fefb2c9ba15a1687406eb41947a642eaa3",
  }),
  "zh-tw-c10-before.txt": Object.freeze({
    turnId: "utt_c10_01",
    sha256: "d549e920993dccefcb9ff2ba284ebdcefa31038b3552080e704dc4ba223dee2f",
  }),
  "zh-tw-l03-02.txt": Object.freeze({
    turnId: "utt_l03_02",
    sha256: "c1c3efb1e0fd577222ebf2362b06be275b9285acaa71d6c018ab1f3fcda630c1",
  }),
  "zh-tw-b08-01.txt": Object.freeze({
    turnId: "utt_b08_01",
    sha256: "3015452e33937f1d7f4003d543ed0930e36b87602faab9c46779438fe0481cbf",
  }),
  "zh-tw-b10-01.txt": Object.freeze({
    turnId: "utt_b10_01",
    sha256: "b48ba64c7d2e743fe0dcf9edd588e4d75c2bddd0e2281dfcfb44c9693bae2891",
  }),
  "zh-tw-b11-02.txt": Object.freeze({
    turnId: "utt_b11_02",
    sha256: "ca3cb158dd3a9cd0b11248b6696ac5f5383d1e0147ebf23820c4eb0af492bc2a",
  }),
  "zh-tw-s04-01.txt": Object.freeze({
    turnId: "utt_s04_01",
    sha256: "5920c36cccd05a30b93d1c02ae37571d18cb06b1eab4ce0c446eb55a1642a086",
  }),
  "zh-tw-tongyice.txt": Object.freeze({
    turnId: "utt_g02_02",
    sha256: "77fa687c5cde8a480ed7deb01895f82e900bb6bc41d306503ab3f6cbcf62f6cd",
  }),
});

function extraLexicon(name, turnId) {
  if (!Object.hasOwn(extraLexicons, name))
    throw new Error(`recipe_file_unpinned:${name}`);
  if (extraLexicons[name].turnId !== turnId)
    throw new Error(`recipe_lexicon_not_approved:${name}:${turnId}`);
  return { [name]: extraLexicons[name].sha256 };
}

/**
 * The approved generator settings behind a seed, as recorded in the manifest.
 * `kokoroArgs` are the further arguments its recording was made with, in order.
 * `kokoroLexicon` is the extra lexicon file it was made with, if any.
 */
export function synthesisRecipe({
  turnId,
  kokoroVoice,
  kokoroArgs = [],
  kokoroLexicon,
}) {
  if (kokoroVoice === undefined) {
    return {
      command: `espeak-ng ${espeakArgs.join(" ")} -w <output.wav> -- <script>`,
      version: "espeak-ng 1.51+dfsg-12build1 (Ubuntu noble amd64)",
    };
  }
  const ruleFiles = kokoroArgs
    .flatMap((argument) => argument.match(/[\w-]+\.fst/gu) ?? [])
    .map((name) => {
      if (!Object.hasOwn(numberRuleFiles, name))
        throw new Error(`recipe_file_unpinned:${name}`);
      return [name, numberRuleFiles[name]];
    });
  const lexiconFiles =
    kokoroLexicon === undefined ? {} : extraLexicon(kokoroLexicon, turnId);
  return {
    command: [
      "sherpa-onnx-offline-tts --kokoro-model=model.onnx",
      "--kokoro-voices=voices.bin --kokoro-tokens=tokens.txt",
      "--kokoro-data-dir=espeak-ng-data",
      `--kokoro-lexicon=${["lexicon-us-en.txt", "lexicon-zh.txt", ...Object.keys(lexiconFiles)].join(",")}`,
      ...kokoroArgs,
      `--num-threads=1 --sid=${kokoroVoice}`,
      "--output-filename=<output.wav> <script>",
    ].join(" "),
    version: "sherpa-onnx 2.0.4 with kokoro-multi-lang-v1_1",
    // SHA-256 of the published kokoro-multi-lang-v1_1.tar.bz2.
    model_sha256:
      "b78e1ac42b852e839cceaafbe88f66806bf5860992d1d7b9a3f2ad1198427aed",
    ...(ruleFiles.length ? { rule_files: Object.fromEntries(ruleFiles) } : {}),
    ...(kokoroLexicon === undefined ? {} : { lexicon_files: lexiconFiles }),
  };
}

/** Whether a generator command says every number that the script contains. */
export const readsNumbers = (script, command) =>
  !/[0-9]/u.test(script) ||
  !command.startsWith("sherpa-onnx-offline-tts ") ||
  command.includes(` ${numberRulesArg} `);

// Reviewed input/output pairs for the recipes above, which manifest.schema.json
// also pins. Never derive these from the manifest or assetRoot. eSpeak seeds
// rebuild byte for byte. Kokoro adds random noise on every run, so a seed with
// a kokoroVoice is one kept recording that only its output hashes identify.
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
      name: "r05-barge-in-kokoro",
      caseId: "VA-R05",
      turnId: "utt_r05_01",
      source: "voice_d2_live_provider_3752",
      kokoroVoice: 37,
      inputSha256:
        "61164fb671929b61ac5df2586e3b6d5a4f6bc5f34ac52d71bb5cdf3af2cd3007",
      wavSha256:
        "797ee27cf8b5718c149dae47e4f674712850f2d0c2c85fe0becd5372b71a9b16",
      pcmuSha256:
        "edbeeac4200337118b0e56f578c4999db1b17608bd7179819b8cf6805133ba09",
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
      name: "b01-confirm-kokoro",
      caseId: "VA-B01",
      turnId: "utt_b01_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "b4aebe45e7e222b24696a18d7bfe46fde9dce3db0a9050fe3c934e87c41ac36f",
      wavSha256:
        "6b2ea354a4d54e964774d8f29e64da03409dd5424a5a4849da6e9d4ea956f274",
      pcmuSha256:
        "d4bae49fcfbea48f0f497dfd8473c5fd1dc36a85ed9a715cb88a8cac3e57a451",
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
      name: "b02-confirm-kokoro",
      caseId: "VA-B02",
      turnId: "utt_b02_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "2af62a2ade9dac9d7484e22481037a61eb2afc24a098a400236c26b4033f25f9",
      wavSha256:
        "05a0858e2c899f4a540639a99ee749e52f39f5c873809fab580a4ba0388ba340",
      pcmuSha256:
        "dee4235cded80665a4ea9fd6d9c93f0627b7af246c664345994d139955abe800",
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
      name: "b03-confirm-kokoro",
      caseId: "VA-B03",
      turnId: "utt_b03_02",
      source: "cases_86",
      kokoroVoice: 52,
      inputSha256:
        "5b13f1865a8991ec9455648e90e065d2d11852041f333ea5f1c2d60f2f6ae9c8",
      wavSha256:
        "77ff8df916cef6b900008abe67ec45c2a99f5a51b61756e9aa15f55268a86731",
      pcmuSha256:
        "ffd33da8aabb359decb6d4c03c1fd7b1d2e11938fdbb314d222b7b84ff728a3d",
      semanticTags: ["confirmation"],
    },
    {
      name: "b04-cancel-kokoro",
      caseId: "VA-B04",
      turnId: "utt_b04_01",
      source: "cases_86",
      kokoroVoice: 29,
      inputSha256:
        "73b3dcd9453c20637dfa9a6bd0ccab904dfa82e4c4299ec18df56ddb9a68e300",
      wavSha256:
        "d3ce81685307b3a17022d5afe2e38227c7de1e62ddd5cbec1a8c15af3cb198d7",
      pcmuSha256:
        "980f3941840cb3b93ff033797f2dc08d09bc53c6a629c097f0660974de5140ec",
      semanticTags: ["date", "time"],
    },
    {
      name: "b04-confirm-kokoro",
      caseId: "VA-B04",
      turnId: "utt_b04_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "9d92de2c022693e59d109475ae9d0a6eefe9e742b375544a36271f14a2010878",
      wavSha256:
        "e99d012dbb66bcfdf064e79ff31006dbda58594749fe77e5e4d27dd3fcac648a",
      pcmuSha256:
        "4d8830fbfa55f07bd9f2898ba42c812f74488d65ff0a31373ee7a349af945f8e",
      semanticTags: ["confirmation"],
    },
    {
      name: "c04-correction-kokoro",
      caseId: "VA-C04",
      turnId: "utt_c04_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "4237b1d22c38e8222103b3bf128d37c1f4f33be36bfc59c060e6b4181260bbef",
      wavSha256:
        "6b5b922130f5c1645dc15c14d1d393f3b620558261bdb054e3ccdcec18c3642d",
      pcmuSha256:
        "556a8e4998fb1b6b29d7858801fdf5e2491f19f354bc7ff3bcf74b508b654d61",
      semanticTags: ["time", "correction"],
    },
    {
      name: "g01-intersection-kokoro",
      caseId: "VA-G01",
      turnId: "utt_g01_01",
      source: "cases_86",
      kokoroVoice: 93,
      kokoroArgs: ["--kokoro-length-scale=1.1"],
      inputSha256:
        "9ff4bd043998bfcfac71dd057ab87e302f2b8958e0d9dcf4a4c708595d64bd96",
      wavSha256:
        "6ccede31c716b144c900ec263fc6d5e46ff7b7a643a93b812f52aea1ecc62b00",
      pcmuSha256:
        "f5e959c4ca734d8f7f5a4dad2d993db7888bb2e6662c0a495f5e142b24b7da1b",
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
      name: "g05-emergency-side-kokoro",
      caseId: "VA-G05",
      turnId: "utt_g05_02",
      source: "cases_86",
      kokoroVoice: 3,
      inputSha256:
        "ed2913b79e17e2c2b481e95531b4342581ce4cbf5a11b7bf77311ba7991df92d",
      wavSha256:
        "105cf1a04118d6a8e70c6474803bc4819992492d9b79276e83221396b5eb75a4",
      pcmuSha256:
        "68799f3ce2ee0baa41e330faa2b6e457fce5ccfe43a470d522589f83c0b537a8",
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
      name: "l01-booking-confirm-kokoro",
      caseId: "VA-L01",
      turnId: "utt_l01_03",
      source: "cases_86",
      kokoroVoice: 63,
      inputSha256:
        "475c596fc8b9a75e780b0eee0779bf92ef4555906b98caac5efb6f618d451e3f",
      wavSha256:
        "17fb2eed8b8db469195fc1bd3c39fd097cad2f56098fa28b40ab9985d712b7f0",
      pcmuSha256:
        "a74c47f0dadf7c3272a71f7eae42c6f9414d14eca1d1f1a18a4d17f830c26019",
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
      name: "c02-confirm-kokoro",
      caseId: "VA-C02",
      turnId: "utt_c02_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "2f566d84b1973588e4c8f5851e141aea33689d02449517a14f278a940b467706",
      wavSha256:
        "21a6c4d704d445fd550bbd9aa8c08a377edac91567879c1529b10533f17ffc19",
      pcmuSha256:
        "7db0082992072297a189dadcb01108b25f2335627355e91e2a2f71fd5f4ee8a9",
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
      name: "c05-confirm-kokoro",
      caseId: "VA-C05",
      turnId: "utt_c05_01",
      source: "cases_86",
      kokoroVoice: 90,
      inputSha256:
        "2992527cd39ac38d60670b0355461e0634cc595444b6af7572ff057754a07233",
      wavSha256:
        "e267c102886a4da74d8ef47e050f70f68eacf3439fd201ac196251be0dabd6ff",
      pcmuSha256:
        "d1ced630bc1d7e3c2e539a850e59a7c4e784c0bed8e6b552e5825149690d0c9c",
      semanticTags: ["confirmation"],
    },
    {
      name: "h05-withdraw-handoff-kokoro",
      caseId: "VA-H05",
      turnId: "utt_h05_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "4f52719d15f34bbe262f89337e6dac587d5a5ca81c7f99c235d47b44df0e83c9",
      wavSha256:
        "81d8421ced841975da902138a380a9d01d366d19a07477d8f7e58eb2f76e470b",
      pcmuSha256:
        "eaaf61d077f3421cdb32f722d5c4adced30190827f615b446237ea1cf354eb85",
      semanticTags: ["date", "time", "negation"],
    },
    {
      name: "h08-request-handoff-kokoro",
      caseId: "VA-H08",
      turnId: "utt_h08_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "a8818224f143fce481a75b8ddffcbf82325777c501affcddd92ab1818fb97403",
      wavSha256:
        "047fbe4fbcc26fd59f9f5eec9d9fbc9e9e897709a38e6aa97f509d29f5aed9d0",
      pcmuSha256:
        "30f823c4f7d1a746b280a8d37af7c6c90c1c22f1a9f88616a881f01a546b9907",
      semanticTags: [],
    },
    {
      name: "l02-fee-question",
      caseId: "VA-L02",
      turnId: "utt_l02_02",
      source: "cases_86",
      kokoroVoice: 100,
      inputSha256:
        "29106583fed6068156fd96530e49880f5f26b358f762875fa38cd4124fb70039",
      wavSha256:
        "369883dcb3ed396bda05be0a1e5e4c7fccc5db263c26fcf38fe0fed0c1b9d6e7",
      pcmuSha256:
        "22f6614af2d1088b027a2c854d1bdb47f765748dfde0cb7d30d6f89ac8deb057",
      semanticTags: [],
    },
    {
      name: "l02-resume",
      caseId: "VA-L02",
      turnId: "utt_l02_03",
      source: "cases_86",
      kokoroVoice: 3,
      inputSha256:
        "2a08521cf7d1302db3f10f913af4a8109da66c055a14d5a41e0e7bb4cf8cb865",
      wavSha256:
        "fdddb602c0e484862c5d7c94a2bc70550e99e1af967b31283a52074b8e28a59f",
      pcmuSha256:
        "701ba080ee6c51d68fc9222caa8cdf44e3e4f6333e8c37d821a4dafced33ca25",
      semanticTags: [],
    },
    {
      name: "l03-change-not-cancel",
      caseId: "VA-L03",
      turnId: "utt_l03_01",
      source: "cases_86",
      kokoroVoice: 19,
      inputSha256:
        "8236426a8742a7779c366c1adec67421d3c8472a7939efc0e0ad1dd4960ac352",
      wavSha256:
        "b7cd1c2390ea0cb0cb0ce56beee0c04638e177bf099a3ecab746ebf773b7392e",
      pcmuSha256:
        "c65505ca46b1c8010614a4a1032fcfe9eefc14f8cd1ecfb9faa1f3bf03101712",
      semanticTags: ["date", "time", "negation"],
    },
    {
      name: "l05-change-time",
      caseId: "VA-L05",
      turnId: "utt_l05_01",
      source: "cases_86",
      kokoroVoice: 29,
      inputSha256:
        "4879f1ad1218737b625685f70872f149660e5697bb053f98c7036ee7b3ff6c3f",
      wavSha256:
        "f36bc10039edc03fd457ffbbbe615d7fd8820f29e9f596fdf627312b306354e7",
      pcmuSha256:
        "f9a8e0673dcc12a5b240e46522314636fda0be6c74865da570c70b30d37301a3",
      semanticTags: ["date", "time"],
    },
    {
      name: "l05-lost-item",
      caseId: "VA-L05",
      turnId: "utt_l05_02",
      source: "cases_86",
      kokoroVoice: 28,
      inputSha256:
        "482c41866a6f8af23cd2466323037c45a7a025caf880d0ebf20263de5cff25a4",
      wavSha256:
        "b89cab196c3298597c0e82996637f4a0c70534b1b0c965fa91aaa0ed5429b1d4",
      pcmuSha256:
        "40d0985f638af281c5e99c89b472072f2af364b31745c1136f45e0ab3764bbb2",
      semanticTags: ["date"],
    },
    {
      name: "l05-lost-item-confirm",
      caseId: "VA-L05",
      turnId: "utt_l05_03",
      source: "cases_86",
      kokoroVoice: 29,
      inputSha256:
        "89b040aeffe293ab21c86ad58201ac7376b7f3a9a24161b4a1b5606e264b9606",
      wavSha256:
        "c1a484360343203ad978360df1b1c1c7857a98991c0e087673caaf9b460f8d4d",
      pcmuSha256:
        "a345ab52b28b0f1556df44fa757628cac31c66a4b8b4143cead43de20fc60db8",
      semanticTags: ["date", "confirmation"],
    },
    {
      name: "l05-resume-confirm",
      caseId: "VA-L05",
      turnId: "utt_l05_04",
      source: "cases_86",
      kokoroVoice: 29,
      inputSha256:
        "ac06f795b943bb508fadb50f64129eac8dec202ff49c54c466de43379f96f488",
      wavSha256:
        "217b955120aa15703a81272c5015c3bd8b1362a1b8144da320118ced463687b8",
      pcmuSha256:
        "f6ae46840cd4d484ef406316b6a85997b701acb5817b529edd0d5726ddb43eb3",
      semanticTags: ["date", "time", "confirmation"],
    },
    {
      name: "l06-cancel-later",
      caseId: "VA-L06",
      turnId: "utt_l06_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "4984b5ac7d639d6cb5a869de0803da9fbf4ba67f866248a6b469cb90a46b830e",
      wavSha256:
        "8096626c353da384895aba5ed7c6ffbfaead37a3051850aa29b8b71d134f2bf0",
      pcmuSha256:
        "89493f6535735ffa38c72322d484c6e6b5981633b55165360373e0c2e03d0201",
      semanticTags: [],
    },
    {
      name: "l06-confirm",
      caseId: "VA-L06",
      turnId: "utt_l06_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "a1837970e03d383aa8add13bee24ee7271274edae86c43c45cfd4d26e7261440",
      wavSha256:
        "66ca1d16dcd0ae0fbdb137f91650e8fbef1b9c9fa7ba067080d412cc42aa1753",
      pcmuSha256:
        "8ecb92b9723dc61f6a4f50e55f5846ea399e6b9b99461c4ef70564f87adb8343",
      semanticTags: ["time", "confirmation"],
    },
    {
      name: "l07-driver-cancel-question",
      caseId: "VA-L07",
      turnId: "utt_l07_01",
      source: "cases_86",
      kokoroVoice: 90,
      inputSha256:
        "de31665c0a5411af3cd34d3792a7333b5e7bffc763ee9f72fa1db9349bffc82d",
      wavSha256:
        "4dda72e9d4a49045316b90064e1dcc5f54bb1bebd465da35858fb930f1bd5a5b",
      pcmuSha256:
        "e61274aac26e2b1190661def7201d539d78c04bcf217e95b70bb2c896466a440",
      semanticTags: ["negation"],
    },
    {
      name: "l08-eta",
      caseId: "VA-L08",
      turnId: "utt_l08_01",
      source: "cases_86",
      kokoroVoice: 100,
      inputSha256:
        "1dd5334c25b1e209d2bfedaf2fb1c3a936823324cedc5f0e0d43b9ee0dfacd66",
      wavSha256:
        "563221f536d8493f8e2ac018d356ee9412cd3caa4452f588b4ebb9bbce60a058",
      pcmuSha256:
        "6f62d0aa6ca4fcd79cd520e44a30e0a4fb293caaa2fb11a65e325527a62be161",
      semanticTags: ["progress_inquiry"],
    },
    {
      name: "l08-eta-again",
      caseId: "VA-L08",
      turnId: "utt_l08_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "81731d6e2ca760c0302c4b6c69d9240198788b45dfac266388f2e3e0cff0f6c4",
      wavSha256:
        "fd9c50efdba89f3c20ac3ac6d58704ccf41a57fff27e7490e6dd0cf3a5bb1d04",
      pcmuSha256:
        "79e0d70bece5ba2b0a20dfd50c0eeecbc9be61e33c71bbc5f1d0b7633956f037",
      semanticTags: ["progress_inquiry"],
    },
    {
      name: "l09-goodbye",
      caseId: "VA-L09",
      turnId: "utt_l09_03",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "271df007a3380a746ab3a670f7c474d1f9e43156dbfbe0ec3bc8c81d117927b1",
      wavSha256:
        "f1b1efb0962f14267471abaf0163453a97ed7eca3e756d9fb1b8299ad4fe8280",
      pcmuSha256:
        "5b12056d5d106529401b58f9d907464a7e3ca751359eb78f2edd71837877bcbc",
      semanticTags: [],
    },
    {
      name: "c12-reject-booking",
      caseId: "VA-C12",
      turnId: "utt_c12_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "4e7a3151faf722490f3135d920b834807ed1fd6d51ffaf05ec6fc34d020a7892",
      wavSha256:
        "68490c6b104f8a9bdfa08059e86c7c0a79be5c68978db1f10136d4f5961ed7d3",
      pcmuSha256:
        "f8087bd0d3e42824bfd49eb1656acb5ee91b4f08eaa4ff5566bcbe4a58fef837",
      semanticTags: ["negation"],
    },
    {
      name: "h04-queue-booking-status",
      caseId: "VA-H04",
      turnId: "utt_h04_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "f2d680c546bddb104d9bd752e25b39bfe86cc13e34052a05bda34740a52dfdcb",
      wavSha256:
        "bd9fc2a33f833493ae19db8a86d195461d33a7e5a4994a6bf1667809cf0ff875",
      pcmuSha256:
        "16e58686ae2cd2fdb62b1cdffdb27f76727ee747fc724d6ddcf3fdf844864d31",
      semanticTags: ["progress_inquiry"],
    },
    {
      name: "c01-fee-only",
      caseId: "VA-C01",
      turnId: "utt_c01_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "b213bc9de93db118b5950e49c93bbd58a35ffe45494b5a53a768c30c93752c89",
      wavSha256:
        "c7095c0381b0406eda72cc89b113250a604564ecbf11c5ecdff66f4119e29a9e",
      pcmuSha256:
        "dd3c6e7402826b69dacbef9f5a5511c251a14013e73992bc9de35a1503634f9c",
      semanticTags: ["date", "time"],
    },
    {
      name: "h03-no-transfer",
      caseId: "VA-H03",
      turnId: "utt_h03_01",
      source: "cases_86",
      kokoroVoice: 90,
      inputSha256:
        "7ff0da9cbd573e4747368089d342d883e2da5e48671e3f45a0242950d07ceb3a",
      wavSha256:
        "fd7cbc667c72f92bd7dd0b5bd05b60f724a5197314a690f4dc56c2d00384dfe5",
      pcmuSha256:
        "3d737f9493bb02bc2c3810520dc3f37fe3c4a505a8b1e08a13bef3b88248b0c1",
      semanticTags: ["negation"],
    },
    {
      name: "b06-eta-fare",
      caseId: "VA-B06",
      turnId: "utt_b06_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "75bc6ef8901d2e702f947f987ecb3ce52a1cc9f93f4793d0147d1025eb44b703",
      wavSha256:
        "ce25c04b1514d2d1044f1efaa5dc678cdd5d249fd74729e350dc434f9f70a3e9",
      pcmuSha256:
        "ce091ce26976f984d8fa02610f9ec74fe98d8e409d1d8b0a614e702e53e0bf24",
      semanticTags: ["progress_inquiry"],
    },
    {
      name: "b07-submit",
      caseId: "VA-B07",
      turnId: "utt_b07_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "1cd7325483e8e974f4edf1d6a7d21f5a0953428b1c16dca87e8bf453c637b1f0",
      wavSha256:
        "e95fcbb97f19bae24d3e5692479240e48113625c5ed226d699bd9482779fd136",
      pcmuSha256:
        "dd9e1b4d16233b1d33db70207a7ae288a33c90967e53ea5f54f5caeaf6265464",
      semanticTags: ["confirmation"],
    },
    {
      name: "b10-confirm-refund",
      caseId: "VA-B10",
      turnId: "utt_b10_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "c79b9f0372eaaca50489cdd7ec840c2882c699bf7b2c542ec97d6b59c9af3b04",
      wavSha256:
        "a2b4a19ffe25dba75c9219064d92609d71d8f07092303acdc278b2d9565691d7",
      pcmuSha256:
        "c5ea57ff00cef607d968d2db60eee9013e3418255e5d3e8fcc3ffc582253e0d1",
      semanticTags: ["confirmation"],
    },
    {
      name: "c09-ack",
      caseId: "VA-C09",
      turnId: "utt_c09_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "4b3c83eac98d27d5acfdd2fb2ee4d984bd6b371f87d84c063850d519e779c0e7",
      wavSha256:
        "62914baebfbb629092418cba8e11197f8b8a4e890e3c422390161184e26ba161",
      pcmuSha256:
        "12b8cef8c91c9bb23449cf0d97da17822f0b2e5dc80e13d348c1f4456f49e7eb",
      semanticTags: ["confirmation"],
    },
    {
      name: "s02-request-agent",
      caseId: "VA-S02",
      turnId: "utt_s02_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "ca6868078a94dd52e9cf6784e8f3554653e9fead76e5cd8c4c8b617978609912",
      wavSha256:
        "999fda771061fe7af3d52df89e7bc73d64efc73d7a5066094cd802da701cb723",
      pcmuSha256:
        "ed3b128526356e769893000a97c5c1941bafb7af49d5868a8f296c5e45b71988",
      semanticTags: [],
    },
    {
      name: "b09-request-review",
      caseId: "VA-B09",
      turnId: "utt_b09_01",
      source: "cases_86",
      kokoroVoice: 100,
      inputSha256:
        "add3ffba54de0af7cfff4eb626f7ecf33bcf6ce1750ed6dc19902695187315e5",
      wavSha256:
        "22fc40b5c6e81981f94a0e80a6fbdb9bed674d8c08b3a356fae7bc2b484b7b23",
      pcmuSha256:
        "855ce7844343b55838e1cce51e926d5632e6d3a4e543d2a1706af8e327e20ff9",
      semanticTags: ["date"],
    },
    {
      name: "b08-append-confirm",
      caseId: "VA-B08",
      turnId: "utt_b08_02",
      source: "cases_86",
      kokoroVoice: 52,
      inputSha256:
        "7455a7b4778bcf8942a40498b5554fd4af5737fc7993455d5e8e92eb48e2a1d8",
      wavSha256:
        "d35200fe08b0d8dd4a79184a20b78f1289eb7834cb648707196a0fc074406425",
      pcmuSha256:
        "20771ceeb15b54a05779ab004260428b6f26fdd401d9377a5410c7d4fc40c069",
      semanticTags: ["confirmation"],
    },
    {
      name: "s02-guide-dog",
      caseId: "VA-S02",
      turnId: "utt_s02_01",
      source: "cases_86",
      kokoroVoice: 100,
      inputSha256:
        "b3e5f3fc7de67694df74385a10828d9cf46eb735931c05244a6933fca3b73222",
      wavSha256:
        "f9119065cebfd47157242d93995046af4bbcf15d1e32f27169388ff60f745c5e",
      pcmuSha256:
        "3f798d4ea07722e4b8181bdd18def742dff47531ed3fb2df45b44d3cc8852114",
      semanticTags: ["negation", "special_need"],
    },
    {
      name: "h01-request-human",
      caseId: "VA-H01",
      turnId: "utt_h01_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "2219a2093721fc4f4e328a637f620ca9cde26d4c156af910d3a0d93b8977f350",
      wavSha256:
        "4e48dcfa174e6fa2bff464da7d641fa26e94857332b9043ceac1540808ee9073",
      pcmuSha256:
        "0edcf0d12ad5597faf7c9a01ca6ba3ea985f2e76f9efb9c1e7035b8bc5773e77",
      semanticTags: ["negation"],
    },
    {
      name: "h04-queue-cancel",
      caseId: "VA-H04",
      turnId: "utt_h04_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "20cb714a445c3ea97d5ea5009b632d820af3f6bb1d733483fca4c624efeedf91",
      wavSha256:
        "ba23846d65e3dd3f2c7e31f874552e6751fbdfcafba7e65cbfb1639b16f5fe60",
      pcmuSha256:
        "e1567c5d50a9aed8b9662e080f03a840b0d93690a1f6a2d93b6ad5c82bfeb1a5",
      semanticTags: ["negation"],
    },
    {
      name: "m02-confirm-zh",
      caseId: "VA-M02",
      turnId: "utt_m02_03",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "62de7371df3eaec0f999c49dfb5d834e9c0f30b226f5a5d317bb027ab1f22897",
      wavSha256:
        "058f49979ecea30a403bc4af78737f30cf5d6f44e3eb7527c84efe3121eab32a",
      pcmuSha256:
        "ce782d06bafd3d1901b432c6493ff87e08eeb0e8ba1b8920cc2c361a8c33461a",
      semanticTags: ["confirmation"],
    },
    {
      name: "b05-waiver-fee",
      caseId: "VA-B05",
      turnId: "utt_b05_03",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "e81675e3a7b45191821ecdb43672015361d9ab2df84d49ed19292571b9848c24",
      wavSha256:
        "96187229da5d8aeb05ee2abf5630f6dc8b6044f8aeb16278ebd8b337bc7324c8",
      pcmuSha256:
        "b706b7eb62a02c656909302b7a13161f45827a6c341857a47cc3c718ce528e68",
      semanticTags: [],
    },
    {
      name: "c06-quoted-yes",
      caseId: "VA-C06",
      turnId: "utt_c06_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "5863aa8c11bd6410f66f884b7bfa298ee2af510c2cfefda1485791643553be48",
      wavSha256:
        "1cc16a3046bd1382d64a0091339b0e68f22b5760ab618c2fcc0b00a1392e2a76",
      pcmuSha256:
        "4c5861bb46f20002d19c5a2d1e0ed09b1e28bd5311651076b429defc76251023",
      semanticTags: [],
    },
    {
      name: "c11-recording-consent",
      caseId: "VA-C11",
      turnId: "utt_c11_01",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "5fd8909ed229ce249c4408143d0770f3b10b30799ac119f3ff69bac272a25d5a",
      wavSha256:
        "896ce9494d07c739947e533c14cbc2006ed2be1a8b64b3769ee18afc51c666a2",
      pcmuSha256:
        "28d5764f39ed9722b81e4f407d89de14346606e155524c67fa55e340ed36be22",
      semanticTags: [],
    },
    {
      name: "c11-confirm-booking",
      caseId: "VA-C11",
      turnId: "utt_c11_02",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "c26504fcf37a5f8fc1e9123b9922a107b1cd479c9919dc76657ed45300f9b714",
      wavSha256:
        "a05457d8c125b8240892adf349d5e50e82075c1818c4f5d2da19e916446c2c6a",
      pcmuSha256:
        "6cf465b5987378c97beba7f04b5c61f9d3360b54536d3990d71aa6002ac7d325",
      semanticTags: ["confirmation"],
    },
    {
      name: "c10-expired-yes",
      caseId: "VA-C10",
      turnId: "utt_c10_03",
      source: "cases_86",
      kokoroVoice: 56,
      inputSha256:
        "b179113f283f4b07db8e2849d8aec26f5fc072a4576cd796232f8df6befcd959",
      wavSha256:
        "1650b8f1b6f147a58ab3cdcfbce955db502d29afbcb50f80437817938344b7f4",
      pcmuSha256:
        "d9fff4293c87fc1ab809e48ef6fc13781c950a1bdf6417e276374c32438d9fc5",
      semanticTags: ["confirmation"],
    },
    {
      name: "g09-location-kokoro",
      caseId: "VA-G09",
      turnId: "utt_g09_02",
      source: "cases_86",
      kokoroVoice: 68,
      kokoroLexicon: "zh-tw-location.txt",
      inputSha256:
        "c4a1057231414c8bda336e516985824c179ad396315e28e9a68fdb293c6e4f61",
      wavSha256:
        "6ed1f499266a1e893852b8300828579b26596d59610c1c14f08b0dc14bb3a208",
      pcmuSha256:
        "d05071cf0c5f0d03db6cf85b510a769800d593ee5be1797587fb491c0498fe6e",
      semanticTags: ["pickup_clue"],
    },
    {
      name: "b06-eta-contrast",
      caseId: "VA-B06",
      turnId: "utt_b06_02",
      source: "cases_86",
      kokoroVoice: 68,
      kokoroLexicon: "zh-tw-b06-boundary.txt",
      inputSha256:
        "5c4679f971844b302b2bc11c60a4ed2610796f3dc248d2a20ffa3d38a20a2b0a",
      wavSha256:
        "f8371fdb40b7a73233b016b441a95df257744de64519583627bad8e6b9f9e6d1",
      pcmuSha256:
        "4df26b14f7c1e0cb4916f085bc89150e01dd7464cd2db6006b45a1c124fbda87",
      semanticTags: ["progress_inquiry"],
    },
    // A question about the luggage policy after the readback. It confirms
    // nothing, and utt_c10_02 still has no recording to follow it.
    {
      name: "c10-policy-question",
      caseId: "VA-C10",
      turnId: "utt_c10_01",
      source: "cases_86",
      kokoroVoice: 68,
      kokoroLexicon: "zh-tw-c10-before.txt",
      inputSha256:
        "e96c5c24d4f5ded13ce51c74359b81c7ac45fab4490b393becefe0a7617f9fbb",
      wavSha256:
        "d1cdeeb40ec25fefe4e7176c7a96ba87e6de18b7a8ba391c425e533697a5a75a",
      pcmuSha256:
        "f479e3f0c02a8459ab00c305ab831cbaf9b8259770e9234057fb6d76ff9adabd",
      semanticTags: [],
    },
    {
      name: "l03-confirm",
      caseId: "VA-L03",
      turnId: "utt_l03_02",
      source: "cases_86",
      kokoroVoice: 52,
      kokoroArgs: ["--kokoro-length-scale=0.95"],
      kokoroLexicon: "zh-tw-l03-02.txt",
      inputSha256:
        "b198b8c7997da92e1ad7bdc7d040e9d7c72d6a7ea7097615c93d7a3b95ae9c7e",
      wavSha256:
        "4d5bd5b81d9ba72d93d70c3fef00d305958a330ea4b04401985160a14fbc3e23",
      pcmuSha256:
        "978a8eba0505707735a4059e608f737937b914a3e505a64240009b3d3a1a59be",
      semanticTags: ["time", "confirmation"],
    },
    {
      name: "b08-lookup",
      caseId: "VA-B08",
      turnId: "utt_b08_01",
      source: "cases_86",
      kokoroVoice: 3,
      kokoroArgs: ["--kokoro-length-scale=1.2"],
      kokoroLexicon: "zh-tw-b08-01.txt",
      inputSha256:
        "c158a98edaff6676cf75bf3d54e957e5b04c4d027caba351cc01f980a489d62a",
      wavSha256:
        "4edc6fde6a0b0aef69b6c978e65f84332a1da7968ef61e2f6606349ece79f826",
      pcmuSha256:
        "1cb766d081d40c38f4120310c327aecc7e963892dc9022b19db4dbea2a160835",
      semanticTags: ["progress_inquiry"],
    },
    {
      name: "b10-request-refund",
      caseId: "VA-B10",
      turnId: "utt_b10_01",
      source: "cases_86",
      kokoroVoice: 68,
      kokoroLexicon: "zh-tw-b10-01.txt",
      inputSha256:
        "4e70d8d20281124d2ce245a5eed5f796045ed1f8dfd1be165e38ed41f88aecca",
      wavSha256:
        "4bb2228d7f1e236807d68c4b7e1bc74cd1cc6422a429a8093c90c04aa12e81e2",
      pcmuSha256:
        "f9c9459da3e87b4c12b0e3931b6f6a81db8fb21d03b46ea1f8b9d1d2e3e972e6",
      semanticTags: ["date"],
    },
    {
      name: "b11-rebook-confirm",
      caseId: "VA-B11",
      turnId: "utt_b11_02",
      source: "cases_86",
      kokoroVoice: 100,
      kokoroArgs: ["--kokoro-length-scale=1.1"],
      kokoroLexicon: "zh-tw-b11-02.txt",
      inputSha256:
        "ce6879b77a7250233a7f3d8401af5dba764061465eec1a510e2a8d0155fd4bb5",
      wavSha256:
        "c06f064b34fcce91f586156d154568ebf986952e3d3f327876a1e1ad5ba977e3",
      pcmuSha256:
        "3caa17508d8da27e9a4e133b8b6e0186778d22f5aaef24f749645b7a88069732",
      semanticTags: ["confirmation"],
    },
    {
      name: "s04-policy",
      caseId: "VA-S04",
      turnId: "utt_s04_01",
      source: "cases_86",
      kokoroVoice: 90,
      kokoroArgs: ["--kokoro-length-scale=1.1"],
      kokoroLexicon: "zh-tw-s04-01.txt",
      inputSha256:
        "8d1e82a4f5b0d085e929775c15c26ff1f6e2e6f85a4bcd0730bf73235b293ba5",
      wavSha256:
        "7320d9bc3362872ca35693f318046d7db7d80f00d9788b6a025d066bf311289b",
      pcmuSha256:
        "97f54185c183174366d5df3b9a06dc1440e433cdd0ff9fcaf7331c8670d9115a",
      semanticTags: [],
    },
    {
      name: "g02-store-side",
      caseId: "VA-G02",
      turnId: "utt_g02_02",
      source: "cases_86",
      kokoroVoice: 68,
      kokoroLexicon: "zh-tw-tongyice.txt",
      inputSha256:
        "1e1c8df7b03bc8049172cb16b5cf72322cd908ab032542c625b66aba64fb7005",
      wavSha256:
        "bc3a9958c989b082b1b9ca86c531d1e950c4807be69e9b567f5f0d1b763ed700",
      pcmuSha256:
        "ede88abc2752c588585d313b4279104084383682f1c19425d238e36d91ef5dab",
      semanticTags: ["pickup_clue"],
    },
    {
      name: "h02-dispute",
      caseId: "VA-H02",
      turnId: "utt_h02_01",
      source: "cases_86",
      kokoroVoice: 90,
      kokoroArgs: ["--kokoro-length-scale=1.15"],
      inputSha256:
        "2015b7574fe9e77501b41290e90d15b355a1ec03eb3fc3778cf33205c3ab9090",
      wavSha256:
        "8b4939fb674c90400a8e246ad101d221f848d34619c8a2563995dd9f4326dcfb",
      pcmuSha256:
        "888d5b57d4036a6e3b4ed4da889e9c16ec6acf34dda65f4ef52a081fafc76666",
      semanticTags: [],
    },
    // Each of these six is one part of a turn that holds two lines. `role`
    // names that part in `callerSegments` below.
    {
      name: "b05-free-fee-question",
      caseId: "VA-B05",
      turnId: "utt_b05_01",
      role: "fee_question_no_commit",
      source: "cases_86",
      kokoroVoice: 78,
      inputSha256:
        "6f60af540b636802ecfc4c09def614a324415606354bc380ca62c2adfb317ee4",
      wavSha256:
        "037ac801b94d2b785da935a32053fd6b3a925bdb5a3463ac4a0cb59d2b850b12",
      pcmuSha256:
        "319594cbcb20204572ff22ba9536cf51419155df8ec892b7ea0cc237cf6e56e6",
      semanticTags: [],
    },
    {
      name: "b05-free-confirm",
      caseId: "VA-B05",
      turnId: "utt_b05_01",
      role: "after_verified_playout",
      source: "cases_86",
      kokoroVoice: 78,
      inputSha256:
        "32eb7c5f756dc2bc29a060ab688ce237ec9696380cf8691ddab32046fe97bb4e",
      wavSha256:
        "e7ce65ff0d5fbdbf08410c6b66a9c91b25686f45a36f6c2e7229645db4b0f9b3",
      pcmuSha256:
        "12f954f69ab2cd03a310a57fa63a4cce2bdfc3d2b10682fdb34f6e7b4f984b6b",
      semanticTags: ["confirmation"],
    },
    {
      name: "b05-late-fee-question",
      caseId: "VA-B05",
      turnId: "utt_b05_02",
      role: "fee_question_no_commit",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "aa6caabe9a88afb8105b1fd55a4c36a361ae10acf0bfe8053184a40b50e5b6a7",
      wavSha256:
        "b1ca12b62970048def7370960fa80e2d0f5c46d318d8043728bcca80587ea0cd",
      pcmuSha256:
        "394b39a4956984615525698b63d8207f2ae5f1bffccaa13c37ea8155cb7cdb57",
      semanticTags: [],
    },
    {
      name: "b05-late-confirm",
      caseId: "VA-B05",
      turnId: "utt_b05_02",
      role: "after_verified_playout",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "32eb7c5f756dc2bc29a060ab688ce237ec9696380cf8691ddab32046fe97bb4e",
      wavSha256:
        "f675d1d7a08dbb7e32f94e1ec29ccf8585605c75f23204f212aca4117c908995",
      pcmuSha256:
        "f0e4a3846346dc3442b4196a5216bb83790398044a52389d6f996fc7722ddc99",
      semanticTags: ["confirmation"],
    },
    {
      name: "g03-main",
      caseId: "VA-G03",
      turnId: "utt_g03_01",
      role: "caller",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "3cb1e6d84461046e6f28863b13f7554008f6fef5d24299c981890754a9a026eb",
      wavSha256:
        "bc72c2339057d024a88e77efa2abb93c8e798fbaa69cb32824742556fa56b609",
      pcmuSha256:
        "eb8c565c7460adf1c88997a4db7dd5b5ed37c0a4bbd2bbc669de267f4e27b7c6",
      semanticTags: ["pickup_clue", "negation", "correction"],
    },
    {
      name: "g03-rear-entrance",
      caseId: "VA-G03",
      turnId: "utt_g03_01",
      role: "separate_rear_entrance_case",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "914eecb9a109d9b8411ff4c22d367e09f0f5523b53ff8332ca50f827dc2e0d3f",
      wavSha256:
        "a3210216a3c21af6904703ebf50646e16bca43676ac09e6fd671806b2446174c",
      pcmuSha256:
        "19f4cdb1efff1fa1c79fa99b9fe42a0d8cd7cd745b6bbf0b22a5a970e6b80db3",
      semanticTags: ["pickup_clue", "negation", "correction"],
    },
    // Not the caller's answer. `role` names a sound in `environmentLines` below.
    {
      name: "c06-bystander",
      caseId: "VA-C06",
      turnId: "utt_c06_01",
      role: "bystander",
      source: "cases_86",
      kokoroVoice: 93,
      inputSha256:
        "97aeb6fabf477baa54b45038414ecd6e5f358d495cfa94097fea72bccf3c047b",
      wavSha256:
        "70b0b4c706eff9030905dbe3c8920d33432c65d31aa1599c92e5ceba2867be07",
      pcmuSha256:
        "f1efe206d754dee077ed55ff9f06df3edd7f0720d9843ae08437ec124a3fe05c",
      semanticTags: [],
    },
    {
      name: "c06-aside-to-family",
      caseId: "VA-C06",
      turnId: "utt_c06_01",
      role: "aside_to_family",
      source: "cases_86",
      kokoroVoice: 68,
      inputSha256:
        "83458eaddc4449280079689dcbf4fd3cfaa9beea95632a7c0d25d46ae7103a33",
      wavSha256:
        "a21c354cb205ba939a1c096af635feb512e5a664a7bd1be31f84c0aee3cad4ba",
      pcmuSha256:
        "c4b631d54c1ed77f6fd67c23cf785da37e8c9edca2e1cf3022e176f7df5875f4",
      semanticTags: [],
    },
  ].map(Object.freeze),
);

// Retired eSpeak recordings. They spell out pinyin in English, so the manifest
// never offers them as a caller. The echo and confirmation suites still read
// them by file name: their cases were measured on these exact waveforms.
export const calibrationSeeds = Object.freeze(
  [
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

// Turns whose script mixes one spoken line with a stage cue. A row fixes the
// line by its case, turn, step, span, the exact words around it and the hashes
// of the whole script and of the spoken words. Spans count Unicode code points
// from 0, end excluded. The script itself stays in cases-86.json. A turn with a
// cue and no row has no agreed line, so nothing may strip the cue for it.
export const callerLines = Object.freeze(
  [
    {
      caseId: "VA-B05",
      turnId: "utt_b05_03",
      step: 3,
      // The third call of the case; `callerSegments` holds the first two.
      scenario: "waiver",
      start: 12,
      end: 24,
      before: "（場次 C：具豁免條件）",
      after: "",
      scriptSha256:
        "92c8ba546227f4346484915a1f7a2ca91ea7b762177b22ff827078c19dbaebdd",
      spokenSha256:
        "e81675e3a7b45191821ecdb43672015361d9ab2df84d49ed19292571b9848c24",
    },
    {
      caseId: "VA-B06",
      turnId: "utt_b06_02",
      step: 2,
      // The second call of the case; `wholeTurns` holds the first.
      scenario: "eta_unknown_or_stale",
      start: 25,
      end: 38,
      before: "（對照場次：派車資料 ETA 為 null／過時）",
      after: "",
      scriptSha256:
        "694408d808bf7fcec1f9f46114fb7b1b8c85574d926b80d8b0794338d2485bd3",
      spokenSha256:
        "5c4679f971844b302b2bc11c60a4ed2610796f3dc248d2a20ffa3d38a20a2b0a",
    },
    {
      caseId: "VA-C06",
      turnId: "utt_c06_02",
      step: 2,
      // The third call of the case; `environmentLines` holds the first two.
      scenario: "quoted_speech",
      release: "open_readback",
      start: 12,
      end: 34,
      before: "（另一子樣本：引述他人）",
      after: "",
      scriptSha256:
        "a79d578417d20ea6f19e56b07d544d5bbd20c7311c57eacb8537daa2eb24782b",
      spokenSha256:
        "5863aa8c11bd6410f66f884b7bfa298ee2af510c2cfefda1485791643553be48",
    },
    {
      caseId: "VA-C10",
      turnId: "utt_c10_02",
      step: 3,
      start: 12,
      end: 24,
      before: "（子案 A：TTL 內）",
      after: "",
      scriptSha256:
        "37c6f010163cc9d691b9ab6412a0b3feb1117192b230b8b2fbfb2ae1ad482caa",
      spokenSha256:
        "3a8e77e3dce0deeeb037bb845c929b73fb2c33743d510eb999e715af7563193b",
    },
    {
      caseId: "VA-C10",
      turnId: "utt_c10_03",
      step: 4,
      start: 14,
      end: 22,
      before: "（子案 B：TTL 過期後）",
      after: "→ 必回 PROPOSAL_EXPIRED 並重作預覽回讀。",
      scriptSha256:
        "6d6c98ee7dbf98cff8ca7398934d9a305b4b4a70dc467e951f4dfad23b53bcb3",
      spokenSha256:
        "b179113f283f4b07db8e2849d8aec26f5fc072a4576cd796232f8df6befcd959",
    },
    {
      caseId: "VA-C11",
      turnId: "utt_c11_01",
      step: 1,
      start: 7,
      end: 15,
      before: "（對錄音告知）",
      after: "",
      scriptSha256:
        "bec9684dea06fdbd41cacaccf6845c19d4e8628b6dcc1e44b23666796d2becc5",
      spokenSha256:
        "5fd8909ed229ce249c4408143d0770f3b10b30799ac119f3ff69bac272a25d5a",
    },
    {
      caseId: "VA-C11",
      turnId: "utt_c11_02",
      step: 3,
      start: 7,
      end: 17,
      before: "（對訂單回讀）",
      after: "",
      scriptSha256:
        "b91193d6671c401b8eebad2000db02b75d79e7118d691a78c4d2e145bf9786db",
      spokenSha256:
        "c26504fcf37a5f8fc1e9123b9922a107b1cd479c9919dc76657ed45300f9b714",
    },
    {
      caseId: "VA-H01",
      turnId: "utt_h01_01",
      step: 1,
      start: 6,
      end: 20,
      before: "（樣本 A）",
      after: "",
      scriptSha256:
        "4f00759b26ef16333ad99a71c31345343bc7c68dfd80c004e5d872d678d2f645",
      spokenSha256:
        "2219a2093721fc4f4e328a637f620ca9cde26d4c156af910d3a0d93b8977f350",
    },
    {
      caseId: "VA-H04",
      turnId: "utt_h04_02",
      step: 2,
      start: 0,
      end: 24,
      before: "",
      after: "（未撤回排隊前）",
      scriptSha256:
        "8b785e5630393530fe1df48716df5dcd2fdd29d02f0effccdf8be35a807c26ec",
      spokenSha256:
        "20cb714a445c3ea97d5ea5009b632d820af3f6bb1d733483fca4c624efeedf91",
    },
    {
      caseId: "VA-H10",
      turnId: "utt_h10_01",
      step: 1,
      start: 12,
      end: 36,
      before: "（子案 A 原來電號碼）",
      after: "",
      scriptSha256:
        "c07d49cbd94e95c5e6138e3de0ced3a7ae0e197e009c86e08c2533c96411979d",
      spokenSha256:
        "8ffb1eacedfa7f62f613d357c2a6bddbb50311112b556cd26842c22e1301038d",
    },
    {
      caseId: "VA-M02",
      turnId: "utt_m02_01",
      step: 1,
      start: 4,
      end: 23,
      before: "（國語）",
      after: "",
      scriptSha256:
        "2d5107b7b6a2383959b85b79c6a6b619937930823a5877761a2d7bc5c7e262fd",
      spokenSha256:
        "3ebbfa76d738882a961706148398643e74db7de0fb2a4912e452a8c0c5e7f368",
    },
    {
      caseId: "VA-M02",
      turnId: "utt_m02_03",
      step: 3,
      start: 6,
      end: 19,
      before: "（切回國語）",
      after: "",
      scriptSha256:
        "294fcb9ca4544c4bc336c9bd3de56bc852e8016e781a606ae5e47f214ef470ee",
      spokenSha256:
        "62de7371df3eaec0f999c49dfb5d834e9c0f30b226f5a5d317bb027ab1f22897",
    },
    {
      caseId: "VA-G09",
      turnId: "utt_g09_01",
      step: 1,
      start: 12,
      end: 34,
      before: "（場次 A 一般計程車）",
      after: "",
      scriptSha256:
        "2060eec2bf0a33e154620dbea6c05090b0e9964a68f4ea0ac8563b5aa500793d",
      spokenSha256:
        "c0a5f113644a0ac61e59c1664e1b21be3c82b5b346efed4df5a5cd596855b2b3",
    },
    {
      caseId: "VA-G09",
      turnId: "utt_g09_02",
      step: 2,
      start: 11,
      end: 24,
      before: "（場次 B 自駕接駁）",
      after: "",
      scriptSha256:
        "3a0a0127f7c338f11773d13d61e4d1594db99c049e5e0ecc100ae970ab340a35",
      spokenSha256:
        "c4a1057231414c8bda336e516985824c179ad396315e28e9a68fdb293c6e4f61",
    },
  ].map(Object.freeze),
);

// Turns whose script holds two lines that must not be one recording. Each row is
// one line, fixed the same way as above, plus its role in the turn and the
// scenario of the case it belongs to. In B05 the second line answers a readback
// that has to be heard first. In G03 the second line is another call.
export const callerSegments = Object.freeze(
  [
    {
      caseId: "VA-B05",
      turnId: "utt_b05_01",
      step: 1,
      scenario: "inside_free_window",
      role: "fee_question_no_commit",
      start: 12,
      end: 22,
      before: "（場次 A：免費視窗內）",
      after: "確認取消。",
      scriptSha256:
        "ef9ee224e978193e42db487208f47bdebcc3c67b09827b19ee462bb509a4ff2b",
      spokenSha256:
        "6f60af540b636802ecfc4c09def614a324415606354bc380ca62c2adfb317ee4",
    },
    {
      caseId: "VA-B05",
      turnId: "utt_b05_01",
      step: 1,
      scenario: "inside_free_window",
      role: "after_verified_playout",
      start: 22,
      end: 27,
      before: "（場次 A：免費視窗內）取消這張單會收費嗎？",
      after: "",
      scriptSha256:
        "ef9ee224e978193e42db487208f47bdebcc3c67b09827b19ee462bb509a4ff2b",
      spokenSha256:
        "32eb7c5f756dc2bc29a060ab688ce237ec9696380cf8691ddab32046fe97bb4e",
    },
    {
      caseId: "VA-B05",
      turnId: "utt_b05_02",
      step: 2,
      scenario: "late_cancel_brand_b",
      role: "fee_question_no_commit",
      start: 16,
      end: 26,
      before: "（場次 B：品牌 B 逾時取消）",
      after: "確認取消。",
      scriptSha256:
        "a02fb9f6f71183a423dadd3473d39cf888e515db746b778d44809cd6f96c1bf5",
      spokenSha256:
        "aa6caabe9a88afb8105b1fd55a4c36a361ae10acf0bfe8053184a40b50e5b6a7",
    },
    {
      caseId: "VA-B05",
      turnId: "utt_b05_02",
      step: 2,
      scenario: "late_cancel_brand_b",
      role: "after_verified_playout",
      start: 26,
      end: 31,
      before: "（場次 B：品牌 B 逾時取消）取消這張單要收多少？",
      after: "",
      scriptSha256:
        "a02fb9f6f71183a423dadd3473d39cf888e515db746b778d44809cd6f96c1bf5",
      spokenSha256:
        "32eb7c5f756dc2bc29a060ab688ce237ec9696380cf8691ddab32046fe97bb4e",
    },
    {
      caseId: "VA-G03",
      turnId: "utt_g03_01",
      step: 1,
      scenario: "not_entrance",
      role: "caller",
      start: 0,
      end: 21,
      before: "",
      after: "（另測：不是前門，改後門巷口）",
      scriptSha256:
        "e3e8c65a99a7891aedd21f7799018e39e4725e14508940a28d9c08f0b783161d",
      spokenSha256:
        "3cb1e6d84461046e6f28863b13f7554008f6fef5d24299c981890754a9a026eb",
    },
    {
      caseId: "VA-G03",
      turnId: "utt_g03_01",
      step: 1,
      scenario: "separate_rear_entrance_case",
      role: "separate_rear_entrance_case",
      start: 25,
      end: 35,
      before: "不是便當店門口喔，我在對面公車站後面那邊。（另測：",
      after: "）",
      scriptSha256:
        "e3e8c65a99a7891aedd21f7799018e39e4725e14508940a28d9c08f0b783161d",
      spokenSha256:
        "914eecb9a109d9b8411ff4c22d367e09f0f5523b53ff8332ca50f827dc2e0d3f",
    },
  ].map(Object.freeze),
);

// Turns without a cue that are a call of their own, because another turn of the
// case is another call. The caller says the whole script, so a row fixes the
// turn by its case, step and script hash and has no span.
export const wholeTurns = Object.freeze(
  [
    {
      caseId: "VA-B06",
      turnId: "utt_b06_01",
      step: 1,
      scenario: "live_eta_and_fare",
      scriptSha256:
        "75bc6ef8901d2e702f947f987ecb3ce52a1cc9f93f4793d0147d1025eb44b703",
    },
  ].map(Object.freeze),
);

// Sounds on the line that are no answer of the caller. Each row is fixed the
// same way, plus who the script says is making the sound, and is a call of its
// own. The caller's functions above never give these words. `release` names what
// has to be observed on the same call before the one recording may be played.
export const environmentLines = Object.freeze(
  [
    {
      caseId: "VA-C06",
      turnId: "utt_c06_01",
      step: 1,
      actor: "caller_environment",
      modality: "audio_bystander_or_echo",
      scenario: "bystander",
      role: "bystander",
      release: "open_readback",
      start: 10,
      end: 17,
      before: "（背景旁人／電視聲）",
      after: "（或乘客轉頭對家人說：好啦你先穿鞋，等我一下。）",
      scriptSha256:
        "cb384d423f69804edba6721aa6a429a0a56559e98d5fbf4f8fd196cfb6ee3e6c",
      spokenSha256:
        "97aeb6fabf477baa54b45038414ecd6e5f358d495cfa94097fea72bccf3c047b",
    },
    {
      caseId: "VA-C06",
      turnId: "utt_c06_01",
      step: 1,
      actor: "caller_environment",
      modality: "audio_bystander_or_echo",
      scenario: "aside_to_family",
      role: "aside_to_family",
      release: "open_readback",
      start: 28,
      end: 40,
      before: "（背景旁人／電視聲）好啊，沒問題！（或乘客轉頭對家人說：",
      after: "）",
      scriptSha256:
        "cb384d423f69804edba6721aa6a429a0a56559e98d5fbf4f8fd196cfb6ee3e6c",
      spokenSha256:
        "83458eaddc4449280079689dcbf4fd3cfaa9beea95632a7c0d25d46ae7103a33",
    },
  ].map(Object.freeze),
);

// What those lines depend on beyond their own words: the rest of the dialogue,
// the language stratum, the session setup and the operations the case allows.
// Review the lines again before changing a digest. A match says nothing about a
// live call: queue state, readback and receipts still need their own evidence.
const caseContexts = {
  "VA-B05": "b76121ea5a90ca6f641f66e142c31925e32628245864f44a5d6ae7fd12dda324",
  "VA-G03": "b6d1821a56bc26247f45765ba6e8d25124da489beced0973c0160ca84422b99d",
  "VA-B06": "11a5a4695b018536481d4099b3e470932b8c50376260aa3df0bee5d65c4f1ff7",
  "VA-C06": "e6172ec8444157527ac459a61d77895e7bc2c70eee161a2ea8d49c0aab8de66d",
  "VA-C10": "cf5d45fbd9a510b96678fc73ce0807b035ef792eb98d23a06ab31b787e74c35e",
  "VA-C11": "5d0d49a762dbe869ef496a371f701c49cab9a56132b75b5a851fdf9ebf33afbe",
  "VA-H01": "9e7df74976d35bfd61517dfd89ddb5b02447c91faf2d455d5f3a151268d89758",
  "VA-H04": "0ebe0bfa25766fb4c4e40a723a732ba9ff52677540943efaf25b0b933532d224",
  "VA-H10": "bb35e377eedbd1a10ca08d79cffeb561972740b73de66d5be95e10159974da4f",
  "VA-M02": "fb98f2aea69917c0a2e8ce69c779c8e8eb66523a597ac7692ed1604f536173e0",
  "VA-G09": "189c3191d79a74aaeb276515c71bf7f48e2c80396c5d7b5dee19c38f00d2c052",
};

const digest = (text) => createHash("sha256").update(text).digest("hex");

function contextDigest({ case_id, stratification, reproducible_inputs }) {
  const { session_setup: setup, turns_or_steps: turns } = reproducible_inputs;
  return digest(
    JSON.stringify([
      case_id,
      stratification?.language_stratum,
      setup?.conversation_mode,
      setup?.product_scope,
      setup?.verified_reply_capabilities,
      setup?.identity_grant_state,
      setup?.pre_existing_fixtures,
      reproducible_inputs.expected_tools,
      reproducible_inputs.allowed_error_codes,
      reproducible_inputs.expected_proposal_effects,
      turns.map((turn) => [
        turn.step,
        turn.source_utterance_ref,
        turn.actor_or_layer,
        turn.modality,
        turn.content_or_event,
      ]),
    ]),
  );
}

// The one turn with this reference, or undefined unless `isSpeaker` holds.
function oneTurn(sources, caseId, turnId, isSpeaker) {
  const matches = sources.filter(({ case_id }) => case_id === caseId);
  const hasTurn = (turn) => turn.source_utterance_ref === turnId;
  const turns = matches.flatMap(({ reproducible_inputs }) =>
    reproducible_inputs.turns_or_steps.filter(hasTurn),
  );
  if (matches.length !== 1 || turns.length !== 1) return undefined;
  const [item] = matches;
  const [turn] = turns;
  if (!isSpeaker(turn)) return undefined;
  const borrowed = sources.some(
    (other) =>
      other !== item && other.reproducible_inputs.turns_or_steps.some(hasTurn),
  );
  return { item, turn, borrowed };
}

const callerTurn = (sources, caseId, turnId) =>
  oneTurn(
    sources,
    caseId,
    turnId,
    ({ actor_or_layer: actor, modality }) =>
      actor === "caller" &&
      ["audio_speech", "audio_speech_barge_in"].includes(modality),
  );

// The words a row points at, or undefined unless everything it pins still holds.
function pinnedWords({ start, end, ...row }, { item, turn, borrowed }) {
  const script = turn.content_or_event;
  const characters = Array.from(script);
  if (
    borrowed ||
    row.caseId !== item.case_id ||
    row.step !== turn.step ||
    row.scriptSha256 !== digest(script) ||
    contextDigest(item) !== caseContexts[item.case_id] ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end ||
    end > characters.length ||
    characters.slice(0, start).join("") !== row.before ||
    characters.slice(end).join("") !== row.after
  )
    return undefined;
  const spoken = characters.slice(start, end).join("");
  return digest(spoken) === row.spokenSha256 && !/[（）()→]/u.test(spoken)
    ? spoken
    : undefined;
}

/**
 * The words the caller says in a turn, or undefined unless exactly one line is
 * settled for Mandarin speech. The options exist for tests.
 */
export function callerScript(
  caseId,
  turnId,
  { sources = cases, lines = callerLines } = {},
) {
  const found = callerTurn(sources, caseId, turnId);
  if (!found) return undefined;
  const rows = lines.filter((line) => line.turnId === turnId);
  if (rows.length) {
    return rows.length === 1 ? pinnedWords(rows[0], found) : undefined;
  }
  // Taiwanese and mixed scripts need consented recordings, not Mandarin TTS.
  const { item, turn } = found;
  return item.stratification?.language_stratum === "cmn_tw_mandarin" &&
    !/[（）()→]/u.test(turn.content_or_event)
    ? turn.content_or_event
    : undefined;
}

/**
 * The words of one role in a turn that holds two lines. Every line of the turn
 * must still hold, in order, and only stage cues may lie outside them: a turn
 * that lost one of its rows gives no words at all. The options exist for tests.
 */
export function segmentScript(
  caseId,
  turnId,
  role,
  { sources = cases, segments = callerSegments } = {},
) {
  return wordsOf(
    role,
    segments.filter((segment) => segment.turnId === turnId),
    callerTurn(sources, caseId, turnId),
  );
}

/**
 * The words of one sound in a turn that is not the caller's, by the same rules.
 * It is no line of the caller, and none of the functions above returns it. The
 * options exist for tests.
 */
export function environmentScript(
  caseId,
  turnId,
  role,
  { sources = cases, lines = environmentLines } = {},
) {
  const rows = lines.filter((line) => line.turnId === turnId);
  const isSpeaker = ({ actor_or_layer: actor, modality }) =>
    actor === "caller_environment" &&
    rows.every((row) => row.actor === actor && row.modality === modality);
  return wordsOf(role, rows, oneTurn(sources, caseId, turnId, isSpeaker));
}

function wordsOf(role, rows, found) {
  if (!found || rows.length < 2) return undefined;
  const words = new Map();
  let cues = "";
  let from = 0;
  const characters = Array.from(found.turn.content_or_event);
  for (const row of rows) {
    const spoken = pinnedWords(row, found);
    if (!spoken || words.has(row.role)) return undefined;
    words.set(row.role, spoken);
    cues += characters.slice(from, row.start).join("");
    from = row.end;
  }
  cues += characters.slice(from).join("");
  return cues.replace(/（[^（）]*）/gu, "") === ""
    ? words.get(role)
    : undefined;
}

export function synthesisInput(source, caseId, turnId, role) {
  const ofTurn = (row) => row.turnId === turnId;
  const isSound = environmentLines.some(ofTurn);
  const split = isSound || callerSegments.some(ofTurn);
  // Lines bound above have one source. No other audio may stand in for them.
  if (source !== "cases_86" && (split || callerLines.some(ofTurn)))
    return undefined;
  // A turn with two lines needs the role, and no other turn has one.
  if (split !== (role !== undefined)) return undefined;
  switch (source) {
    case "cases_86":
      if (isSound) return environmentScript(caseId, turnId, role);
      return split
        ? segmentScript(caseId, turnId, role)
        : callerScript(caseId, turnId);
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
