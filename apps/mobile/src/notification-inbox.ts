import { type Feedback, isFeedback } from "./feedback-queue.ts";

type Tap = Extract<Feedback, { action: "opened" }>;
type Notification = {
  notification: { request: { identifier: string; content: { data?: unknown } } };
};

// Android may deliver the launch intent through both the listener and the
// last-response API. Clear only the exact response we successfully recorded.
export function notificationInbox(source: {
  latest: () => Promise<Notification | null>;
  clear: () => Promise<void>;
  save: (tap: Tap) => Promise<void>;
  open: () => void;
  failed: () => void;
}) {
  let stopped = false;
  const pending = new Set<string>();
  const saved = new Set<string>();
  const receive = async (event: Notification | null) => {
    const request = event?.notification.request;
    if (stopped || !request?.identifier) return;
    const data = request.content.data;
    if (!data || typeof data !== "object" || !("id" in data) || !("proof" in data)) return;
    const tap = { action: "opened", id: data.id, proof: data.proof };
    if (!isFeedback(tap) || tap.action !== "opened" || pending.has(tap.id)) return;
    pending.add(tap.id);
    try {
      if (!saved.has(tap.id)) {
        source.open();
        try {
          await source.save(tap);
        } catch {
          if (!stopped) source.failed();
          return;
        }
        saved.add(tap.id);
        if (saved.size > 128) saved.delete(saved.keys().next().value!);
      }
      if (stopped) return;
      const last = (await source.latest())?.notification.request;
      if (
        !stopped &&
        last?.identifier === request.identifier &&
        last.content.data &&
        typeof last.content.data === "object" &&
        "id" in last.content.data &&
        last.content.data.id === tap.id &&
        "proof" in last.content.data &&
        last.content.data.proof === tap.proof
      )
        await source.clear();
    } catch {
      // A platform cleanup failure must not re-submit a saved click.
    } finally {
      pending.delete(tap.id);
    }
  };
  return {
    receive,
    resume: async () => {
      if (!stopped)
        await source
          .latest()
          .then(receive)
          .catch(() => {});
    },
    stop: () => {
      stopped = true;
    },
  };
}
