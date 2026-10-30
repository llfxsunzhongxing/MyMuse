import {
  Brain,
  CalendarDays,
  Check,
  Download,
  FileText,
  Globe2,
  HardDrive,
  Play,
  Power,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Platform, Text, TextInput, View } from "react-native";
import type { CalendarEvent, HandoffState, PolicyDecision } from "../../../packages/domain/src";
import { BrowserScreen, FilesScreen } from "./screens";
import { Button, Card, colors, Empty, ErrorNotice, Field, s } from "./ui";
import { useWorkspace } from "./workspace";

const mono = Platform.OS === "ios" ? "Menlo" : "monospace";

export function ComputerScreen() {
  const { api, notify } = useWorkspace();
  const [tab, setTab] = useState<"Browser" | "Terminal" | "Files">("Browser");
  const [status, setStatus] = useState<Record<string, unknown>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [command, setCommand] = useState("");
  const [output, setOutput] = useState("");

  const refresh = useCallback(async () => {
    try {
      setStatus(
        await api.request<Record<string, unknown>>("/api/platform/machines/default/status", {}),
      );
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function action(name: string, extra: Record<string, unknown> = {}) {
    setBusy(name);
    setError("");
    try {
      const result = await api.request<Record<string, unknown>>(
        `/api/platform/machines/default/${name}`,
        extra,
      );
      if (name === "exec") {
        setOutput(String(result.output || ""));
      } else {
        setStatus(result);
        notify(`Computer ${name} completed`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
        <View style={[s.row, { gap: 10 }]}>
          <HardDrive size={22} color={colors.blueDark} />
          <View style={{ flex: 1 }}>
            <Text style={s.heading}>Personal cloud computer</Text>
            <Text style={s.small}>
              {String(status?.provider || "checking provider")} ·{" "}
              {String(status?.status || status?.detail || "waiting")}
            </Text>
          </View>
        </View>
        <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
          <Button small icon={Play} busy={busy === "start"} onPress={() => void action("start")}>
            Start
          </Button>
          <Button small icon={Power} busy={busy === "stop"} onPress={() => void action("stop")}>
            Stop
          </Button>
          <Button
            small
            icon={Download}
            busy={busy === "snapshot"}
            onPress={() => void action("snapshot")}
          >
            Snapshot
          </Button>
          <Button small icon={RotateCcw} onPress={() => void refresh()}>
            Refresh
          </Button>
        </View>
        <ErrorNotice error={error} />
      </Card>
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Button primary={tab === "Browser"} icon={Globe2} onPress={() => setTab("Browser")}>
          Browser
        </Button>
        <Button primary={tab === "Terminal"} icon={Terminal} onPress={() => setTab("Terminal")}>
          Terminal
        </Button>
        <Button primary={tab === "Files"} icon={FileText} onPress={() => setTab("Files")}>
          Files
        </Button>
      </View>
      {tab === "Browser" ? (
        <BrowserScreen />
      ) : tab === "Files" ? (
        <FilesScreen />
      ) : (
        <Card style={{ gap: 12 }}>
          <Text style={s.heading}>Sandbox terminal</Text>
          <Text style={s.small}>
            Commands run only in the configured isolated provider. Fake mode reports a simulation
            and never executes on the host.
          </Text>
          <Field
            label="Command"
            value={command}
            onChangeText={setCommand}
            placeholder="pwd"
            autoCapitalize="none"
          />
          <Button
            primary
            busy={busy === "exec"}
            disabled={!command.trim()}
            onPress={() => void action("exec", { command, timeoutMs: 30000 })}
          >
            Run command
          </Button>
          <TextInput
            editable={false}
            multiline
            value={output}
            placeholder="Command output appears here."
            style={{
              minHeight: 130,
              borderWidth: 1,
              borderColor: colors.line,
              borderRadius: 14,
              padding: 12,
              fontFamily: mono,
              fontSize: 12,
              color: colors.text,
              backgroundColor: colors.sky,
            }}
          />
        </Card>
      )}
    </View>
  );
}

function isoLocal(value: Date) {
  const offset = -value.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}T${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}:00${sign}${hours}:${minutes}`;
}

export function LocalCalendarScreen() {
  const { api, notify } = useWorkspace();
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [title, setTitle] = useState("");
  const [location, setLocation] = useState("");
  const [start, setStart] = useState(() => isoLocal(new Date(Date.now() + 3600_000)));
  const [end, setEnd] = useState(() => isoLocal(new Date(Date.now() + 7200_000)));
  const [importText, setImportText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const timeMin = new Date(Date.now() - 30 * 86400_000).toISOString();
      const timeMax = new Date(Date.now() + 366 * 86400_000).toISOString();
      setEvents(
        await api.request<CalendarEvent[]>(
          `/api/calendar/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`,
        ),
      );
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  async function create() {
    setBusy(true);
    try {
      await api.request("/api/calendar/events", {
        title,
        start,
        end,
        timeZone: "Asia/Shanghai",
        location,
        description: "",
      });
      setTitle("");
      setLocation("");
      await load();
      notify("Calendar event saved");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function remove(id: string) {
    await api.request(`/api/calendar/events/${id}`, undefined, "DELETE");
    await load();
  }
  async function importIcs() {
    setBusy(true);
    try {
      const result = await api.request<{ imported: number }>("/api/calendar/import", {
        ics: importText,
      });
      setImportText("");
      await load();
      notify(`${result.imported} calendar events imported`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function exportIcs() {
    const response = await fetch(api.url("/api/calendar/export"), {
      headers: { Authorization: `Bearer ${api.token}` },
    });
    if (!response.ok) throw new Error("Calendar export failed");
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "mymuse-calendar.ics";
    link.click();
    URL.revokeObjectURL(url);
  }
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 12 }}>
        <View style={[s.row, { gap: 10 }]}>
          <CalendarDays size={21} color={colors.blueDark} />
          <Text style={s.heading}>New local event</Text>
        </View>
        <Field
          label="Title"
          value={title}
          onChangeText={setTitle}
          placeholder="Plan the next task"
        />
        <Field
          label="Start (ISO with offset)"
          value={start}
          onChangeText={setStart}
          autoCapitalize="none"
        />
        <Field
          label="End (ISO with offset)"
          value={end}
          onChangeText={setEnd}
          autoCapitalize="none"
        />
        <Field label="Location" value={location} onChangeText={setLocation} />
        <Button primary busy={busy} disabled={!title.trim()} onPress={() => void create()}>
          Add event
        </Button>
        <ErrorNotice error={error} />
      </Card>
      {events.length ? (
        events.map((event) => (
          <Card key={event.id} style={{ gap: 6 }}>
            <View style={[s.row, { justifyContent: "space-between", gap: 12 }]}>
              <View style={{ flex: 1 }}>
                <Text style={s.heading}>{event.title}</Text>
                <Text style={s.small}>
                  {new Date(event.start).toLocaleString()} –{" "}
                  {new Date(event.end).toLocaleTimeString()}
                </Text>
                {!!event.location && <Text style={s.small}>{event.location}</Text>}
              </View>
              <Button small icon={Trash2} onPress={() => void remove(event.id)}>
                Delete
              </Button>
            </View>
          </Card>
        ))
      ) : (
        <Empty
          icon={CalendarDays}
          title="No events yet"
          detail="Your local calendar is independent of third parties."
        />
      )}
      <Card style={{ gap: 10 }}>
        <View style={[s.row, { gap: 10 }]}>
          <Upload size={19} color={colors.blueDark} />
          <Text style={s.heading}>Import ICS</Text>
        </View>
        <TextInput
          multiline
          value={importText}
          onChangeText={setImportText}
          placeholder="Paste an iCalendar document"
          style={{
            minHeight: 100,
            borderWidth: 1,
            borderColor: colors.line,
            borderRadius: 12,
            padding: 12,
            color: colors.text,
          }}
        />
        <Button
          small
          icon={Upload}
          busy={busy}
          disabled={!importText}
          onPress={() => void importIcs()}
        >
          Import events
        </Button>
        <Button small icon={Download} onPress={() => void exportIcs()}>
          Export calendar
        </Button>
      </Card>
    </View>
  );
}

type MemoryItem = {
  id: string;
  layer: string;
  text: string;
  source: string;
  status: string;
  updatedAt: string;
};

const emptyHandoff: HandoffState = {
  lastProcessed: "",
  filesChanged: [],
  unfinished: [],
  openConclusions: [],
  updatedAt: new Date(0).toISOString(),
};

export function MemoryScreen() {
  const { api, notify } = useWorkspace();
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [handoff, setHandoff] = useState<HandoffState>(emptyHandoff);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const result = await api.request<{ memories: MemoryItem[]; handoff: HandoffState }>(
        "/api/memory?agentId=default",
      );
      setMemories(result.memories);
      setHandoff(result.handoff);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  async function remember() {
    setBusy(true);
    try {
      await api.request("/api/memory", {
        agentId: "default",
        layer: "background",
        text,
        source: "Human entered in Memory",
        status: "observed",
      });
      setText("");
      await load();
      notify("Memory saved with its source");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 10 }}>
        <View style={[s.row, { gap: 10 }]}>
          <Brain size={21} color={colors.blueDark} />
          <Text style={s.heading}>Handoff before history</Text>
        </View>
        <Text style={s.small}>
          Last processed: {handoff.lastProcessed || "No task handed off yet"}
        </Text>
        <Text style={s.small}>Files changed: {handoff.filesChanged.join(", ") || "None"}</Text>
        <Text style={s.small}>Unfinished: {handoff.unfinished.join(" · ") || "None"}</Text>
        <Text style={s.small}>
          Open conclusions: {handoff.openConclusions.join(" · ") || "None"}
        </Text>
      </Card>
      <Card style={{ gap: 10 }}>
        <Text style={s.heading}>Remember a fact</Text>
        <Field label="Fact or preference" value={text} onChangeText={setText} multiline />
        <Button primary busy={busy} disabled={!text.trim()} onPress={() => void remember()}>
          Save memory
        </Button>
        <ErrorNotice error={error} />
      </Card>
      {memories.map((memory) => (
        <Card key={memory.id} style={{ gap: 5 }}>
          <Text style={s.text}>{memory.text}</Text>
          <Text style={s.small}>
            {memory.layer} · {memory.status} · {memory.source}
          </Text>
        </Card>
      ))}
      {!memories.length && (
        <Empty
          icon={Brain}
          title="Nothing remembered yet"
          detail="Facts keep their source and inference state."
        />
      )}
    </View>
  );
}

type AuditRow = {
  id: string;
  action: string;
  resource: string;
  result: string;
  origin: string;
  trace_id: string;
  created_at: string;
};

export function SecurityScreen() {
  const { api, notify } = useWorkspace();
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [autonomy, setAutonomy] = useState<Record<string, unknown>>({});
  const [provider, setProvider] = useState("unknown");
  const [policyVersion, setPolicyVersion] = useState("");
  const [risk, setRisk] = useState<PolicyDecision>();
  const [credentialTarget, setCredentialTarget] = useState("https://api.example.com");
  const [credentialSecret, setCredentialSecret] = useState("");
  const [credentialId, setCredentialId] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const result = await api.request<{
        autonomy: Record<string, unknown>;
        audit: AuditRow[];
        machineProvider: string;
        policyVersion: string;
      }>("/api/security");
      setAudit(result.audit);
      setAutonomy(result.autonomy);
      setProvider(result.machineProvider);
      setPolicyVersion(result.policyVersion);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  async function evaluate() {
    setRisk(
      await api.request<PolicyDecision>("/api/security/risk", {
        agentId: "default",
        action: "http.post",
        resource: "https://example.com/demo",
        readOnly: false,
        privateWrite: false,
        external: true,
        irreversible: false,
        contaminated: false,
        actor: {
          spiffeId: "spiffe://mymuse.local/agent/default",
          origin: "agent",
          humanRequestId: "security-demo",
        },
        traceId: crypto.randomUUID().replace(/-/g, ""),
      }),
    );
  }
  async function restore() {
    await api.request("/api/security/autonomy/restore", {});
    await load();
    notify("Autonomous egress restored by the human owner");
  }
  async function saveCredential() {
    setBusy(true);
    try {
      const saved = await api.request<{ id: string }>("/api/security/credentials", {
        agentId: "default",
        kind: "api_key",
        target: credentialTarget,
        secret: credentialSecret,
        scopes: [],
      });
      setCredentialSecret("");
      setCredentialId(saved.id);
      notify("Credential encrypted by the infrastructure service");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 18 }}>
      <Card style={{ gap: 10 }}>
        <View style={[s.row, { gap: 10 }]}>
          <ShieldCheck size={22} color={colors.blueDark} />
          <View style={{ flex: 1 }}>
            <Text style={s.heading}>Policy and identity</Text>
            <Text style={s.small}>
              {policyVersion} · provider {provider}
            </Text>
          </View>
        </View>
        <Text style={s.small}>
          Read only: auto allow · Private write: batch · External: approve · Irreversible: forced
          review
        </Text>
        <Text style={s.small}>
          Autonomous egress:{" "}
          {autonomy.egressRevoked
            ? "revoked because untrusted content influenced this Agent"
            : "available"}
        </Text>
        <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
          <Button small onPress={() => void evaluate()}>
            Evaluate demo action
          </Button>
          {autonomy.egressRevoked ? (
            <Button small primary icon={Check} onPress={() => void restore()}>
              Restore egress
            </Button>
          ) : null}
        </View>
        {risk && (
          <Text style={s.text}>
            Decision: {risk.level} → {risk.decision} ({risk.reasons.join("; ")})
          </Text>
        )}
        <ErrorNotice error={error} />
      </Card>
      <Card style={{ gap: 10 }}>
        <Text style={s.heading}>Credential broker</Text>
        <Text style={s.small}>
          Secrets are sent once to the Go service, encrypted at rest, and never returned to this
          page.
        </Text>
        <Field
          label="Allowed origin"
          value={credentialTarget}
          onChangeText={setCredentialTarget}
          autoCapitalize="none"
        />
        <Field
          label="API key or bearer token"
          value={credentialSecret}
          onChangeText={setCredentialSecret}
          secureTextEntry
          autoCapitalize="none"
        />
        <Button
          small
          primary
          busy={busy}
          disabled={!credentialTarget || !credentialSecret}
          onPress={() => void saveCredential()}
        >
          Encrypt credential
        </Button>
        {!!credentialId && (
          <Text selectable style={s.small}>
            Credential ID: {credentialId}
          </Text>
        )}
      </Card>
      <Text style={s.heading}>Attribution audit</Text>
      {audit.map((item) => (
        <Card key={item.id} style={{ gap: 5 }}>
          <Text style={s.text}>{item.action}</Text>
          <Text style={s.small}>
            {item.origin} · {item.result} · {item.resource}
          </Text>
          <Text selectable style={s.small}>
            trace {item.trace_id}
          </Text>
        </Card>
      ))}
      {!audit.length && (
        <Empty
          icon={ShieldCheck}
          title="No attributed actions yet"
          detail="Completed machine actions appear here."
        />
      )}
    </View>
  );
}
