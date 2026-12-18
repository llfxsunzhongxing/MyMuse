import { randomUUID } from "node:crypto";
import { localDateTime } from "../../../packages/domain/src/date-time.ts";
import type {
  ActionProposal,
  ActivityEntry,
  Artifact,
  BrowserSession,
  CalendarEvent,
  Mail,
  ProposalInput,
  Workspace,
} from "../../../packages/domain/src/index.ts";
import { GoogleClient } from "../../../packages/integrations/src/google.ts";
import { createSamplePdf } from "../../../packages/integrations/src/pdf.ts";
import type { ActionService } from "./actions.ts";
import { agentConfigured } from "./agent.ts";
import { childSignal, readConnector } from "./budget.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Files } from "./files.ts";
import type { GoogleAuth } from "./google-auth.ts";

export class WorkspaceService {
  private seeding = new Map<string, Promise<void>>();
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly files: Files,
    private readonly googleAuth: GoogleAuth,
  ) {}
  google(owner: string, connectionId?: string, beforeWrite?: () => Promise<void>) {
    return new GoogleClient({
      beforeWrite,
      fetch: async (url, init) => {
        const signal = childSignal(30000, init?.signal ?? undefined);
        if (init?.method === "GET" && typeof url === "string")
          return readConnector(url, { signal, headers: init.headers, redirect: "error" });
        return fetch(url, { ...init, signal });
      },
      getAccessToken: () => this.googleAuth.accessToken(owner, connectionId),
    });
  }
  async connection(owner: string) {
    if (this.config.mode === "sample") {
      const value = await this.db.get<{ enabled: boolean; connectionId?: string }>(
        owner,
        "settings",
        "google",
      );
      return value?.enabled === false
        ? null
        : { id: value?.connectionId ?? "sample-google", account: "alex@example.com" };
    }
    const tokens = await this.googleAuth.tokens(owner);
    return tokens ? { id: tokens.connectionId, account: tokens.account } : null;
  }
  async connected(owner: string) {
    return this.config.mode === "sample"
      ? (await this.db.get<{ enabled: boolean }>(owner, "settings", "google"))?.enabled !== false
      : Boolean(await this.googleAuth.tokens(owner));
  }
  async calendars(owner: string) {
    const connection = await this.connection(owner);
    if (!connection) return [];
    if (this.config.mode === "sample")
      return [
        {
          id: "primary",
          name: "Personal",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          accessRole: "owner",
        },
      ];
    return this.google(owner, connection.id).listCalendars();
  }
  async events(
    owner: string,
    options: { calendarId?: string; timeMin?: string; timeMax?: string } = {},
  ) {
    return (await this.eventsPage(owner, options))?.events ?? [];
  }
  /** A missing connection is distinct from a connected calendar with no events. */
  async eventsPage(
    owner: string,
    options: { calendarId?: string; timeMin?: string; timeMax?: string } = {},
  ) {
    const connection = await this.connection(owner);
    if (!connection) return null;
    if (this.config.mode === "live")
      return this.google(owner, connection.id).listEventsPage(options);
    const lastIncluded = options.timeMax
      ? new Date(Date.parse(options.timeMax) - 1).toISOString()
      : undefined;
    const events = (await this.db.list<CalendarEvent>(owner, "events"))
      .filter((event) => event.calendarId === (options.calendarId ?? "primary"))
      .filter((event) => {
        // All-day events cover local dates, including days whose midnight is skipped.
        // Inspect the last included instant for the exclusive upper boundary.
        // Numeric civil-date keys also preserve ordering across expanded ISO years.
        if (event.allDay)
          return (
            (!lastIncluded ||
              Date.parse(event.start) <=
                Date.parse(localDateTime(lastIncluded, event.timeZone).date)) &&
            (!options.timeMin ||
              Date.parse(event.end) >
                Date.parse(localDateTime(options.timeMin, event.timeZone).date))
          );
        return (
          (!options.timeMax || Date.parse(event.start) < Date.parse(options.timeMax)) &&
          (!options.timeMin || Date.parse(event.end) > Date.parse(options.timeMin))
        );
      })
      .sort((a, b) => a.start.localeCompare(b.start));
    return { events, truncated: false };
  }
  private async cacheMail(owner: string, mail: Mail[], connectionId: string) {
    const imports = await this.db.list<{ id: string; artifactId: string; connectionId?: string }>(
      owner,
      "imports",
    );
    const result = mail.map((message) => ({
      ...message,
      attachments: message.attachments.map(
        (ref) =>
          imports.find((i) => i.id === ref && i.connectionId === connectionId)?.artifactId ?? ref,
      ),
    }));
    for (const message of result) await this.db.put(owner, "mail", { ...message, connectionId });
    return result;
  }
  async thread(owner: string, id: string) {
    const connection = await this.connection(owner);
    if (!connection) throw new AppError("Google is disconnected", 409);
    const mail =
      this.config.mode === "sample"
        ? (await this.db.list<Mail>(owner, "mail")).filter((m) => m.threadId === id)
        : await this.cacheMail(
            owner,
            await this.google(owner, connection.id).getThread(id),
            connection.id,
          );
    if (!mail.length) throw new AppError("Mail thread not found", 404);
    return mail.sort((a, b) => a.date.localeCompare(b.date));
  }
  async sentForReview(owner: string, connectionId: string) {
    if (this.config.mode === "live") return this.google(owner, connectionId).sentForReview();
    return (await this.db.list<Mail>(owner, "mail"))
      .filter((m) => m.label === "Sent · local")
      .slice(0, 30);
  }
  async searchMail(owner: string, query: string) {
    const connection = await this.connection(owner);
    if (!connection) throw new AppError("Google is disconnected", 409);
    if (this.config.mode === "live")
      return this.cacheMail(
        owner,
        await this.google(owner, connection.id).listMail(query || "in:inbox"),
        connection.id,
      );
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return (await this.db.list<Mail>(owner, "mail"))
      .filter(
        (message) =>
          !/^Sent\b/i.test(message.label) &&
          words.every((word) =>
            `${message.sender} ${message.from} ${message.subject} ${message.body}`
              .toLowerCase()
              .includes(word),
          ),
      )
      .sort((a, b) => b.date.localeCompare(a.date));
  }
  async ensureSample(owner: string, actions: ActionService) {
    if (this.config.mode !== "sample") return;
    const active = this.seeding.get(owner);
    if (active) return active;
    const task = this.seed(owner, actions).finally(() => this.seeding.delete(owner));
    this.seeding.set(owner, task);
    await task;
  }
  private async seed(owner: string, actions: ActionService) {
    if (await this.db.get(owner, "settings", "seeded")) return;
    const file = await this.files.import(
      owner,
      "研学活动知情同意书.pdf",
      await createSamplePdf(),
      "示例来源 · 林肯中学",
    );
    const now = new Date();
    const at = (h: number, m = 0) => {
      const d = new Date(now);
      d.setHours(h, m, 0, 0);
      return d.toISOString();
    };
    const mails: Mail[] = [
      {
        id: "mail-fieldtrip",
        threadId: "trip-thread",
        sender: "林肯中学",
        from: "office@lincoln.example",
        to: ["alex@example.com"],
        subject: "提醒：周五前提交知情同意书",
        body: "Alex 你好：\n\n本周五我们班将前往水族馆，请填写附件中的知情同意书并交回。\n\n当天 8:15 出发，16:30 返回。请自备午餐和水。\n\n谢谢！\nRivera 老师\n\n此邮件仅用于本地示例工作区。",
        date: at(8, 42),
        unread: true,
        label: "学校",
        attachments: [file.id],
      },
      {
        id: "mail-design",
        threadId: "design-thread",
        sender: "陈 Jamie",
        from: "jamie@example.com",
        to: ["alex@example.com"],
        subject: "一起喝咖啡聊聊？",
        body: "Alex 你好：\n\n这周想找时间聊聊。我周四下午有空，下午 3 点在蓝鸟咖啡可以吗？\n\nJamie\n\n此邀请仅用于本地示例工作区。",
        date: at(8, 15),
        unread: true,
        label: "个人",
        attachments: [],
      },
      {
        id: "mail-stay",
        threadId: "stay-thread",
        sender: "海鸟酒店",
        from: "stay@seabird.example",
        to: ["alex@example.com"],
        subject: "周末住宿已确认",
        body: "你的预订已确认。\n\n入住：周五 15:00\n退房：周日 11:00\n\n这是一条虚构预订，用于演示 MyMuse 如何整理行程信息。",
        date: at(7, 30),
        unread: false,
        label: "旅行",
        attachments: [],
      },
      {
        id: "mail-studio",
        threadId: "studio-thread",
        sender: "北岸工作室",
        from: "hello@studionorth.example",
        to: ["alex@example.com"],
        subject: "上次讨论记录",
        body: "感谢昨天的交流。下次会议我们可以一起检查原型，并选出三个流程进入测试。\n\n此项目仅用于本地示例工作区。",
        date: new Date(now.getTime() - 86400000).toISOString(),
        unread: false,
        label: "工作",
        attachments: [],
      },
    ];
    for (const mail of mails) await this.db.put(owner, "mail", mail);
    const base = {
      calendarId: "primary",
      allDay: false,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      description: "留一点时间处理个人安排",
      attendees: [],
    };
    for (const event of [
      {
        ...base,
        id: "event-standup",
        title: "从容开始 · 晨间散步",
        start: at(9),
        end: at(9, 30),
        location: "附近街区",
      },
      {
        ...base,
        id: "event-review",
        title: "设计讨论",
        start: at(11),
        end: at(11, 45),
        location: "北岸工作室",
      },
      {
        ...base,
        id: "event-lunch",
        title: "与 Maya 午餐",
        start: at(13),
        end: at(14),
        location: "小圣餐厅",
      },
    ])
      await this.db.put(owner, "events", event);
    await actions.propose(owner, {
      kind: "calendar.create",
      data: {
        ...base,
        title: "与 Jamie 喝咖啡",
        start: at(15),
        end: at(16),
        location: "蓝鸟咖啡",
        description: "喝咖啡并交流近况",
        attendees: ["jamie@example.com"],
      },
    });
    await this.db.put(owner, "settings", { id: "google", enabled: true });
    await this.db.put(owner, "settings", { id: "seeded", value: true });
  }
  private async sourceSections(
    owner: string,
    wantMail: boolean,
    wantEvents: boolean,
    query?: string,
  ): Promise<{ mail: Mail[]; events: CalendarEvent[]; connected: boolean }> {
    let mail: Mail[] = [];
    let events: CalendarEvent[] = [];
    const connected = await this.connected(owner);
    if (this.config.mode === "live" && connected) {
      const connection = await this.connection(owner);
      if (!connection) throw new AppError("Google is disconnected", 409);
      const google = this.google(owner, connection.id);
      if (
        wantMail &&
        !(await this.googleAuth.tokens(owner))?.scopes.some((scope) =>
          scope.endsWith("/gmail.readonly"),
        )
      )
        wantMail = false;
      const [mailResult, eventResult] = await Promise.all([
        wantMail ? google.listMail(query) : Promise.resolve([] as Mail[]),
        wantEvents ? google.listEvents() : Promise.resolve([] as CalendarEvent[]),
      ]);
      mail = mailResult;
      events = eventResult;
      if (wantMail) mail = await this.cacheMail(owner, mail, connection.id);
      for (const event of events) await this.db.put(owner, "events", event);
    } else if (this.config.mode === "sample" && connected) {
      if (wantMail) {
        mail = await this.db.list<Mail>(owner, "mail");
        if (query)
          mail = mail.filter((m) =>
            `${m.sender} ${m.subject} ${m.body}`.toLowerCase().includes(query.toLowerCase()),
          );
      }
      if (wantEvents) events = await this.db.list<CalendarEvent>(owner, "events");
    }
    return { mail, events, connected };
  }

  async snapshot(owner: string, query?: string): Promise<Workspace> {
    const { mail, events, connected } = await this.sourceSections(owner, true, true, query);
    const tokens = this.config.mode === "live" ? await this.googleAuth.tokens(owner) : null;
    return {
      mode: this.config.mode,
      profile: {
        name: this.config.mode === "sample" ? "Alex" : "你",
        email: tokens?.account ?? (this.config.mode === "sample" ? "alex@example.com" : ""),
      },
      mail: mail.sort((a, b) => b.date.localeCompare(a.date)),
      events: events.sort((a, b) => a.start.localeCompare(b.start)),
      files: await this.files.list(owner),
      browsers: await this.db.list<BrowserSession>(owner, "browsers"),
      actions: await this.db.list<ActionProposal>(owner, "actions"),
      activity: await this.db.list<ActivityEntry>(owner, "activity"),
      connections: [
        {
          id: "google",
          name: "Google",
          status: connected
            ? this.config.mode === "sample"
              ? "sample"
              : "connected"
            : "disconnected",
          account:
            tokens?.account ?? (this.config.mode === "sample" ? "alex@example.com" : undefined),
          capabilities:
            this.config.mode === "sample" ? ["Gmail", "Calendar"] : (tokens?.scopes ?? []),
        },
        {
          id: "browser",
          name: "浏览器",
          status: this.config.workerUrl && this.config.workerToken ? "connected" : "unconfigured",
          capabilities: ["持久会话", "PDF 下载"],
        },
      ],
      runtime: {
        provider: this.config.agentBackend === "sample" ? "sample" : "model",
        configured: agentConfigured(this.config),
        openbotConfigured: false,
        chatThreads: "local",
      },
    };
  }

  async sectionSnapshot(
    owner: string,
    section: "mail" | "calendar" | "files" | "all",
  ): Promise<{ mail?: Mail[]; events?: CalendarEvent[]; files?: Omit<Artifact, "url">[] }> {
    const wantMail = section === "mail" || section === "all";
    const wantEvents = section === "calendar" || section === "all";
    const wantFiles = section === "files" || section === "all";
    const { mail, events } =
      wantMail || wantEvents
        ? await this.sourceSections(owner, wantMail, wantEvents)
        : { mail: [], events: [] };
    const files = wantFiles
      ? (await this.files.list(owner)).map(({ url: _url, ...file }) => file)
      : undefined;
    return {
      mail: wantMail ? mail.sort((a, b) => b.date.localeCompare(a.date)) : undefined,
      events: wantEvents ? events.sort((a, b) => a.start.localeCompare(b.start)) : undefined,
      files,
    };
  }
  async prepare(owner: string, input: ProposalInput, connectionId?: string) {
    if (input.kind === "email.send") {
      for (const id of input.data.attachmentIds) await this.files.get(owner, id);
      return { input };
    }
    if (input.kind === "calendar.create" || this.config.mode === "sample") return { input };
    const reviewed = await this.google(owner, connectionId).reviewEvent(
      input.data.calendarId,
      input.data.eventId,
    );
    return {
      input:
        input.kind === "calendar.delete"
          ? { ...input, data: { ...input.data, title: reviewed.event.title } }
          : input,
      target: reviewed.event,
      targetVersion: reviewed.version,
    };
  }
  async execute(
    owner: string,
    input: ProposalInput,
    connectionId?: string,
    targetVersion?: string,
    beforeWrite?: () => Promise<void>,
  ): Promise<string> {
    if (this.config.mode === "sample") {
      if (input.kind === "email.send") {
        const id = randomUUID();
        await this.db.put(owner, "mail", {
          id,
          threadId: input.data.threadId ?? id,
          sender: "You",
          from: "alex@example.com",
          to: input.data.to,
          subject: input.data.subject,
          body: input.data.body,
          date: new Date().toISOString(),
          unread: false,
          label: "Sent · local",
          attachments: input.data.attachmentIds,
        });
        return `Saved to local sent mail · ${id}`;
      }
      if (input.kind === "calendar.delete") {
        await this.db.remove(owner, "events", input.data.eventId);
        return "Removed from local calendar";
      }
      const id = input.kind === "calendar.update" ? input.data.eventId : randomUUID();
      await this.db.put(owner, "events", { ...input.data, id });
      return `Saved to local calendar · ${id}`;
    }
    const tokens = await this.googleAuth.tokens(owner);
    if (!tokens) throw new AppError("Google is disconnected", 409);
    const capability = input.kind === "email.send" ? "gmail.send" : "calendar.events";
    if (!tokens.scopes.includes(`https://www.googleapis.com/auth/${capability}`))
      throw new AppError("Enable Google write access in Connections before approving", 403);
    if (tokens.connectionId !== connectionId)
      throw new AppError("Google account or connection changed. Prepare a new action.", 409);
    const google = this.google(owner, connectionId, beforeWrite);
    if ((input.kind === "calendar.update" || input.kind === "calendar.delete") && !targetVersion)
      throw new AppError(
        "This calendar review predates target-version checks. Prepare a new review.",
        409,
      );
    if (input.kind === "email.send") {
      const attachments = await Promise.all(
        input.data.attachmentIds.map(async (id) => {
          const file = await this.files.get(owner, id);
          return {
            name: file.name,
            mimeType: file.mimeType,
            bytes: await this.files.bytes(owner, id),
          };
        }),
      );
      const receipt = await google.sendEmail(input.data, attachments);
      return `Gmail sent message · ${receipt.id}`;
    }
    if (input.kind === "calendar.delete") {
      await google.deleteEvent(input.data.calendarId, input.data.eventId, targetVersion);
      await this.db.remove(owner, "events", input.data.eventId);
      return `Deleted Google Calendar event · ${input.data.eventId}`;
    }
    const event =
      input.kind === "calendar.create"
        ? await google.createEvent(input.data)
        : await google.updateEvent(input.data.eventId, input.data, targetVersion);
    await this.db.put(owner, "events", event);
    return `Google Calendar event · ${event.id}`;
  }
  async importAttachment(owner: string, reference: string): Promise<Artifact> {
    const connection = await this.connection(owner);
    if (!connection) throw new AppError("Google is disconnected", 409);
    const cached = await this.db.get<{ artifactId: string; connectionId?: string }>(
      owner,
      "imports",
      reference,
    );
    if (cached && cached.connectionId === connection.id)
      return this.files.signed(owner, await this.files.get(owner, cached.artifactId));
    const [messageId, attachmentId, filename] = reference.split(":");
    if (!messageId || !attachmentId || !filename)
      throw new AppError("Attachment reference is invalid");
    const message = await this.db.get<Mail & { connectionId?: string }>(owner, "mail", messageId);
    if (!message?.attachments.includes(reference) || message.connectionId !== connection.id)
      throw new AppError("Attachment not found. Refresh the current account's inbox.", 404);
    const file = await this.files.import(
      owner,
      decodeURIComponent(filename),
      await this.google(owner, connection.id).getAttachment(messageId, attachmentId),
      `Gmail · ${message.subject}`,
      undefined,
      JSON.stringify(["attachment", connection.id, reference]),
    );
    await this.db.put(owner, "imports", {
      id: reference,
      artifactId: file.id,
      connectionId: connection.id,
    });
    return file;
  }
}
