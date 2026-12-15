// Strict, review-only subset. Never execute links or embed a message body.
export function previewPersonal(text: string) {
  if (text.length > 100000) throw new Error("请分批粘贴，每次最多十万字符。");
  const lines = text
    .trim()
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");
  const drafts: { key: string; value: string }[] = [];
  if (lines.startsWith("BEGIN:VCALENDAR")) {
    for (const event of lines
      .replace(/\n[ \t]/g, "")
      .split("BEGIN:VEVENT")
      .slice(1)) {
      const [block, end] = event.split("END:VEVENT");
      const id = block.match(/^UID:([\w.-]{1,60})$/m)?.[1];
      const start = block.match(/^DTSTART:(\d{8}T\d{6}Z)$/m)?.[1];
      const title = block.match(/^SUMMARY:(.{1,500})$/m)?.[1];
      if (
        end === undefined ||
        !id ||
        !start ||
        !title ||
        /^(RRULE|RECURRENCE-ID|EXDATE|RDATE|STATUS:CANCELLED)/m.test(block)
      )
        throw new Error("仅支持带简单编号和 UTC 时间的单次日程。");
      drafts.push({ key: "日程:" + id, value: start + " " + title });
    }
  } else if (lines.startsWith("id,date,amount,status\n")) {
    for (const line of lines.split("\n").slice(1)) {
      const [id, date, amount, status, ...rest] = line.split(",");
      if (
        rest.length ||
        !/^[a-zA-Z0-9_-]{1,60}$/.test(id) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date ||
        !/^\d{1,8}(\.\d\d?)?$/.test(amount) ||
        !["未提交", "已通过", "待审批"].includes(status)
      )
        throw new Error("请检查发票编号、日期、金额和状态。");
      drafts.push({ key: "交通发票:" + id, value: [date, amount, status].join(" ") });
    }
  } else {
    const head = lines.split("\n\n")[0].replace(/\n[ \t]+/g, " ");
    const subject = head.match(/^Subject: *(.{1,500})$/im)?.[1];
    const id = head.match(/^Message-ID: *<([\w.-]{1,45}@[\w.-]{1,24})>$/im)?.[1];
    if (subject && id && !subject.includes("=?"))
      drafts.push({ key: "邮件:" + id.replace("@", ":"), value: subject });
  }
  if (!drafts.length)
    throw new Error("仅支持简单发票 CSV、单次 ICS 日程或含明文主题和邮件编号的 EML。");
  if (drafts.length > 100 || new Set(drafts.map((d) => d.key)).size !== drafts.length)
    throw new Error("请去掉重复编号，每次最多预览 100 条。");
  return drafts;
}
