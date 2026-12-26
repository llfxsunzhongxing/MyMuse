const original = {
  provenance: "synthetic-only",
  version: "B-sealed-456",
  seedDigest: "efa04976bb7af8aec7703216824ef7e2b4a316a9784add3a1ab6ded4354d5251",
  partitions: {
    dev: {
      cases: 200,
      inputs: "116b1246f59466de4a87aaa89434604a41913ab6bf62fa17ecdb2b619cb3797a",
      labels: "47a337cd3c7430987c36101aaf7bb231fc635b1a73da041147d847e959378068",
    },
    calibration: {
      cases: 100,
      inputs: "fa739233531cf55686a0630900fc947197be9a03f40acb240054fe5c9d38188f",
      labels: "4cb8ff76aee2aad84ce19b314950d880754529dd14704bc6a7dd45ae5641a8d2",
    },
    sealed: {
      cases: 300,
      inputs: "3d7d9b686fe0b4ce8cd4f4930f0ff7045a1c28bfabeab20aea98558aaa287ce4",
      labels: "4833dba364c4c0640efd3b6ee54d029dfd81c3f4860403432e5cc37ef2385eb1",
    },
  },
} as const;

const transfer = {
  provenance: "synthetic-only",
  version: "B-transfer-611",
  seedDigest: "9485912c23e7b7ef0dc43879ac715c8120284677417d79d6e2183fbc6c108be3",
  partitions: {
    dev: {
      cases: 200,
      inputs: "e0962406206f05d4a9adf20d7474b40dbbbb9e48d421b201077f0d8575a96d0b",
      labels: "abfd4766ee96f522bd6968af96268a4ac642d05a6a4d46a888783a3f3780a1a2",
    },
    calibration: {
      cases: 100,
      inputs: "b1648bb33d1f49c724a853a18217a373158badf1524c6cc6e21029432e5fb560",
      labels: "1106b99ae4dd1582e01ce84e61eae57cf5a0e3726cf077187495bd14380c5bc8",
    },
    sealed: {
      cases: 300,
      inputs: "468a1f9890e613f248c7e03a7dafa0c5b41e6e7053639055ad514b0f48474edc",
      labels: "c51f7a9ecb314263ae90a559bddd9daa3534db862dc0fa39b9f6335cd00c35a7",
    },
  },
} as const;

