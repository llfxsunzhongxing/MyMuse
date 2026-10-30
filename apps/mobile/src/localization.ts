const cjk = /[\u3400-\u9fff]/;

const exactMessages: Record<string, string> = {
  "Sign in to MyMuse": "请先登录 MyMuse。",
  "Access key is incorrect": "工作区访问码不正确，请检查后重试。",
  "Request failed": "请求失败，请检查服务状态后重试。",
  "Too many requests. Try again in a minute.": "请求较多，正在自动恢复，请稍候。",
  "Could not connect to MyMuse.": "无法连接 MyMuse，请确认服务正在运行。",
  "Could not open your workspace.": "无法打开工作区，请检查服务状态。",
  "Could not search the web": "无法搜索网页，请稍后重试。",
  "Could not read the page": "无法读取网页内容，请稍后重试。",
  "Could not search mail": "无法搜索邮件，请稍后重试。",
  "Could not read the email thread": "无法读取邮件会话，请稍后重试。",
  "Calendar could not be read": "无法读取日历，请稍后重试。",
  "Calendar export failed": "日历导出失败，请稍后重试。",
  "Computer drafts are unavailable": "电脑草稿暂不可用。",
  "Agent workspace is unavailable": "Agent 工作区暂不可用。",
  "Workspace is unavailable": "工作区暂不可用。",
  "Choose a valid time zone.": "请选择有效的时区。",
  "The link is not available": "链接不可用。",
  "Action is marked irreversible": "该动作被标记为不可逆。",
  "Action crosses the agent boundary": "该动作会离开 Agent 边界。",
  "Action changes private state": "该动作会修改私有状态。",
  "Action is read-only": "该动作是只读操作。",
  "External content contamination revoked autonomous egress": "外部内容污染已撤销自主外网权限。",
  "Uploaded by you": "由你上传",
};

export function localizeError(value?: unknown): string {
  if (value === undefined || value === null) return "";
  const message = value instanceof Error ? value.message : String(value);
  if (!message.trim()) return "";
  if (cjk.test(message)) return message;
  if (exactMessages[message]) return exactMessages[message];
  if (/sign in|unauthorized|authenticate/i.test(message)) return "登录已失效，请重新登录。";
  if (/timed? out|timeout/i.test(message)) return "操作超时，请稍后重试。";
  if (/unavailable|unreachable|connection|network|fetch|socket|eof/i.test(message))
    return "服务暂时不可用，请检查网络或容器状态。";
  if (/not found|missing/i.test(message)) return "请求的资源不存在或已被移除。";
  if (/invalid|required|malformed/i.test(message)) return "提交内容无效，请检查后重试。";
  if (/failed|error|could not|cannot|unable/i.test(message)) return "操作失败，请稍后重试。";
  return "操作失败，请稍后重试。";
}

/** Task titles and results are content. Only actual error events use the error fallback. */
export function localizeRunEventText(kind: string, value: string): string {
  return kind === "error" ? localizeError(value) : value;
}

export function zhDateTime(value: string, options?: Intl.DateTimeFormatOptions): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", options);
}
