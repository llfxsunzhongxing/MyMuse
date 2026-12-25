export const manifest = {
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
