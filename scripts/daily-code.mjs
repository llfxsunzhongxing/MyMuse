import { createHmac, randomInt } from "node:crypto";
import { Client } from "pg";

const key = process.env.MYMUSE_ACCESS_KEY;
const url = new URL(process.env.DATABASE_URL);
if (
  !key ||
  url.hostname !== "127.0.0.1" ||
  url.port !== "55487" ||
  process.env.MYMUSE_USB_LOGIN !== "true"
)
  throw new Error("Daily workspace required");
const client = new Client({ connectionString: url.href });
await client.connect();
try {
  const code = randomInt(1e12).toString().padStart(12, "0");
  const hash = createHmac("sha256", key)
    .update("usb:" + code)
    .digest("hex");
  await client.query(
    "INSERT INTO records(owner,kind,id,data) VALUES('system','usb-login','current',$1::jsonb) ON CONFLICT(owner,kind,id) DO UPDATE SET data=excluded.data,updated_at=now()",
    [JSON.stringify({ hash, until: Date.now() + 300000 })],
  );
  console.log(code);
} finally {
  await client.end();
}
