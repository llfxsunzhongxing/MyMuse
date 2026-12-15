import { AppError } from "../errors.ts";
import type { PlatformService } from "../platform.ts";

export async function requireAutonomousEgress(
  platform: PlatformService | undefined,
  owner: string,
) {
  if ((await platform?.autonomy(owner))?.egressRevoked)
    throw new AppError("自主外网权限已暂停，请在安全页由人工恢复。", 403);
}

export function classifyExternalText(
  platform: PlatformService | undefined,
  owner: string,
  source: string,
  parts: readonly string[],
  traceId: string,
) {
  return platform?.inspectContent(
    owner,
    { source, text: parts.join("\n").slice(0, 20000) },
    traceId,
  );
}
