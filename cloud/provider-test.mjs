// Run via bun read-test.ts using disposable Miniflare. All destinations are
// handled in memory. Unexpected requests fail the run, including any purchase.
import assert from "node:assert/strict";

export const providerBindings = {
  SA_CONTROL_URL: "https://control.invalid",
  SA_CONTROL_TOKEN: "qa-control",
  TELEGRAM_BOT_TOKEN: "qa-bot",
  TELEGRAM_CHAT_ID: "qa-chat",
};
export const providerRows = [
  [
    "INSERT INTO api_instances(key,name,type,mode,enabled,base_url,config_json) VALUES('qa-supplier','QA supplier','prodseller','live',1,'https://stock.invalid',?)",
    [JSON.stringify({ api_key: "qa-stock" })],
  ],
  [
    "INSERT INTO email_instances(key,name,mode,provider_type,from_name,from_address,config_json) VALUES('qa-email','QA email','live','api','QA','sender@example.invalid',?)",
    [JSON.stringify({ resend_api_key: "qa-mail" })],
  ],
  ["INSERT INTO payment_methods(id,name,method_key,is_active) VALUES(9981,'QA alert','qa-alert',0)", []],
];
const hits = {
  stock: 0,
  redirect: 0,
  missing: 0,
  mail: 0,
  rejectedMail: 0,
  telegram: 0,
  status: 0,
  test: 0,
  unexpected: 0,
};
const seenIdempotencyKeys = new Set();
export async function outboundService(req) {
  try {
    const { url, method, headers } = req;
    assert(!headers.has("X-Qzhan-Staging") && !headers.has("cookie"));
    if (
      url === "https://stock.invalid/products/P1" ||
      url === "https://stock.invalid/products/NOPE" ||
      url === "https://stock.invalid/products/MOVED"
    ) {
      assert(method === "GET" && headers.get("X-API-Key") === "qa-stock");
      if (url.endsWith("/MOVED")) {
        hits.redirect++;
        return Response.redirect("https://redirect.invalid/", 302);
      }
      if (url.endsWith("/NOPE")) {
        hits.missing++;
        return Response.json({ error: "not found" }, { status: 404 });
      }
      hits.stock++;
      return Response.json({ id: "P1", stock: 42 });
    }
    if (url === "https://control.invalid/tg/self") {
      assert(headers.get("authorization") === "Bearer qa-control");
      if (method === "GET") {
        hits.status++;
        return Response.json({ feature: true, botReady: true, username: "qa_bot", chats: [] });
      }
      assert(method === "POST" && (await req.json()).op === "test");
      hits.test++;
      return Response.json({ ok: true, reason: "test acknowledged" });
    }
    assert(method === "POST" && headers.get("content-type")?.includes("application/json"));
    const body = await req.json();
    if (url === "https://api.resend.com/emails") {
      assert(headers.get("authorization") === "Bearer qa-mail");
      const key = headers.get("Idempotency-Key");
      assert(key?.startsWith("aiqq-") && !seenIdempotencyKeys.has(key));
      seenIdempotencyKeys.add(key);
      assert(body.subject.startsWith("［测试］") && body.html.length > 100 && body.text.length > 10);
      assert(body.from.includes("sender@example.invalid") && body.to.length === 1);
      if (body.to[0] === "reject@example.invalid") {
        hits.rejectedMail++;
        return Response.json({ error: "QA rejection" }, { status: 422 });
      }
      assert(body.to[0] === "qa@example.invalid");
      hits.mail++;
      return Response.json({ id: "qa-email-id" });
    }
    if (url === "https://api.telegram.org/botqa-bot/sendMessage") {
      assert(body.chat_id === "qa-chat" && body.disable_web_page_preview === true);
      assert(body.text.includes("QA alert") && body.text.includes("收款地址被修改"));
      hits.telegram++;
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
  } catch {
    // No request, credential, or message data in diagnostics.
  }
  hits.unexpected++;
  return Response.json({ error: "unexpected provider request" }, { status: 503 });
}

export function checkProviders() {
  assert.deepEqual(hits, {
    stock: 1,
    redirect: 1,
    missing: 1,
    mail: 1,
    rejectedMail: 1,
    telegram: 1,
    status: 1,
    test: 0,
    unexpected: 0,
  });
  console.error(
    "PASS: isolated stock reads and redirect rejection, Resend success and rejection, Telegram relay gate and direct alert. No external traffic.",
  );
}

export async function providerChecks(request, apiKey) {
  async function call(action, args = {}) {
    const result = await request(action, { apiKey, ...args });
    assert.equal(result.status, 200, action);
    return JSON.parse(result.body).data;
  }
  const missing = await call("adminCheckPoolSupplier", { providerKey: "qa-supplier", productId: "NOPE" });
  assert(missing.ok && !missing.reachable && missing.stock === -1, "missing product");
  const moved = await call("adminCheckPoolSupplier", { providerKey: "qa-supplier", productId: "MOVED" });
  assert(moved.ok && !moved.reachable && moved.stock === -1, "supplier redirect blocked");
  const off = await call("adminCheckPoolSupplier", { providerKey: "qa-disabled", productId: "P1" });
  assert(
    !off.ok && !off.reachable && off.stock === -1 && off.reason.startsWith("这个货源平台不可用"),
    "disabled supplier",
  );
  const send = (to) =>
    call("adminTestEmailInstance", { key: "qa-email", templateKey: "order_delivered", to });
  const sent = await send("qa@example.invalid");
  assert(sent.ok && sent.providerType === "api" && sent.logId > 0, "Resend success");
  const rejected = await send("reject@example.invalid");
  assert(!rejected.ok && rejected.logId > sent.logId && rejected.reason.includes("422"), "Resend rejection");
  const status = await call("adminTgStatus");
  assert(
    status.ok && !status.available && status.botReady && status.username === "qa_bot",
    "Telegram relay status",
  );
  const test = await call("adminTgTest");
  assert(!test.ok && test.reason.startsWith("plan_locked:"), "Telegram relay disabled in self-hosted mode");
  // Trigger the actual risk alert using a disabled, synthetic method on the temporary database.
  const alert = await call("adminSavePaymentMethod", {
    method: {
      id: 9981,
      name: "QA alert",
      methodKey: "qa-alert",
      isActive: 0,
      configJson: JSON.stringify({ address: "qa-not-a-payment-address" }),
    },
  });
  assert(alert.ok && alert.id === 9981, "risk alert trigger");
}
