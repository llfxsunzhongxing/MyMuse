import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

export const origin = "http://1.1.1.1";
const pad = (prefix: string) =>
  Array.from(
    { length: 175 },
    (_, index) => `
    <section aria-labelledby="section-${index}">
      <h2 id="section-${index}">${prefix} ${index} guide</h2>
      <p>${[
        "The coordinator collects all relevant evidence before authorizing a change.",
        "Review existing records, determine the applicable schedule, and check the owner.",
        "If the request appears in another queue, ask the assigned team for the next step.",
        "Retain the reference number and document any status changes in the appropriate file.",
      ].join(" ")}</p>
      <button>Read guide ${index}</button><a href="/details#item-${index}">Reference ${index}</a>
    </section>`,
  ).join("");

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><body>${body}</body></html>`;

export const html = {
  "/archive": page(
    "Records",
    `
    <output id="result"></output>
    ${pad("Records")}
    <button onclick="document.querySelector('#result').textContent = 'Falcon archived'">Archive Falcon</button>
  `,
  ),
  "/form": page(
    "Requests",
    `
    <output id="result"></output>
    ${pad("Requests")}
    <form onsubmit="event.preventDefault(); document.querySelector('#result').textContent =
      'Received: ' + this.reference.value + ' / ' + this.tier.value + ' / ' + this.accept.checked">
      <label for="reference">Request reference</label><input id="reference" name="reference">
      <label for="tier">Request tier</label><select id="tier" name="tier"><option value="standard">Standard</option><option value="priority">Priority</option></select>
      <label><input type="checkbox" name="accept">Request accepted</label>
      <button>Send request fixture</button>
    </form>
  `,
  ),
  "/details": page(
    "Operations guide",
    `
    ${pad("Handbook")}
    <section><h2>Maintenance window</h2>
    <p>Emergency rotation begins at 21:15 local time on Wednesday.</p></section>
  `,
  ),
  "/shipping": page(
    "Shipping",
    `
    ${pad("Shipping")}
    <a aria-labelledby="tracking-label" href="/receipt">Open</a>
    <span id="tracking-label">Open Quartz shipment</span>
  `,
  ),
  "/receipt": page("Shipping receipt", "<main>Quartz shipment received at Dock 7.</main>"),
  "/reorder": page(
    "Record controls",
    `
    <output id="result"></output>
    <div id="controls">
      <button id="move" onclick="document.querySelector('#controls').prepend(document.querySelector('#keep'))">Reorder controls</button>
      <button id="keep" onclick="document.querySelector('#result').textContent = 'Existing record retained'">Keep existing record</button>
      <button onclick="document.querySelector('#result').textContent = 'Wrong control'">Discard a draft</button>
    </div>
    ${pad("Record")}
  `,
  ),
  "/inventory": page(
    "Inventory",
    `
    <output id="status"></output>
    <script>document.querySelector('#status').textContent = localStorage.getItem('fixture-inventory') || 'No item saved';</script>
    ${pad("Inventory")}
    <button onclick="localStorage.setItem('fixture-inventory', 'Item Acorn saved');document.querySelector('#status').textContent = 'Item Acorn saved'">Save Acorn</button>
  `,
  ),
  "/canvas": page(
    "Canvas control",
    `
    <canvas id="panel" width="220" height="120" style="position:absolute;left:24px;top:24px"></canvas>
    <output id="mode" style="position:absolute;left:24px;top:160px">Canvas inactive</output>
    <script>
      const panel = document.querySelector('#panel');
      const paint = color => {const drawing = panel.getContext('2d'); drawing.fillStyle = color; drawing.fillRect(0, 0, 220, 120);};
      paint('#777');
      panel.onclick = () => {paint('#0a5'); document.querySelector('#mode').textContent = 'Canvas activated';};
    </script>
  `,
  ),
};

export async function startFixtureProxy() {
  const pdf = await readFile(new URL("../tests/fixtures/document.pdf", import.meta.url));
  const htmlByPath = new Map(Object.entries(html));
  const corpusSha256 = createHash("sha256")
    .update(JSON.stringify(html))
    .update("fixture-timeout:no-response")
    .update(pdf)
    .digest("hex");
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", origin);
    if (url.origin !== origin || request.method !== "GET") {
      response.writeHead(403).end();
      return;
    }
    requests.push(url.pathname);
    if (url.pathname === "/fixture-timeout") return;
    if (url.pathname === "/manual.pdf") {
      response.writeHead(200, { "content-type": "application/pdf" }).end(pdf);
      return;
    }
    const fixture = htmlByPath.get(url.pathname);
    if (fixture) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fixture);
      return;
    }
    response.writeHead(url.pathname === "/favicon.ico" ? 204 : 404).end();
  });
  server.on("connect", (_request, socket) => {
    socket.on("error", () => socket.destroy());
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    corpusSha256,
    requests,
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
