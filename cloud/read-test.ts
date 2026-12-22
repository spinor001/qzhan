// Run with bun cloud/read-test.ts. Starts a disposable workerd fixture over pipes.
// Same six action groups and name filter as server/tests/read-actions-smoke.test.ts.
import { readFileSync } from "node:fs";
import {
  HOSTED_AIQQ_ONLY_ACTIONS,
  HOSTED_AIQQ_ONLY_REASON,
  HOSTED_OFF_ACTIONS,
  HOSTED_OFF_REASON,
} from "../server/src/core/hosted";
import { providerChecks } from "./provider-test.mjs";
import { Actions } from "../server/src/actions";
import { JobsAdminActions } from "../server/src/jobs/admin_actions";
import { RestoredAdminActions } from "../server/src/modules/restored_admin";
import { FulfillmentAdminActions } from "../server/src/modules/fulfillment_admin";
import { RichContentActions } from "../server/src/modules/rich_content";
import { BreakerActions } from "../server/src/modules/breaker_admin";

const registry = {
  ...Actions,
  ...JobsAdminActions,
  ...RestoredAdminActions,
  ...FulfillmentAdminActions,
  ...RichContentActions,
  ...BreakerActions,
};
const filter =
  /^(admin)?(List|Get|Dashboard|Overview|Stats|Load|Search|Preview|Check|Readiness|Summary|list|get)[A-Z]?/;
const names = Object.keys(registry)
  .filter((n) => filter.test(n.replace(/^admin/, "")) || /^admin(List|Get)/.test(n))
  .sort();
const read = (file: string) => readFileSync(new URL("./dist/" + file, import.meta.url), "utf8").trim();
const secrets = JSON.parse(read("stage-secrets.json"));
const apiKey = read("fixture/data/secrets/owner-key.txt");
if (!apiKey || names.length <= 30) throw Error("Missing fixture credentials or action definitions");

import { payHandoffKey, signPayHandoff } from "../server/src/pay_handoff";
import { totpCode } from "../server/src/totp";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

const lookupPassword = crypto.randomUUID();
const email = "shop@example.invalid",
  orderId = "qa-order",
  specId = 981;
