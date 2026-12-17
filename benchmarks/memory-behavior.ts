import { replayMemory } from "./memory-replay.ts";

process.env.MYMUSE_EMBEDDED_DB = "true";
const result = await replayMemory();
console.log(JSON.stringify(result, null, 2));
if (!result.passed) process.exitCode = 1;
