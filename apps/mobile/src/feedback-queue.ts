export type Completion = { action: "done"; key: string; revision: number; confirm: true };
export type Feedback = Completion | { action: "opened"; id: string; proof: string };
type Store = {
  getItem: (key: string) => string | null;
  setItem: (key: string, data: string) => void;
};
type Result = "saved" | "conflict" | "expired";
type Entry = { body: Feedback; at: number };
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
    this.items = JSON.parse(store.getItem(this.name) ?? "[]");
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
    if (this.items.some((e) => id(e.body) === id(body))) return;
    this.save([...this.items, { body, at: Date.now() }]);
  }
  flush(send: (body: Feedback) => Promise<void>, report: (body: Feedback, result: Result) => void) {
    if (this.active) return this.active;
    this.active = Promise.resolve()
      .then(async () => {
        while (this.items.length) {
          const entry = this.items[0];
          const body = entry.body;
          let result: Result = "saved";
          if (Date.now() - entry.at > 7 * 86400000) result = "expired";
          else
            try {
              await send(body);
            } catch (e) {
              const status = (e as { status?: number } | null)?.status;
              if (!status || ![400, 404, 409, 422].includes(status)) return;
              result = "conflict";
            }
          // Concurrent enqueues append to the live list while the request is in flight.
          this.save(this.items.slice(1));
          report(body, result);
        }
      })
      .finally(() => {
        this.active = undefined;
      });
    return this.active;
  }
}
