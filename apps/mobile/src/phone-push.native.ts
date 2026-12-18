import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import type { MuseApi } from "./api";
export const nativePush = true;
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});
export async function getPhoneToken() {
  const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  if (!projectId) throw Error("此安装包未配置 EAS 项目，请使用已启用推送的真机版本。");
  if (Platform.OS === "android")
    await Notifications.setNotificationChannelAsync("commitments", {
      name: "任务提醒",
      importance: Notifications.AndroidImportance.HIGH,
    });
  const state = await Notifications.requestPermissionsAsync();
  if (!state.granted) throw Error("通知权限已关闭，请到系统设置允许 MyMuse 发送通知。");
  return (await Notifications.getExpoPushTokenAsync({ projectId })).data;
}
export function listenPush(api: MuseApi, open: () => void) {
  const seen = new Set<string>();
  const receive = async (response: Notifications.NotificationResponse | null) => {
    const payload = response?.notification.request.content.data;
    if (
      typeof payload?.id !== "string" ||
      typeof payload.proof !== "string" ||
      seen.has(payload.id)
    )
      return;
    if (!/^[a-f0-9]{64}$/.test(payload.id) || !/^[a-f0-9-]{36}$/i.test(payload.proof)) return;
    seen.add(payload.id);
    open();
    try {
      if (api.feedback)
        api.feedback.enqueue({ action: "opened", id: payload.id, proof: payload.proof });
      else
        await api.request("/api/personal/push", {
          action: "opened",
          id: payload.id,
          proof: payload.proof,
        });
      if (
        (await Notifications.getLastNotificationResponseAsync())?.notification.request
          .identifier === response?.notification.request.identifier
      )
        await Notifications.clearLastNotificationResponseAsync();
    } catch {
      seen.delete(payload.id);
    }
  };
  const sub = Notifications.addNotificationResponseReceivedListener(receive);
  void Notifications.getLastNotificationResponseAsync()
    .then(receive)
    .catch(() => {});
  return () => sub.remove();
}
