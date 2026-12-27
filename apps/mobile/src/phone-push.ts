export const nativePush = false;
export async function getPhoneToken(): Promise<string> {
  throw Error("仅限原生客户端");
}
export function listenPush(_api: unknown, _open: () => void, _failed: () => void) {
  return () => {};
}
