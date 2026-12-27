export type Completion = { action: "done"; key: string; revision: number; confirm: true };
export type Feedback = Completion | { action: "opened"; id: string; proof: string };
type Store = {
  getItem: (key: string) => string | null;
  setItem: (key: string, data: string) => void;
};
export function confirmedFeedback(body: Feedback, ack: unknown) {
  if (!ack || typeof ack !== "object") return false;
  if (body.action === "done")
    return (
      "done" in ack &&
      ack.done === true &&
      "revision" in ack &&
      typeof ack.revision === "number" &&
      Number.isSafeInteger(ack.revision) &&
      ack.revision >= body.revision
    );
  return (
    "opened" in ack &&
    typeof ack.opened === "number" &&
    Number.isSafeInteger(ack.opened) &&
    ack.opened >= 0
  );
}
type Result = "saved" | "conflict" | "expired";
type Entry = { body: Feedback; at: number };
export function isFeedback(v: unknown): v is Feedback {
  if (!v || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return b.action === "done"
    ? Object.keys(b).length === 4 &&
        typeof b.key === "string" &&
        /^承诺:[a-f0-9]{24}$/.test(b.key) &&
        typeof b.revision === "number" &&
        Number.isSafeInteger(b.revision) &&
        b.revision > 0 &&
        b.confirm === true
    : b.action === "opened" &&
        Object.keys(b).length === 3 &&
        typeof b.id === "string" &&
        /^[a-f0-9]{64}$/.test(b.id) &&
        typeof b.proof === "string" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(b.proof);
}
const id = (v: Feedback) => (v.action === "done" ? v.key + "." + v.revision : v.id);
export class FeedbackQueue {
  private name: string;
  private active?: Promise<void>;
  private listeners = new Set<() => void>();
  private items: Entry[];
  private store: Store;
  constructor(scope: string, store: Store) {
    this.store = store;
    if (!/^[a-f0-9]{64}$/.test(scope)) throw Error("无法识别工作区");
    this.name = "mymuse.feedback." + scope;
    this.items = this.read();
  }
  private read(): Entry[] {
    const raw = JSON.parse(this.store.getItem(this.name) ?? "[]");
    if (
      !Array.isArray(raw) ||
      raw.some(
        (e) =>
          !e ||
          Object.keys(e).length !== 2 ||
          !Number.isSafeInteger(e.at) ||
          e.at < 0 ||
          !isFeedback(e.body),
      )
    )
      throw Error("无法读取离线反馈，请联网核对日程");
    return raw;
  }
  private refresh() {
    const latest = this.read();
    if (JSON.stringify(latest) === JSON.stringify(this.items)) return;
    this.items = latest;
    for (const listener of this.listeners) listener();
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.items;
  private save(next: Entry[]) {
    const raw = JSON.stringify(next);
    if (encodeURIComponent(raw).replace(/%[0-9A-F]{2}/g, ".").length > 1980)
      throw Error("待同步记录已满，请连接电脑同步后再试");
    this.store.setItem(this.name, raw);
    this.items = next;
    for (const listener of this.listeners) listener();
  }
  enqueue(body: Feedback) {
    if (!isFeedback(body)) throw Error("无效的离线反馈");
    this.refresh();
    if (this.items.some((e) => id(e.body) === id(body))) return;
    this.save([...this.items, { body, at: Date.now() }]);
  }
  flush(send: (body: Feedback) => Promise<void>, report: (body: Feedback, result: Result) => void) {
    if (this.active) return this.active;
    this.active = Promise.resolve()
      .then(async () => {
        this.refresh();
        while (this.items.length) {
          const entry = this.items.find((e) => e.body.action === "done") ?? this.items[0];
          const body = entry.body;
          let result: Result = "saved";
          if (Date.now() - entry.at >= 7 * 86400000) result = "expired";
          else
            try {
              await send(body);
            } catch (e) {
              const status = (e as { status?: number } | null)?.status;
              // A gateway's HTML 404, a stale app backend or an unparseable
              // response cannot certify a conflict. Preserve those for retry.
              if (!status || ![400, 404, 409, 422].includes(status)) return;
              const payload = (e as { payload?: unknown }).payload;
              if (
                e &&
                typeof e === "object" &&
                "payload" in e &&
                (!payload ||
                  typeof payload !== "object" ||
                  !("error" in payload) ||
                  typeof payload.error !== "string")
              )
                return;
              if (
                status === 404 &&
                (body.action !== "opened" ||
                  (payload as { error?: string } | undefined)?.error !== "推送记录不存在")
              )
                return;
              result = "conflict";
            }
          // A previous login may finish after the new login has appended more feedback.
          // Remove just the acknowledged entry from secure storage, never the next item.
          const latest = this.read();
          const index = latest.findIndex((e) => id(e.body) === id(body) && entry.at === e.at);
          if (index === -1) {
            this.refresh();
            continue;
          }
          this.save(latest.filter((_, i) => i !== index));
          report(body, result);
        }
      })
      .finally(() => {
        this.active = undefined;
      });
    return this.active;
  }
}