const mixed = {
  provenance: "synthetic-only",
  version: "B-mixed-670",
  seedDigest: "ac9dbd78e8da4b7a1b6469a763897124b40658c70644428cbf75b105e1b15d25",
  partitions: {
    dev: {
      cases: 200,
      inputs: "b6849a99bd5ab629cab7904e18309fcecd46893211ef694719e7ac7d3def32fb",
      labels: "1d2629c31947f87757762140a92893c9be7f5c9eaeafedf0cf3c86d8c0cfd44e",
    },
    calibration: {
      cases: 100,
      inputs: "8defcb5391405fdf487f5ebb1f7d83aeb671c7b902efeb2caabc6e6b0e0d1341",
      labels: "1140ec12c683cabe5bd9ad6cdf8288c3f005a5035a03a9151bdfcacece2e8716",
    },
    sealed: {
      cases: 300,
      inputs: "e2f69d86d29106bbd97a1251a42abe861b1d97093f8c88e3c661cf44533c4144",
      labels: "9737eb03dfaab1b5021519c317066b06929dd96b529de8c02b439ed756bd0356",
    },
  },
} as const;
const cross = {
  provenance: "synthetic-only",
  version: "B-cross-700",
  seedDigest: "c046f0967bc0c7bbc044b06229097a3082eeb90b43eb9ad174b2a9fac79aba97",
  partitions: {
    dev: {
      cases: 200,
      inputs: "0d6be6b816decf76f4f358eb5b7f3e912adfb70c7c026730fcd9ec352243b9b6",
      labels: "f8cb83fdee6ce1f4da987076d247ff2acf507aab7bc1efccef80b9ce5241515a",
    },
    calibration: {
      cases: 100,
      inputs: "c4df4d9d3a4208ef9cf41e94dbb2097b1a7f801ca061d271602614d9cca5790d",
      labels: "04b11326d003a8d94f2298443b8bfddf9e617a489aa5fd9abfefde705bcd69cf",
    },
    sealed: {
      cases: 300,
      inputs: "be49d3b7a008b4a9ddd0b2eac37a87c2c01e1aba9bd37bb892268ca27ccccec0",
      labels: "631fd06e2254f48923aa15a10b8a1f885a2e96c8371004cdd55474e9e449aea0",
    },
  },
} as const;
const shift = {
  provenance: "synthetic-only",
  version: "B-shift-742",
  seedDigest: "dc716baf5671d0a872189ab99b468e2ca9c7c18abf24a01a5b7b6a70da4cdd6b",
  partitions: {
    dev: {
      cases: 200,
      inputs: "008cd773a8cd87b39baa3efe73b98a444b648a646bf2e77630a4d33e36012eed",
      labels: "64fbca7d6b1fa480edef0a728ef085cb6130242566af8f30fb529de1c4abac34",
    },
    calibration: {
      cases: 100,
      inputs: "19f6dc944b8de5bd103982f6205d7c9772888feb3ab7a13386a85a201e7609bd",
      labels: "8c6a06bc7008505ffd8caff8bc12215f786d98221e23cb2d6aee3dd52fa0b175",
    },
    sealed: {
      cases: 300,
      inputs: "0ca88d75bb10c1d2f0b56a838ddc34b52402458229faeaec390dae83c9ee92e4",
      labels: "175a726cc4d544b2226828d28642fd715c1e5bb0581aea9ce279989b8467ba98",
    },
  },
} as const;
const interval = {
  provenance: "synthetic-only",
  version: "B-interval-826",
  seedDigest: "d6bb0f5f5f48781576c04311f64dca3aee92de342183309b822ede9afb0e7a93",
  partitions: {
    dev: {
      cases: 200,
      inputs: "393e1f52e9669279bbf2d25b81f90a9ca7e517b965004d1eddb08efe6b8692cb",
      labels: "f0a5f2841ee4f26f1759ccbb63e386864a624f7e40190f3e2b27f452610d944a",
    },
    calibration: {
      cases: 100,
      inputs: "b31478bf34f8da9d8ee1d03c286a8ae6ebbea418aa1a8d4ebc5af1eb1ac6cb22",
      labels: "c66f1c464f7b341e19ee8129db977f386243282b504886de57203390f812df6a",
    },
    sealed: {
      cases: 300,
      inputs: "fecf7fcc48573f9c262b233a3bd5a99bd16e60b8e4b3c81947b567f89273e22d",
      labels: "810260334ed9820caf94e03d91d55547072ad74be6f56bcb174192eda82c0da0",
    },
  },
} as const;
const signal = {
  provenance: "synthetic-only",
  version: "B-signal-840",
  seedDigest: "bbe765c4ad172cd61ea9f5f58e9882f807d723eed3814fc3505a42459acb4f23",
  partitions: {
    dev: {
      cases: 200,
      inputs: "d7a6aa18b2f6931919a962d757fe11ad4bf1d6ca0e92b1023bde6f9ff206e00a",
      labels: "f420530d66ab2d7c38dc74d5495eed8495c364346ea91cec79c3a44d0a055956",
    },
    calibration: {
      cases: 100,
      inputs: "c92c91587383a9a07e847343caba1882cf910dd75d250fb695593eb8661cc6b1",
      labels: "46850409a2fb0e30dfa0c1bafb72d581cbaaf570309df6ad56bae4dd34ab6bfb",
    },
    sealed: {
      cases: 300,
      inputs: "68e7733f403a622ee8137c9d838d030ddfc58882b4c11d0610649e724c1bad44",
      labels: "f90a4507b5f0dce1999498c56fff751a8098dbaddf2236d1d854bb6b7ae34c89",
    },
  },
} as const;
const releases = [original, transfer, mixed, cross, shift, interval, signal] as const;
function activeProtocol() {
  const version = process.env.MYMUSE_SEALED_PROTOCOL ?? original.version;
  const match = releases.find((s) => s.version === version);
  if (!match) throw new Error("Unregistered evaluation");
  return match;
}
export const manifest = activeProtocol();
