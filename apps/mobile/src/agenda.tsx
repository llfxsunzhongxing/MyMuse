import { Bell, CalendarClock, Check, ChevronRight } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, useWindowDimensions, View } from "react-native";
import { confirmedPlan, type Plan, targetCurrent } from "./agenda-plan";
import { getPhoneToken, nativePush } from "./phone-push";
import { Button, Card, colors, ErrorNotice, Field, s } from "./ui";
import { useWorkspace } from "./workspace";

type Fact = {
  layer: string;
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
  pending?: number;
};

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
export function Agenda({
  facts,
  reload,
  offline = false,
  counts,
}: {
  facts: Fact[];
  reload: () => Promise<void>;
  offline?: boolean;
  counts?: { active: number; done: number };
}) {
  const { api, notify } = useWorkspace();
  const { width, fontScale } = useWindowDimensions();
  const split = width < 370 || fontScale > 1.12;
  const [value, write] = useState(""),
    [days, horizon] = useState(7),
    [target, select] = useState<Fact>(),
    [preview, show] = useState<{ plan: Plan; body: object }>(),
    [busy, lock] = useState(false),
    [error, fail] = useState(""),
    [stats, setStats] = useState<Stats>(),
    [finish, ask] = useState<string>(),
    [details, expand] = useState(false);
  const [limit, more] = useState(5);
  const [checking, check] = useState(false);
  const [statsError, statsFailure] = useState(false);
  const [disable, chooseDevice] = useState("");
  const inFlight = useRef(false);
  const statsSeq = useRef(0);
  const [waiting, pending] = useState(() => api.feedback?.snapshot() ?? []);
  useEffect(() => {
    const q = api.feedback;
    if (!q) return;
    let previous = q.snapshot();
    pending(previous);
    return q.subscribe(() => {
      const next = q.snapshot();
      pending(next);
      if (next.length < previous.length) void reload();
      previous = next;
    });
  }, [api, reload]);
  const all = facts.filter((f) => f.layer === "goal" && /^承诺:[a-f0-9]{24}$/.test(f.key) && f.due);
  const active = all
    .filter((f) => f.status === "active")
    .sort((a, b) => Date.parse(a.due ?? "") - Date.parse(b.due ?? ""));
  const done = facts.filter(
    (f) =>
      f.layer === "goal" &&
      /^承诺:[a-f0-9]{24}$/.test(f.key) &&
      f.status === "done" &&
      Date.parse(f.from) >= Date.now() - 30 * 86400000,
  );
  const refresh = useCallback(async () => {
    const n = ++statsSeq.current;
    try {
      const res = await api.request<Stats>(push);
      if (n === statsSeq.current) {
        setStats(res);
        statsFailure(false);
      }
    } catch (e) {
      if (n === statsSeq.current) {
        statsFailure(true);
        setStats(undefined);
      }
      throw e;
    }
  }, [api]);
  useEffect(() => {
    if (details && !offline) void refresh().catch(() => {});
    return () => {
      statsSeq.current++;
    };
  }, [details, offline, refresh, facts]);
  useEffect(() => {
    if (checking && preview && confirmedPlan(preview.plan, facts, target)) {
      if (!target) write("");
      show(undefined);
      select(undefined);
      check(false);
      fail("");
      notify("已核对日程，原安排已保存");
    } else if (target && !offline && !busy && !targetCurrent(target, facts)) {
      show(undefined);
      select(undefined);
      check(false);
      fail("这条任务已更新，旧的改期预览已取消，请核对最新日程。");
    }
  }, [checking, preview, facts, target, offline, notify, busy]);
  async function run(job: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    lock(true);
    fail("");
    try {
      await job();
    } catch (e) {
      fail(e instanceof Error ? e.message : "请求未完成，请重试");
    } finally {
      lock(false);
      inFlight.current = false;
    }
  }
  function cancel() {
    check(false);
    select(undefined);
    show(undefined);
    fail("");
    ask(undefined);
  }
  function plan(f?: Fact) {
    if (inFlight.current || offline || checking) return;
    show(undefined);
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
        <Text accessibilityRole="header" style={s.heading}>
          我的日程
        </Text>
        <Text style={s.muted}>{counts?.active ?? active.length} 项待办</Text>
      </View>
      {waiting.length > 0 && (
        <Text accessibilityLiveRegion="polite" style={s.muted}>
          {waiting.length} 条反馈待同步。连接电脑并保持应用在前台，确认同步前仍可能收到提醒。
        </Text>
      )}
      {nativePush && !api.feedback && (
        <Text style={s.muted}>本机安全存储不可用，完成操作需要保持连接。</Text>
      )}
      {!target && (
        <Field
          label="要跟进什么？"
          placeholder="例如，整理出差报销清单"
          value={value}
          editable={!busy && !checking}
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
            style={{
              flexGrow: 1,
              flexBasis: split ? "46%" : "21%",
              paddingHorizontal: 4,
              minHeight: 48,
            }}
            small
            disabled={busy || checking || offline}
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
          <Text style={s.muted}>
            {checking
              ? "未收到确认，先核对这次安排。不会自动重复排期。"
              : "北京时间 · 确认时会再次核对日历，仅在 MyMuse 提醒。"}
          </Text>
          <View style={row}>
            {checking && (
              <Button primary disabled={busy} onPress={() => void run(reload)}>
                核对日程
              </Button>
            )}
            <Button
              primary={!checking}
              disabled={busy || offline}
              onPress={() =>
                void run(async () => {
                  try {
                    const saved = await api.request<{ key: string; revision: number }>(path, {
                      ...preview.body,
                      confirm: preview.plan.version,
                    });
                    if (
                      saved.key !== preview.plan.slot.id ||
                      !Number.isSafeInteger(saved.revision) ||
                      saved.revision <= (target?.revision ?? 0)
                    )
                      throw Error("尚未核对安排");
                  } catch (e) {
                    const code = (e as { status?: number })?.status;
                    if (!code || code >= 500 || code === 408) {
                      check(true);
                      await reload();
                      return;
                    }
                    show(undefined);
                    check(false);
                    await reload();
                    throw e;
                  }
                  if (!target) write("");
                  cancel();
                  await reload();
                  notify(target ? "已更新排期" : "已加入日程");
                })
              }
            >
              {checking ? "重试原确认" : target ? "确认改期" : "确认安排"}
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
            disabled={offline || (!target && value.trim().length < 2)}
            onPress={() => plan(target)}
          >
            查看可用时间
          </Button>
          {target && <Button onPress={cancel}>取消改期</Button>}
        </View>
      )}
      <ErrorNotice error={error} />
      {active.slice(0, limit).map((f) => (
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
                      disabled={busy || checking}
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
                          const response = await api.request<{ done: boolean }>(path, {
                            action: "done",
                            key: f.key,
                            revision: f.revision,
                            confirm: true,
                          });
                          if (response?.done !== true) {
                            await reload();
                            throw Error("尚未收到完成确认，请核对日程。");
                          }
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
                      disabled={busy || checking}
                      onPress={() => ask(`${f.key}/${f.revision}`)}
                    >
                      已完成
                    </Button>
                    <Button small disabled={busy || checking || offline} onPress={() => plan(f)}>
                      重新排期
                    </Button>
                  </>
                )}
              </View>
            )
          )}
        </View>
      ))}
      {active.length > limit && <Button onPress={() => more((n) => n + 10)}>查看更多待办</Button>}
      {(counts?.active ?? 0) > active.length && (
        <Text style={s.muted}>显示时间最近的 {active.length} 项，其余待办可在记忆管理中查看。</Text>
      )}
      <View style={{ borderTopWidth: 1, borderColor: colors.line, paddingTop: 10, gap: 8 }}>
        <View style={row}>
          <Bell size={17} color={colors.blueDark} />
          <Text style={s.muted}>近 30 天完成 {counts?.done ?? done.length} 项</Text>
          <Button
            small
            onPress={() => {
              chooseDevice("");
              expand(!details);
            }}
          >
            {details ? "收起" : "提醒与记录"}
          </Button>
        </View>
        {details && (
          <>
            <Text style={s.muted}>
              {nativePush ? "开启后仅推送通用提醒，任务内容留在应用内。" : "网页版仅显示站内提醒。"}
            </Text>
            {offline ? (
              <Text style={s.muted}>连接恢复后再核对推送记录。</Text>
            ) : statsError ? (
              <Text style={s.muted}>记录未能载入，请刷新重试。</Text>
            ) : !stats ? (
              <Text style={s.muted}>正在读取提醒记录…</Text>
            ) : null}
            {!offline && stats && (
              <Text style={s.muted}>
                近 30 天操作 {stats.activeDays} 天 · 排期及改期 {stats.scheduled} 次 · 完成{" "}
                {stats.completed} 次{"\n"}已绑定 {stats.devices.length} 台 · 尝试推送{" "}
                {stats.attempts} 次，平台接收 {stats.accepted} 次，点开 {stats.opened}{" "}
                次，待回执或重试 {stats.pending ?? 0} 次，失败或未确认 {stats.failed} 次
              </Text>
            )}
            <View style={row}>
              {nativePush && (
                <Button
                  disabled={busy || offline || !stats}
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
            {!offline &&
              stats?.devices.map((id) => (
                <View key={id} style={row}>
                  {disable === id ? (
                    <>
                      <Button
                        danger
                        disabled={busy}
                        onPress={() =>
                          void run(async () => {
                            await api.request(push, { action: "disable", device: id });
                            chooseDevice("");
                            await refresh();
                            notify("已停用该设备的推送");
                          })
                        }
                      >
                        确认停用 {id.slice(-6)}
                      </Button>
                      <Button disabled={busy} onPress={() => chooseDevice("")}>
                        取消
                      </Button>
                    </>
                  ) : (
                    <Button disabled={busy} onPress={() => chooseDevice(id)}>
                      停用设备 {id.slice(-6)}
                    </Button>
                  )}
                </View>
              ))}
            {(counts?.done ?? 0) > done.length && (
              <Text style={s.muted}>仅显示最近 {done.length} 项完成记录</Text>
            )}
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
