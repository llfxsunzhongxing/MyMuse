import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Text, View } from "react-native";
import { previewPersonal } from "../../../packages/domain/src/personal-import";
import { Agenda } from "./agenda";
import { isNetworkFetchError } from "./fetch-retry";
import { MemoryLookup } from "./memory-lookup";
import { Button, Card, colors, ErrorNotice, Field, s } from "./ui";
import { useSyncRefresh } from "./use-sync-refresh";
import { useWorkspace } from "./workspace";

type Review = {
  revision: number;
  checked: number;
  candidates: {
    key: string;
    value: string;
    source: string;
    evidence: string;
    layer: "goal" | "profile";
  }[];
};
const title = (key: string) =>
  /^(承诺|偏好):[a-f0-9]{24}$/.test(key) ? (key.startsWith("承诺") ? "邮件承诺" : "邮件偏好") : key;
type Entry = {
  review?: { action: "incorrect" | "outdated" | "restore"; revision: number };
  evidence?: string;
  key: string;
  value: string;
  revision: number;
  layer: string;
  from: string;
  until?: string;
  status: string;
  source: string;
  known: string;
  due?: string;
  nextStep?: string;
  suspends?: string[];
  blocked: string[];
  depends: { key: string; revision: number }[];
};
type Compact = { mode: "lookup"; revision: number; canManage: boolean; indexed: boolean };
type State = {
  mode: "full";
  paged: boolean;
  next?: number;
  counts?: { active: number; done: number };
  agenda?: Entry[];
  quality?: {
    score: number | null;
    total: number;
    active: number;
    evidenced: number;
    helpful: number[];
    helpfulCount?: number;
    needsReview: number;
  };
  ledger?: {
    month: string;
    available: number;
    pending: number;
    unsubmitted: string[];
    remaining?: number;
  };
  revision: number;
  facts: Entry[];
  versions: Entry[];
};
type Hint = {
  semanticAvailable: boolean;
  semanticStatus: "off" | "unconfigured" | "empty" | "verified" | "unavailable";
  evidence: { key: string; observation: string; prior: string }[];
  uncertain: string[];
  fact: { key: string; value: string } | null;
  conflicts: string[];
  affected?: string[];
  related: string[];
  ranked: boolean;
  revision: number;
};
const time = (v: string) => new Date(v).toLocaleString("zh-CN", { hour12: false });
const row = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;
const labels: Record<string, string> = {
  active: "有效",
  retracted: "已撤回",
  done: "已完成",
  suspended: "暂停",
  disputed: "待确认",
};
// Keep only the active agenda in memory for this login, never the full personal history on disk.
const recentAgenda = new WeakMap<object, { at: number; facts: Entry[] }>();
export function PersonalPanel() {
  const { api, notify, open, workspace } = useWorkspace();
  const [state, set] = useState<State>();
  const [compact, setCompact] = useState<Compact>();
  const [manage, setManage] = useState(false);
  const [page, setPage] = useState<{ before: number; expected: number }>();
  const [shown, showMore] = useState(12);
  const [failure, loadFailure] = useState("");
  const [offline, setOffline] = useState(false);
  const loading = useRef<AbortController | null>(null);
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const [importing, toggle] = useState(false);
  const [raw, write] = useState("");
  const [items, list] = useState<{ key: string; value: string }[]>([]);
  const [pending, confirm] = useState<{ expected: number; revision: number }>();
  const [history, select] = useState("");
  const [review, setReview] = useState<Review>();
  const [draft, edit] = useState<{
    source?: string;
    evidence?: string;
    expected: number;
    key: string;
    value: string;
    layer: string;
    from: string;
    until: string;
    due: string;
    nextStep: string;
    suspends: string;
    depends: string;
  }>();
  const [hint, preview] = useState<Hint>();
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const load = useCallback(async () => {
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    try {
      const query = new URLSearchParams();
      if (manage) query.set("manage", "1");
      if (history) query.set("history", history);
      if (page) {
        query.set("before", String(page.before));
        query.set("expected", String(page.expected));
      }
      const data = await api.request<State | Compact>(
        "/api/personal/mobile" + (query.toString() ? "?" + query.toString() : ""),
        undefined,
        "GET",
        controller.signal,
      );
      if (controller.signal.aborted || controller !== loading.current) return;
      if (
        !Number.isSafeInteger(data?.revision) ||
        data.revision < 0 ||
        (data.mode !== "lookup" && data.mode !== "full") ||
        (data.mode === "lookup" &&
          (typeof data.canManage !== "boolean" || typeof data.indexed !== "boolean")) ||
        (data.mode === "full" &&
          (!Array.isArray(data.facts) ||
            !Array.isArray(data.versions) ||
            !Array.isArray(data.agenda ?? [])))
      )
        throw Error("无法核对日程，请检查电脑端版本后重新加载。");
      setOffline(false);
      loadFailure("");
      if (data.mode === "lookup") {
        recentAgenda.delete(api);
        set(undefined);
        setCompact(data);
        return;
      }
      if (api.feedback)
        recentAgenda.set(api, {
          at: Date.now(),
          facts: (data.agenda ?? data.facts).filter(
            (f) =>
              f.layer === "goal" &&
              f.status === "active" &&
              /^承诺:[a-f0-9]{24}$/.test(f.key) &&
              f.due,
          ),
        });
      setCompact(undefined);
      set(data);
    } catch (e) {
      if (controller.signal.aborted || controller !== loading.current) return;
      const code = (e as { status?: number })?.status;
      if (code === 409 && page) {
        setPage(undefined);
        select("");
        confirm(undefined);
        notify("记忆已更新，已返回最新一页");
        return;
      }
      const disconnected =
        isNetworkFetchError(e) || (e instanceof Error && e.name === "TimeoutError");
      setOffline(disconnected);
      if (!disconnected) recentAgenda.delete(api);
      set(undefined);
      setCompact(undefined);
      loadFailure(
        code === 404
          ? "请更新电脑端 MyMuse，再重新连接。"
          : disconnected
            ? "暂时连不上电脑。恢复 USB 连接后可重新加载。"
            : e instanceof Error
              ? e.message
              : "加载未完成。",
      );
    } finally {
      if (loading.current === controller) loading.current = null;
    }
  }, [api, history, manage, page, notify]);
  useEffect(() => {
    void load();
    return () => loading.current?.abort();
  }, [load, workspace.actions]);
  useSyncRefresh(load, (t) => t.startsWith("memory."));
  useEffect(() => {
    const id = setInterval(
      () => {
        if (
          !loading.current &&
          AppState.currentState !== "background" &&
          AppState.currentState !== "inactive"
        )
          void load();
      },
      offline ? 15000 : 60000,
    );
    return () => clearInterval(id);
  }, [load, offline]);
  function start(f?: Entry, layer = "fact") {
    if (!state) return;
    fail("");
    preview(undefined);
    edit({
      expected: state.revision,
      key: f?.key ?? "",
      value: f?.value ?? "",
      from: "",
      until: f?.until ?? "",
      suspends: f?.suspends?.join(", ") ?? "",
      layer: f?.layer ?? layer,
      due: f?.due ?? "",
      nextStep: f?.nextStep ?? "",
      depends: f?.depends.map((d) => d.key).join(", ") ?? "",
    });
  }
  async function run(job: () => Promise<void>) {
    working(true);
    fail("");
    try {
      await job();
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
      await load();
    } finally {
      working(false);
    }
  }
  async function checkDraft(semantic: boolean) {
    if (!draft || busy) return;
    await run(async () => {
      const h = await api.request<Hint>("/api/personal/suggest", {
        from: instant(draft.from),
        semantic,
        text: draft.key ? draft.key + "：" + draft.value : draft.value,
      });
      if (currentDraft.current !== draft) return;
      if (h.revision !== draft.expected) throw new Error("记录已变化，请重新打开。");
      preview(h);
      if (!draft.key && h.fact) edit({ ...draft, ...h.fact });
    });
  }
  function instant(value: string) {
    if (!value.trim()) return undefined;
    const d = new Date(
      /^\d{4}-\d\d-\d\d$/.test(value) ? value + "T00:00:00" : value.replace(" ", "T"),
    );
    const day = value.slice(0, 10);
    if (
      !/^\d{4}-\d\d-\d\d$/.test(day) ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day ||
      !Number.isFinite(d.getTime())
    )
      throw new Error("日期格式请使用 2026-12-01 或 2026-12-01 09:00");
    return d.toISOString();
  }
  function rate(f: Entry, action: "incorrect" | "outdated" | "helpful" | "restore") {
    if (!state || busy) return;
    void run(async () => {
      await api.request("/api/personal/review", {
        key: f.key,
        revision: f.revision,
        expected: state.revision,
        action,
        confirm: action === "restore" ? true : undefined,
      });
      confirm(undefined);
      await load();
      notify(
        action === "helpful"
          ? "已记录反馈"
          : action === "restore"
            ? "已恢复为新版本"
            : "已暂停使用，可修正或查看历史",
      );
    });
  }
  async function submit(status: string) {
    if (!draft) return;
    await run(async () => {
      if (draft.layer === "goal" && status === "active" && !draft.due.trim())
        throw new Error("请填写开始提醒时间。");
      await api.request("/api/personal", {
        ...draft,
        status,
        suspends: draft.suspends
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean),
        from: instant(draft.from),
        until: instant(draft.until),
        due: instant(draft.due),
        depends: draft.depends
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean),
      });
      setReview(undefined);
      edit(undefined);
      preview(undefined);
      await load();
      notify("已保存新版本");
    });
  }
  const visible = state?.facts.filter((f) => !["done", "retracted"].includes(f.status)) ?? [];
  const goals = visible.filter((f) => f.layer === "goal");
  const cached = recentAgenda.get(api);
  const fallback =
    offline && !state && cached && Date.now() - cached.at < 86400000 ? cached.facts : undefined;
  if (compact)
    return (
      <MemoryLookup
        key={compact.revision}
        compact
        exactOnly={!compact.indexed}
        manage={
          compact.canManage
            ? () => {
                setManage(true);
                setCompact(undefined);
                setPage(undefined);
              }
            : undefined
        }
      />
    );
  const personal = (
    <Card style={{ gap: 14 }}>
      <View style={[row, { alignItems: "center", justifyContent: "space-between" }]}>
        <Text style={s.heading}>个人状态</Text>
        <View style={row}>
          <Button small onPress={() => start(undefined, "goal")} disabled={!state || busy}>
            新建跟进
          </Button>
          <Button small primary onPress={() => start()} disabled={!state || busy}>
            记录变化
          </Button>
        </View>
      </View>
      <ErrorNotice error={error} />
      {state?.quality && state.quality.score !== null && (
        <View style={{ gap: 4 }}>
          <Text style={s.text}>
            记忆质量 {state.quality.score} / 100 · 待确认 {state.quality.needsReview} 条
          </Text>
          <Text style={s.small}>
            共 {state.quality.total} 条 · 可用 {state.quality.active}（60%） · 有原文{" "}
            {state.quality.evidenced}（20%） · 有帮助{" "}
            {state.quality.helpfulCount ?? state.quality.helpful.length}（20%）
          </Text>
          <Text style={s.small}>
            评分反映记录完整度。标错或标过期后，将暂停使用该条和依赖它的计划。
          </Text>
        </View>
      )}
      {!state ? (
        <Text style={s.muted}>正在读取个人状态…</Text>
      ) : (
        <Text style={s.muted}>
          {visible.length
            ? (state?.paged ? "本页" : "") +
              "跟进 " +
              goals.length +
              " 项 · 待核对 " +
              visible.filter((f) => f.blocked.length || f.status !== "active").length +
              " 项"
            : "在这里记录住址、报销额度或答应别人的事。每次修改都会保留生效时间和记录时间。"}
        </Text>
      )}
      {state?.ledger && (
        <View style={{ backgroundColor: colors.sky, padding: 14, borderRadius: 12, gap: 4 }}>
          <Text style={s.heading}>
            {state.ledger.month} · 交通报销可用 ¥{(state.ledger.available / 100).toFixed(2)}
          </Text>
          <Text style={s.text}>
            按已录入发票计算，待审批占用 ¥{(state.ledger.pending / 100).toFixed(2)}
          </Text>
          {!!state.ledger.unsubmitted.length && (
            <Text style={s.text}>
              未提交 {state.ledger.unsubmitted.join("、")}
              {state.ledger.remaining ? "，另有 " + state.ledger.remaining + " 条" : ""}
            </Text>
          )}
        </View>
      )}
      {!draft && !state?.paged && (
        <Button small disabled={!state || busy} onPress={() => toggle(!importing)}>
          {importing ? "关闭导入" : "从发票、日程或邮件导入"}
        </Button>
      )}
      {!draft && !importing && (
        <View style={{ gap: 8 }}>
          <Text style={s.small}>
            检查近 90 天最多 30
            封已发邮件。正文会经过配置的内容检查服务，确认后才保存承诺或重复出现的偏好。
          </Text>
          <Button
            small
            disabled={busy || !state}
            onPress={() =>
              void run(async () => {
                setReview(undefined);
                const result = await api.request<Review>("/api/personal/sent-review", {
                  confirm: true,
                });
                await load();
                setReview(result);
              })
            }
          >
            检查已发邮件
          </Button>
          {review && (
            <>
              <Text style={s.muted}>
                已检查 {review.checked} 封 · {review.candidates.length} 条待核对
                {review.revision !== state?.revision ? " · 记忆已变化，请重新检查" : ""}
              </Text>
              {review.candidates.map((item) => (
                <Card key={item.key} style={{ gap: 8 }}>
                  <Text style={s.small}>
                    {title(item.key)} · {item.source}
                  </Text>
                  <Text style={s.text}>{item.value}</Text>
                  <Button
                    small
                    disabled={busy || review.revision !== state?.revision}
                    onPress={() => {
                      start(undefined, item.layer);
                      edit((prev) =>
                        prev
                          ? {
                              ...prev,
                              key: item.key,
                              value: item.value,
                              source: item.source,
                              evidence: item.evidence,
                            }
                          : prev,
                      );
                    }}
                  >
                    {item.layer === "goal" ? "核对承诺" : "核对偏好"}
                  </Button>
                </Card>
              ))}
              <Button small onPress={() => setReview(undefined)}>
                收起结果
              </Button>
            </>
          )}
        </View>
      )}
      {importing && !draft && !state?.paged && (
        <View style={{ gap: 8 }}>
          <Field
            label="粘贴 CSV、ICS 或 EML（仅在本机预览）"
            multiline
            value={raw}
            onChangeText={(v) => {
              write(v);
              list([]);
            }}
            placeholder={"id,date,amount,status\nA01,2026-12-05,320,待审批"}
          />
          <Button
            small
            onPress={() => {
              try {
                list(previewPersonal(raw));
                fail("");
              } catch (e) {
                fail(String(e));
              }
            }}
          >
            预览并逐条核对
          </Button>
          {items.map((item) => (
            <View key={item.key} style={{ gap: 4 }}>
              <Text style={s.text}>
                {item.key} · {item.value}
              </Text>
              <Button
                small
                disabled={state?.facts.some((f) => f.key === item.key && f.value === item.value)}
                onPress={() => {
                  start(state?.facts.find((f) => f.key === item.key));
                  edit((prev) => (prev ? { ...prev, ...item } : prev));
                }}
              >
                {state?.facts.some((f) => f.key === item.key) ? "核对已有记录" : "核对新记录"}
              </Button>
            </View>
          ))}
        </View>
      )}
      {draft && (
        <View style={{ gap: 10 }}>
          {title(draft.key) !== draft.key ? (
            <Text style={s.muted}>
              {draft.source === "本人手动录入" ? "个人承诺" : title(draft.key)} ·{" "}
              {draft.source ?? "修正记录"}。请将相对时间改成具体日期。
            </Text>
          ) : (
            <Field
              label={draft.layer === "goal" ? "跟进主题" : "事实名称"}
              placeholder="例如 交通报销额度"
              value={draft.key}
              onChangeText={(key) => {
                edit({ ...draft, key });
                preview(undefined);
              }}
            />
          )}
          <Field
            label="当前内容"
            value={draft.value}
            onChangeText={(value) => {
              edit({ ...draft, value });
              preview(undefined);
            }}
          />
          <Button
            small
            disabled={busy || !draft.value.trim()}
            onPress={() => void checkDraft(false)}
          >
            检查关联与冲突
          </Button>
          {hint?.semanticAvailable &&
            hint.related.length > 0 &&
            hint.semanticStatus !== "verified" && (
              <View style={{ gap: 8 }}>
                <Text style={s.muted}>
                  可选语义复核会将本次输入及最多 8 条候选的名称、内容和下一步发给
                  DeepSeek。仅本次生效。
                </Text>
                <Button
                  small
                  disabled={busy || draft.expected !== state?.revision}
                  onPress={() => void checkDraft(true)}
                >
                  同意发送并复核一次
                </Button>
              </View>
            )}
          {hint?.semanticStatus === "unavailable" && (
            <Text accessibilityLiveRegion="polite" style={s.muted}>
              本次未取得可核对的模型结果，仅展示本地判断。
            </Text>
          )}
          {hint?.semanticStatus === "empty" && <Text style={s.muted}>暂无可复核的其他记录。</Text>}
          {hint?.evidence?.map((e) => (
            <View key={e.key} style={{ gap: 3 }}>
              <Text style={s.heading}>可能冲突 · {title(e.key)}</Text>
              <Text style={s.muted}>
                新情况「{e.observation}」与原记录「{e.prior}」
              </Text>
            </View>
          ))}
          {!!hint?.uncertain?.length && (
            <Text style={s.muted}>
              信息不足，暂不建议暂停 · {hint.uncertain.map(title).join("、")}
            </Text>
          )}
          {hint && (
            <Text accessibilityLiveRegion="polite" style={s.muted}>
              {hint.semanticStatus === "verified"
                ? "已核对模型引用"
                : hint.ranked
                  ? "本地排序与规则匹配"
                  : "本地规则匹配"}{" "}
              ·{" "}
              {hint.conflicts.length
                ? "请核对是否需要暂停 " + hint.conflicts.join("、")
                : "相关记录 " + (hint.related.join("、") || "暂无")}
            </Text>
          )}
          {!!hint?.affected?.length && (
            <Text accessibilityLiveRegion="polite" style={s.muted}>
              保存变更{hint.conflicts.length ? "并采纳建议" : ""}后，以下记录将连带暂停：
              {hint.affected.join("、")}。历史记录会保留。
            </Text>
          )}
          {!!hint?.conflicts.length && (
            <Button
              small
              onPress={() =>
                edit({
                  ...draft,
                  suspends: [
                    ...new Set([
                      ...draft.suspends
                        .split(/[,，]/)
                        .map((x) => x.trim())
                        .filter(Boolean),
                      ...hint.conflicts.filter((k) => k !== draft.key),
                    ]),
                  ].join(", "),
                })
              }
            >
              填入建议暂停的事项
            </Button>
          )}
          <Field
            label="生效期间暂停的事项（名称用逗号分隔）"
            value={draft.suspends}
            onChangeText={(suspends) => edit({ ...draft, suspends })}
          />
          {draft.layer === "goal" && (
            <>
              <Field
                label="下一步"
                value={draft.nextStep}
                onChangeText={(nextStep) => edit({ ...draft, nextStep })}
              />
              <Field
                label="开始提醒时间"
                placeholder="2026-12-18 09:00"
                value={draft.due}
                onChangeText={(due) => edit({ ...draft, due })}
              />
            </>
          )}
          <Field
            label="生效时间（留空为现在）"
            placeholder="2026-12-01"
            value={draft.from}
            onChangeText={(from) => {
              edit({ ...draft, from });
              preview(undefined);
            }}
          />
          <Field
            label="失效时间（留空为长期）"
            value={draft.until}
            onChangeText={(until) => edit({ ...draft, until })}
          />
          <Field
            label="依赖的事实名称（逗号分隔）"
            value={draft.depends}
            onChangeText={(depends) => edit({ ...draft, depends })}
          />
          {state?.revision !== draft.expected && (
            <Text style={s.muted}>其他记录已更新，请取消后重新打开。</Text>
          )}
          <View style={row}>
            <Button
              small
              primary
              busy={busy}
              disabled={
                !draft.key.trim() || !draft.value.trim() || draft.expected !== state?.revision
              }
              onPress={() => void submit("active")}
            >
              确认保存
            </Button>
            {state?.facts.some((f) => f.key === draft.key) && (
              <>
                <Button small disabled={busy} onPress={() => void submit("suspended")}>
                  暂停
                </Button>
                <Button
                  small
                  disabled={busy}
                  onPress={() => void submit(draft.layer === "goal" ? "done" : "retracted")}
                >
                  {draft.layer === "goal" ? "标为完成" : "撤回"}
                </Button>
              </>
            )}
            <Button small disabled={busy} onPress={() => edit(undefined)}>
              取消
            </Button>
          </View>
        </View>
      )}
      {state?.facts.slice(0, state.paged ? undefined : shown).map((f) => (
        <View
          key={f.key}
          style={{ borderTopWidth: 1, borderColor: colors.line, paddingTop: 12, gap: 6 }}
        >
          <Text style={s.heading}>
            {f.source === "本人手动录入" ? "个人承诺" : title(f.key)} ·{" "}
            {f.blocked.length ? "需重新核对" : labels[f.status]}
          </Text>
          <Text style={s.text}>{f.value}</Text>
          {f.due && (
            <Text style={s.muted}>
              跟进 {time(f.due)}
              {f.nextStep ? " · " + f.nextStep : ""}
            </Text>
          )}
          {!!f.blocked.length && (
            <Text style={{ color: colors.danger }}>请重新核对 {f.blocked.join("、")}</Text>
          )}
          <Text style={s.small}>
            {f.source} · {time(f.from)} 起{f.until ? "至 " + time(f.until) : ""}
          </Text>
          <View style={row}>
            {f.layer === "goal" && f.status === "active" && !f.blocked.length && (
              <Button
                small
                disabled={busy}
                onPress={() =>
                  open({
                    type: "email",
                    goal: { key: f.key, revision: f.revision, value: f.value },
                  })
                }
              >
                写邮件
              </Button>
            )}
            <Button small disabled={busy} onPress={() => start(f)}>
              修正
            </Button>
            <Button
              small
              onPress={() => {
                confirm(undefined);
                select(history === f.key ? "" : f.key);
              }}
            >
              {history === f.key ? "收起历史" : "查看历史"}
            </Button>
          </View>
          {f.status === "active" && !f.blocked.length && (
            <View style={row}>
              <Button
                small
                disabled={busy || state.quality?.helpful.includes(f.revision)}
                onPress={() => rate(f, "helpful")}
              >
                {state.quality?.helpful.includes(f.revision) ? "已标有帮助" : "有帮助"}
              </Button>
              {!f.suspends?.length && (
                <>
                  <Button small disabled={busy} onPress={() => rate(f, "incorrect")}>
                    记错了
                  </Button>
                  <Button small disabled={busy} onPress={() => rate(f, "outdated")}>
                    已过期
                  </Button>
                </>
              )}
            </View>
          )}
          {f.review && (
            <Text style={s.small}>
              {f.review.action === "restore"
                ? "已恢复自"
                : f.review.action === "incorrect"
                  ? "已标错"
                  : "已标过期"}{" "}
              v{f.review.revision}
            </Text>
          )}
          {history === f.key &&
            state.versions
              .filter((v) => v.key === f.key)
              .map((v) => (
                <View
                  key={v.revision}
                  style={{
                    paddingLeft: 12,
                    borderLeftWidth: 2,
                    borderColor: colors.blueDark,
                    gap: 3,
                  }}
                >
                  <Text style={s.text}>
                    {v.value} · {v.revision === f.revision ? "当前版本" : "历史版本"} · v
                    {v.revision} · {labels[v.status]}
                  </Text>
                  <Text style={s.small}>
                    {v.source} · 生效于 {time(v.from)} · 记录于 {time(v.known)}
                  </Text>
                  {v.revision < f.revision &&
                    v.status === "active" &&
                    !v.suspends?.length &&
                    !f.suspends?.length &&
                    f.layer !== "goal" &&
                    v.layer !== "goal" &&
                    (!v.until || Date.parse(v.until) > Date.now()) &&
                    (pending?.revision === v.revision && pending.expected === state.revision ? (
                      <View style={{ gap: 6 }}>
                        <Text style={s.text}>
                          {f.value === v.value
                            ? "重新启用此版本"
                            : "将“" + f.value + "”改为“" + v.value + "”"}
                          。保留历史，关联计划需重新核对。
                        </Text>
                        <View style={row}>
                          <Button small primary disabled={busy} onPress={() => rate(v, "restore")}>
                            确认恢复
                          </Button>
                          <Button small onPress={() => confirm(undefined)}>
                            取消恢复
                          </Button>
                        </View>
                      </View>
                    ) : (
                      <View style={row}>
                        <Button
                          small
                          disabled={busy}
                          onPress={() =>
                            confirm({ revision: v.revision, expected: state.revision })
                          }
                        >
                          恢复此版本
                        </Button>
                      </View>
                    ))}
                  {v.evidence && (
                    <Text selectable style={s.small}>
                      {v.evidence}
                    </Text>
                  )}
                </View>
              ))}
        </View>
      ))}
      {state && !state.paged && shown < state.facts.length && (
        <Button onPress={() => showMore((n) => n + 12)}>
          再显示 {Math.min(state.facts.length - shown, 12)} 条
        </Button>
      )}
      {state?.paged && (
        <View style={row}>
          {page && (
            <Button
              disabled={busy || !!draft}
              onPress={() => {
                select("");
                confirm(undefined);
                setPage(undefined);
              }}
            >
              返回最新记录
            </Button>
          )}
          {state.next && (
            <Button
              disabled={busy || !!draft}
              onPress={() => {
                select("");
                confirm(undefined);
                setPage({ before: state.next!, expected: state.revision });
              }}
            >
              查看更早记录
            </Button>
          )}
        </View>
      )}
    </Card>
  );
  return (
    <>
      {failure ? (
        <Card style={{ gap: 8, marginBottom: 12 }}>
          <ErrorNotice error={failure} />
          <Button onPress={() => void load()}>重新加载</Button>
        </Card>
      ) : null}
      {fallback && <Text style={s.muted}>上次加载的日程 · 电脑连通后再核对排期</Text>}
      {(state || fallback) && (
        <Agenda
          facts={state?.agenda ?? state?.facts ?? fallback ?? []}
          counts={state?.counts}
          offline={offline}
          reload={load}
        />
      )}
      {state && <MemoryLookup key={state.revision} compact={false} exactOnly={false} />}
      {state || !failure ? personal : null}
      {manage && (
        <Button
          onPress={() => {
            setManage(false);
            set(undefined);
            confirm(undefined);
            setReview(undefined);
            setPage(undefined);
            select("");
            edit(undefined);
          }}
        >
          返回按需查阅
        </Button>
      )}
    </>
  );
}