const handoffKey = payHandoffKey(secrets);
assert(handoffKey);
const sample = [
  [
    "INSERT OR REPLACE INTO settings(key,value) VALUES ('gpt_plan_prices',?), ('gpt_plan_disabled','[]'), ('rich_content_enabled','1')",
    [JSON.stringify({ "gpt-plus": 123 })],
  ],
  ["INSERT INTO brands(id,name) VALUES (981,'QA')", []],
  ["INSERT INTO specs(id,brand_id,name,price_yuan,is_sellable) VALUES (981,981,'QA item',10,1)", []],
  ["INSERT INTO payment_options(spec_id,name,method_key) VALUES(981,'QA','alipay')", []],
  ["INSERT INTO voucher_codes(spec_id,code,created_at) VALUES(981,'QA-code',?)", [Date.now()]],
  ["INSERT INTO agents(id,name,ref_code) VALUES(981,'QA agent','QA981')", []],
  [
    "INSERT INTO wholesalers(id,name,api_key,created_at,updated_at) VALUES(981,'QA wholesaler',?,?,?)",
    [crypto.randomUUID(), Date.now(), Date.now()],
  ],
  ["INSERT INTO settlements(id,version,period_start,period_end) VALUES('qa-st','v1',1,2)", []],
  [
    "INSERT INTO content_docs(id,owner_type,owner_id,field,html_zh) VALUES(981,'spec',981,'intro','<p>QA</p>')",
    [],
  ],
  [
    "INSERT INTO content_doc_versions(id,doc_id,html_zh,saved_at) VALUES(981,981,'<p>QA</p>',?)",
    [Date.now()],
  ],
  [
    `INSERT INTO orders(id,email,lookup_secret_hash,spec_id,brand_name,spec_name,fulfillment_name,fulfillment_option_id,
    payment_name,payment_method,base_yuan,payable_yuan,status,created_at,updated_at,bundle_id)
    VALUES(?,?,?,981,'QA','QA item','QA',1,'QA','alipay',10,10,'pending_payment',?,?,'qa-bundle')`,
    [orderId, email, await Bun.password.hash(lookupPassword), Date.now(), Date.now()],
  ],
];
const params: Record<string, object> = {
  adminCheckPoolSupplier: { providerKey: "qa-supplier", productId: "P1" },
  adminGetFlowDetail: { id: 1 },
  adminGetOrderDetail: { orderId },
  adminGetRichDoc: { ownerType: "spec", ownerId: specId, field: "intro" },
  adminGetRichDocVersion: { versionId: 981 },
  adminGetSettlementDetail: { id: "qa-st" },
  adminGetSpec: { specId },
  adminListAgentGptPrices: { agentId: 981 },
  adminListAgentPrices: { agentId: 981 },
  adminListPaymentOptions: { specId },
  adminListVoucherCodes: { specId },
  adminListWholesalerPrices: { id: 981 },
  adminPreviewEmailTemplate: { key: "order_delivered" },
  adminPreviewTierRate: { cny: 100 },
  getBundleDetail: { bundleId: "qa-bundle", email, lookupPassword },
  getPayHandoff: { orderId, token: signPayHandoff(handoffKey, orderId, "qa.invalid", Date.now() + 600000) },
  getPaymentInfo: { kind: "membership", methodKey: "alipay", payableYuan: 10 },
  getProductRichContent: { specId },
};
const child = spawn("node", ["read-worker.mjs"], {
  cwd: import.meta.dir,
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
child.stdin.write(JSON.stringify(sample) + "\n");
async function request(action: string, args: object, cookie = "") {
  child.stdin.write(JSON.stringify({ action, args, cookie }) + "\n");
  let result = await lines.next();
  while (!result.done && !result.value.startsWith("QA_RESULT:")) result = await lines.next();
  if (result.done) throw Error("workerd exited unexpectedly");
  try {
    return JSON.parse(result.value.slice(10));
  } catch {
    throw Error("Unreadable workerd response");
  }
}
try {
  const results = {
    passed: [] as string[],
    needsArguments: [] as string[],
    internalOnly: [] as string[],
    hostedRefusal: [] as string[],

    failed: [] as string[],
  };
  for (const action of names) {
    const def = registry[action as keyof typeof registry];
    const args = { apiKey, ...params[action] };
    try {
      const res = await request(action, args);
      const body = res.body;
      if (res.status === 400 && !def.request.safeParse(args).success) results.needsArguments.push(action);
      else if (res.status === 404 && action === "getProofState") results.internalOnly.push(action);
      else if (res.status !== 200) results.failed.push(action + " HTTP " + res.status);
      else {
        const data = JSON.parse(body).data;
        // Hosted restrictions run before the handler and return a separate rejection envelope.
        const gate = HOSTED_OFF_ACTIONS.has(action)
          ? HOSTED_OFF_REASON
          : HOSTED_AIQQ_ONLY_ACTIONS.has(action)
            ? HOSTED_AIQQ_ONLY_REASON
            : null;
        if (gate && data?.ok === false && data.reason === gate) results.hostedRefusal.push(action);
        else if (!def.response.safeParse(data).success)
          results.failed.push(action + " invalid response schema");
        else if (data?.ok === false) results.failed.push(action + " rejected");
        else if (!matchesSample(action, data)) results.failed.push(action + " fixture mismatch");
        else results.passed.push(action);
      }
    } catch {
      results.failed.push(action + " transport or decoding error");
    }
  }
  // Never log response bodies or credentials.
  console.log("Selected", names.length, "of", Object.keys(registry).length, "actions across six modules");
  for (const [category, rows] of Object.entries(results)) {
    console.log(category, rows.length, category === "passed" ? "" : rows.join(", "));
  }
  if (
    results.failed.length ||
    results.needsArguments.length ||
    results.passed.length < 64 ||
    Object.keys(params).some((name) => !names.includes(name))
  )
    process.exitCode = 1;
  await providerChecks(request, apiKey);
  await ownerLogin();
} finally {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.stdin.end();
  if (child.exitCode === null && child.signalCode === null) await exited;
  if (child.exitCode !== 0) process.exitCode = 1;
}

function matchesSample(action: string, data: any): boolean {
  switch (action) {
    case "adminCheckPoolSupplier":
      return data.reachable === true && data.stock === 42;
    case "adminGetRichDoc":
      return data.versions.some((v: any) => v.id === 981);
    case "adminGetRichDocVersion":
      return data.htmlZh === "<p>QA</p>";
    case "adminGetFlowDetail":
      return data.flow?.id === 1;
    case "adminGetSettlementDetail":
      return data.settlement?.id === "qa-st";
    case "adminListVoucherCodes":
      return data.codes[0]?.code === "QA-code";
    case "adminListPaymentOptions":
      return data.items[0]?.methodKey === "alipay";
    case "adminPreviewEmailTemplate":
      return !!data.html && !!data.subject;
    case "getProductRichContent":
      return data.enabled && data.introZh.includes("QA");
    case "getPaymentInfo":
      return data.alipayQrUrl === "/payment-assets/alipay.png";
    case "getSubscriptionPlans":
      return data.plans.some((p: any) => p.id === "gpt-plus" && p.priceYuan === 123);
    case "getBundleDetail":
      return data.order?.id === orderId;
    case "getPayHandoff":
      return data.items[0]?.name === "QA item";
    default:
      return true;
  }
}

async function ownerLogin() {
  let cookie = "";
  async function call(action: string, args: object = {}) {
    const r = await request(action, args, cookie);
    assert.equal(r.status, 200, action);
    if (r.cookie) {
      assert(
        r.cookie.includes("HttpOnly") && r.cookie.includes("Secure") && r.cookie.includes("SameSite=Lax"),
        "session flags",
      );
      cookie = r.cookie.includes("Max-Age=0") ? "" : r.cookie.split(";")[0];
    }
    return JSON.parse(r.body).data;
  }
  const password = crypto.randomUUID();
  const login = { identity: "owner", login: "owner", password };
  assert((await call("authSetOwnerPassword", { apiKey, password })).ok, "set password");
  assert(
    (await call("authLogin", { ...login, password: crypto.randomUUID() })).reason.startsWith("bad_login:") &&
      !cookie,
    "wrong password",
  );
  const first = await call("authLogin", login);
  assert(first.ok && first.setup === "totp" && cookie.startsWith("sa_session="), "initial login");
  assert((await call("adminDashboard")).reason.startsWith("setup_required:"), "setup required");
  const secret = new URL(first.setupTotp.otpauthUrl).searchParams.get("secret");
  assert(secret, "authenticator secret");
  const now = Date.now();
  const badCode = ["000000", "111111", "222222", "333333"].find(
    (x) => ![-1, 0, 1].some((i) => x === totpCode(secret, now + i * 30000)),
  )!;
  assert(!(await call("authConfirmTotp", { code: badCode })).ok, "wrong TOTP");
  assert((await call("authConfirmTotp", { code: totpCode(secret) })).ok, "bind TOTP");
  assert((await call("authMe")).totpBound && (await call("adminDashboard")).ok, "session access");
  const old = cookie;
  assert((await call("authLogout")).ok && !cookie, "logout");
  cookie = old;
  assert(!(await call("authMe")).ok, "revoked session");
  cookie = "";
  assert((await call("authLogin", login)).needsTotp && !cookie, "TOTP required");
  // The server allows one adjacent 30-second time step for clock skew.
  const totp = totpCode(secret, Date.now() + 30000);
  assert((await call("authLogin", { ...login, totp })).ok && cookie && cookie !== old, "second login");
  assert((await call("adminDashboard")).ok, "password and TOTP session");
  cookie = "";
  assert(
    (await call("authLogin", { ...login, totp })).reason.startsWith("bad_totp:") && !cookie,
    "TOTP reuse",
  );
  console.log(
    "PASS: owner password, TOTP setup, session permissions, logout, second login and replay rejection",
  );
}
