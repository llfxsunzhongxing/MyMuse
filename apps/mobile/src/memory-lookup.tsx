import { ChevronRight, Search } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Pressable, Text, TextInput, View } from "react-native";
import { Button, Card, colors, ErrorNotice, s } from "./ui";
import { useWorkspace } from "./workspace";

type Choice = { key: string; revision: number; day: string };
type Result = { reply: string; choices: Choice[] };

// Search text, answers and choices stay in this view. Nothing is written to
// the conversation history, the notification queue or persistent storage.
export function MemoryLookup({
  compact,
  exactOnly,
  manage,
}: {
  compact: boolean;
  exactOnly: boolean;
  manage?: () => void;
}) {
  const { api } = useWorkspace();
  const [text, write] = useState("");
  const [result, display] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const pending = useRef<AbortController | null>(null);
  const invalidate = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    display(undefined);
    fail("");
    setBusy(false);
  }, []);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") invalidate();
    });
    return () => {
      sub.remove();
      pending.current?.abort();
      pending.current = null;
    };
  }, [invalidate]);
  // PersonalPanel reloads the authoritative state on sync. Its revision key
  // invalidates old results. A late event for that same version must not
  // cancel a newer query that the user has already typed.
  async function lookup(choice?: Choice) {
    const term = text.trim();
    if (!term || busy) return;
    pending.current?.abort();
    const ctrl = new AbortController();
    pending.current = ctrl;
    setBusy(true);
    fail("");
    display(undefined);
    try {
      const answer = await api.request<Result>(
        "/api/personal/read",
        choice ? { key: choice.key, revision: choice.revision } : { text: term },
        "POST",
        ctrl.signal,
      );
      if (ctrl.signal.aborted || ctrl !== pending.current) return;
      if (
        typeof answer?.reply !== "string" ||
        !answer.reply.trim() ||
        !Array.isArray(answer.choices) ||
        answer.choices.length > 5 ||
        answer.choices.some(
          (c) =>
            typeof c?.key !== "string" ||
            !c.key.trim() ||
            c.key.length > 80 ||
            !Number.isSafeInteger(c.revision) ||
            c.revision <= 0 ||
            typeof c.day !== "string" ||
            !/^\d{4}-\d{2}-\d{2}$/.test(c.day),
        ) ||
        new Set(answer.choices.map((c) => c.revision)).size !== answer.choices.length
      )
        throw Error("未能核对结果，请重试。");
      display(answer);
    } catch (e) {
      if (ctrl.signal.aborted || ctrl !== pending.current) return;
      fail(
        (e as { status?: number })?.status === 404
          ? "请先更新电脑端 MyMuse 服务，再重新查阅。"
          : e instanceof Error
            ? e.message
            : "暂时无法查阅，请重试。",
      );
    } finally {
      if (pending.current === ctrl) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  const row = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 } as const;
  return (
    <Card style={{ gap: 12, marginBottom: 12 }}>
      <View style={row}>
        <Search size={20} color={colors.blueDark} />
        <Text accessibilityRole="header" style={s.heading}>
          查找记忆
        </Text>
      </View>
      {compact && (
        <Text style={s.muted}>
          {exactOnly
            ? "暂未启用向量索引，请输入完整记录名。"
            : "按需查阅当前有效的事实。可补充编号、日期或一段原文。"}
        </Text>
      )}
      <TextInput
        accessibilityLabel="查找记忆"
        placeholder={exactOnly ? "完整记录名" : "输入记录名、编号或关键词"}
        placeholderTextColor={colors.muted}
        style={[s.input, { minHeight: 48, borderColor: "#C9D1D5", borderRadius: 14 }]}
        maxLength={800}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        value={text}
        returnKeyType="search"
        onSubmitEditing={() => void lookup()}
        onChangeText={(v) => {
          invalidate();
          write(v);
        }}
      />
      <View style={row}>
        <Button
          primary
          busy={busy}
          disabled={!text.trim()}
          style={{ minHeight: 48 }}
          onPress={() => void lookup()}
        >
          {error ? "重新查找" : "查找"}
        </Button>
        {(!!text || busy) && (
          <Button
            style={{ minHeight: 48 }}
            onPress={() => {
              invalidate();
              write("");
            }}
          >
            {busy ? "取消查询" : "清除"}
          </Button>
        )}
      </View>
      {busy && (
        <Text accessibilityLiveRegion="polite" style={s.muted}>
          正在查阅当前版本…
        </Text>
      )}
      <ErrorNotice error={error} />
      {result && (
        <View style={{ gap: 10, paddingTop: 10, borderTopWidth: 1, borderColor: colors.line }}>
          <Text selectable accessibilityLiveRegion="polite" style={s.text}>
            {result.reply}
          </Text>
          {result.choices.map((c) => (
            <Pressable
              key={c.revision}
              accessibilityRole="button"
              accessibilityLabel={c.key + "，" + c.day + " UTC，版本 " + c.revision}
              disabled={busy}
              onPress={() => void lookup(c)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                minHeight: 58,
                borderRadius: 12,
                backgroundColor: pressed ? colors.blue : colors.sky,
                paddingHorizontal: 12,
                paddingVertical: 10,
              })}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={[s.text, { fontWeight: "600" }]}>{c.key}</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 8 }}>
                  <Text style={s.small}>{c.day} UTC</Text>
                  <Text style={s.small}>版本 {c.revision}</Text>
                </View>
              </View>
              <ChevronRight size={18} color={colors.blueDark} />
            </Pressable>
          ))}
        </View>
      )}
      {compact &&
        (manage ? (
          <Button style={{ minHeight: 48 }} onPress={manage}>
            打开日程与记忆管理
          </Button>
        ) : (
          <Text style={s.muted}>
            个人事实较多，目前只支持查阅。日程和报销需核对全部记录后才能显示。
          </Text>
        ))}
    </Card>
  );
}
