import { Bell, CalendarClock, Check, ChevronRight } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { getPhoneToken, nativePush } from "./phone-push";
import { Button, Card, colors, ErrorNotice, Field, s } from "./ui";
import { useWorkspace } from "./workspace";

type Fact = {
  key: string;
  revision: number;
  value: string;
  status: string;
  due?: string;
  blocked: string[];
  source: string;
  from: string;
};
type Stats = {
  enabled: boolean;
  devices: string[];
  activeDays: number;
  scheduled: number;
  completed: number;
  attempts: number;
  accepted: number;
  opened: number;
  failed: number;
};
type Plan = { version: string; slot: { start: string; end: string }; value: string };
const path = "/api/personal/commitment",
  push = "/api/personal/push";
const row = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 9 } as const;
const date = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
const clock = (v: string) => new Date(Date.parse(v) + 8 * 3600000).toISOString().slice(11, 16);
const stamp = (v: string) => date(Date.parse(v)).slice(5).replace("-", "月") + "日 " + clock(v);
function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  return Array.from(
    b,
    (n, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0"),
  ).join("");
}
export function Agenda({ facts, reload }: { facts: Fact[]; reload: () => Promise<void> }) {
  const { api, notify } = useWorkspace();
  const [value, write] = useState(""),
    [days, horizon] = useState(7),
    [target, select] = useState<Fact>(),
    [preview, show] = useState<{ plan: Plan; body: object }>(),
    [busy, lock] = useState(false),
    [error, fail] = useState(""),
    [stats, setStats] = useState<Stats>(),
    [finish, ask] = useState<string>(),
    [details, expand] = useState(false);
  const [waiting, pending] = useState(() => api.feedback?.snapshot() ?? []);
  useEffect(() => {
    const q = api.feedback;
    if (!q) return;
    pending(q.snapshot());
    return q.subscribe(() => {
      pending(q.snapshot());
      if (!q.snapshot().length) void reload();
    });
  }, [api, reload]);
  const all = facts.filter((f) => f.key.startsWith("承诺:") && f.due);
  const active = all
    .filter((f) => f.status === "active")
    .sort((a, b) => Date.parse(a.due ?? "") - Date.parse(b.due ?? ""));
  const done = facts.filter(
    (f) =>
      f.key.startsWith("承诺:") &&
      f.status === "done" &&
      Date.parse(f.from) >= Date.now() - 30 * 86400000,
  );
  const refresh = () => api.request<Stats>(push).then(setStats);
  useEffect(() => {
    void api
      .request<Stats>(push)
      .then(setStats)
      .catch(() => {});
  }, [api, facts]);
  async function run(job: () => Promise<void>) {
    lock(true);
    fail("");
    try {
      await job();
    } catch (e) {
      fail(e instanceof Error ? e.message : "请求未完成，请重试");
      show(undefined);
    } finally {
      lock(false);
    }
  }
  function cancel() {
    select(undefined);
    show(undefined);
    fail("");
    ask(undefined);
  }
  function plan(f?: Fact) {
    select(f);
    ask(undefined);
    void run(async () => {
      const through = date(Date.now() + days * 86400000);
      const body = f
        ? { action: "reschedule", through, key: f.key, revision: f.revision }
        : { action: "manual", through, requestId: uuid(), value: value.trim() };
      show({ body, plan: await api.request<Plan>(path, body) });
    });
  }
  return (
    <Card style={{ gap: 12, marginBottom: 12 }}>
      <View style={row}>
        <CalendarClock size={21} color={colors.blueDark} />
        <Text style={s.heading}>我的日程</Text>
        <Text style={s.muted}>{active.length} 项待办</Text>
      </View>
      {waiting.length > 0 && (
        <Text accessibilityLiveRegion="polite" style={s.muted}>
          {waiting.length} 条反馈待同步。连接电脑并保持应用在前台，确认同步前仍可能收到提醒。
        </Text>
      )}
      {!target && (
        <Field
          label="要跟进什么？"
          placeholder="例如，整理出差报销清单"
          value={value}
          editable={!busy}
          maxLength={600}
          onChangeText={(v) => {
            cancel();
            write(v);
          }}
        />
      )}
      {target && <Text style={s.text}>改期 · {target.value}</Text>}
      <Text style={s.muted}>查找空档 · 每项 30 分钟</Text>
      <View style={{ ...row, gap: 6 }}>
        {[1, 3, 7, 14].map((d) => (
          <Button
            key={d}
            style={{ flexGrow: 1, paddingHorizontal: 7, minHeight: 44 }}
            small
            disabled={busy}
            primary={days === d}
            onPress={() => {
              horizon(d);
              show(undefined);
            }}
          >
            {d === 1 ? "到明天" : d + " 天内"}
          </Button>
        ))}
      </View>
      {preview ? (
        <View style={{ backgroundColor: colors.sky, padding: 14, borderRadius: 12, gap: 8 }}>
          <Text style={s.heading}>
            {stamp(preview.plan.slot.start)} – {clock(preview.plan.slot.end)}
          </Text>
          <Text style={s.text}>{preview.plan.value}</Text>
          <Text style={s.muted}>北京时间 · 确认时会再次核对日历，仅在 MyMuse 提醒。</Text>
          <View style={row}>
            <Button
              primary
              disabled={busy}
              onPress={() =>
                void run(async () => {
                  await api.request(path, { ...preview.body, confirm: preview.plan.version });
                  if (!target) write("");
                  cancel();
                  await reload();
                  notify("已加入日程");
                })
              }
            >
              {target ? "确认改期" : "确认安排"}
            </Button>
            <Button disabled={busy} onPress={cancel}>
              取消
            </Button>
          </View>
        </View>
      ) : (
        <View style={row}>
          <Button
            primary
            busy={busy}
            icon={ChevronRight}
            disabled={!target && value.trim().length < 2}
            onPress={() => plan(target)}
          >
            查看可用时间
          </Button>
          {target && <Button onPress={cancel}>取消改期</Button>}
        </View>
      )}
      <ErrorNotice error={error} />
      {active.map((f) => (
        <View
          key={f.key}
          style={{ borderTopWidth: 1, borderColor: colors.line, paddingTop: 12, gap: 7 }}
        >
          <Text style={s.heading}>{f.value}</Text>
          <Text style={s.muted}>
            {stamp(f.due ?? "")} · 北京时间
            {f.blocked.length
              ? " · 需核对记忆"
              : Date.parse(f.due ?? "") <= Date.now()
                ? " · 已到期"
                : ""}
          </Text>
          {waiting.some(
            ({ body }) =>
              body.action === "done" && body.key === f.key && body.revision === f.revision,
          ) ? (
            <Text style={s.text}>已在本机记录完成 · 待同步</Text>
          ) : (
            !f.blocked.length && (
              <View style={row}>
                {finish === `${f.key}/${f.revision}` ? (
                  <>
                    <Button
                      disabled={busy}
                      primary
                      onPress={() =>
                        void run(async () => {
                          if (api.feedback) {
                            api.feedback.enqueue({
                              action: "done",
                              key: f.key,
                              revision: f.revision,
                              confirm: true,
                            });
                            cancel();
                            return;
                          }
                          await api.request(path, {
                            action: "done",
                            key: f.key,
                            revision: f.revision,
                            confirm: true,
                          });
                          cancel();
                          await reload();
                          notify("已完成，后续提醒已停止");
                        })
                      }
                    >
                      确认完成
                    </Button>
                    <Button disabled={busy} onPress={() => ask(undefined)}>
                      取消
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      small
                      icon={Check}
                      disabled={busy}
                      onPress={() => ask(`${f.key}/${f.revision}`)}
                    >
                      已完成
                    </Button>
                    <Button small disabled={busy} onPress={() => plan(f)}>
                      重新排期
                    </Button>
                  </>
                )}
              </View>
            )
          )}
        </View>
      ))}
      <View style={{ borderTopWidth: 1, borderColor: colors.line, paddingTop: 10, gap: 8 }}>
        <View style={row}>
          <Bell size={17} color={colors.blueDark} />
          <Text style={s.muted}>近 30 天完成 {done.length} 项</Text>
          <Button small onPress={() => expand(!details)}>
            {details ? "收起" : "提醒与记录"}
          </Button>
        </View>
        {details && (
          <>
            <Text style={s.muted}>
              {nativePush ? "开启后仅推送通用提醒，任务内容留在应用内。" : "网页版仅显示站内提醒。"}
            </Text>
            {stats && (
              <Text style={s.muted}>
                近 30 天操作 {stats.activeDays} 天 · 排期及改期 {stats.scheduled} 次 · 完成{" "}
                {stats.completed} 次{"\n"}已绑定 {stats.devices.length} 台 · 尝试推送{" "}
                {stats.attempts} 次，平台接收 {stats.accepted} 次，点开 {stats.opened}{" "}
                次，失败或未确认 {stats.failed} 次
              </Text>
            )}
            <View style={row}>
              {nativePush && (
                <Button
                  disabled={busy}
                  onPress={() =>
                    void run(async () => {
                      if (!stats?.enabled) throw Error("服务端推送未启用，请检查配置。");
                      const token = await getPhoneToken();
                      const res = await api.request<{ device: string }>(push, {
                        action: "enable",
                        token,
                      });
                      await refresh();
                      notify("本机已注册 · " + res.device.slice(-6));
                    })
                  }
                >
                  开启本机推送
                </Button>
              )}
              <Button
                disabled={busy}
                onPress={() =>
                  void run(async () => {
                    await refresh();
                    await reload();
                  })
                }
              >
                刷新记录
              </Button>
            </View>
            {stats?.devices.map((id) => (
              <Button
                key={id}
                disabled={busy}
                onPress={() =>
                  void run(async () => {
                    await api.request(push, { action: "disable", device: id });
                    await refresh();
                  })
                }
              >
                停用设备 {id.slice(-6)}
              </Button>
            ))}
            {done.map((f) => (
              <View key={f.key} style={{ gap: 2 }}>
                <Text style={s.text}>✓ {f.value}</Text>
                <Text style={s.muted}>{stamp(f.from)} 完成</Text>
              </View>
            ))}
          </>
        )}
      </View>
    </Card>
  );
}
