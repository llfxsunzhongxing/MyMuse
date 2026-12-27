import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";
import type { MuseApi } from "./api";
import { confirmedFeedback } from "./feedback-queue";
import { withDeadline } from "./fetch-retry";
import { notificationInbox } from "./notification-inbox";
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
  try {
    const token = await withDeadline(
      async () => (await Notifications.getExpoPushTokenAsync({ projectId })).data,
      25000,
    );
    if (!token) throw Error("missing push token");
    return token;
  } catch {
    throw Error("暂时无法注册推送。请确认 Google Play 服务能联网，再点一次「开启本机推送」。");
  }
}
export function listenPush(api: MuseApi, open: () => void, failed: () => void) {
  const inbox = notificationInbox({
    open,
    failed,
    latest: Notifications.getLastNotificationResponseAsync,
    clear: Notifications.clearLastNotificationResponseAsync,
    save: async (body) => {
      if (api.feedback) {
        api.feedback.enqueue(body);
        return;
      }
      if (!confirmedFeedback(body, await api.request("/api/personal/push", body)))
        throw Error("missing confirmation");
    },
  });
  const sub = Notifications.addNotificationResponseReceivedListener(inbox.receive);
  const active = AppState.addEventListener("change", (s) => {
    if (s === "active") void inbox.resume();
  });
  void inbox.resume();
  return () => {
    inbox.stop();
    sub.remove();
    active.remove();
  };
}
