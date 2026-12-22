// Uses disposable stage data only. Manual payment confirmation, no payment network.
import { buildSpecSave, putCodes, pastedCodes, keepForm } from "../web/src/admin/productPayload";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const base = process.argv[2];
assert(["http://127.0.0.1:8796", "https://qzhan-spinor-stage.spinor-46e.workers.dev"].includes(base));
const headers = {
  "X-Qzhan-Staging": JSON.parse(readFileSync("dist/stage-secrets.json", "utf8")).STAGE_TOKEN,
  "Content-Type": "application/json",
};
const apiKey = readFileSync("dist/fixture/data/secrets/owner-key.txt", "utf8").trim();
async function call(action: string, args = {}, owner = true) {
  const res = await fetch(base + "/actions", {
    redirect: "error",
    headers,
    method: "POST",
    body: JSON.stringify({ action, args: owner ? { ...args, apiKey } : args }),
  });
  const data = ((await res.json()) as any).data;
  if (!res.ok || !data || data.ok === false)
    throw Error(action + " " + res.status + " " + String(data?.reason).slice(0, 100));
  console.log(action, "ok");
  return data;
}
if (base.startsWith("https:") && require("node:fs").existsSync("dist/widget.json"))
  throw Error("Managed widget installed. Never overwrite its credentials for testing.");
// Cloudflare official dummy keys for this disposable stage only.
await call("adminSetTurnstileKeys", {
  siteKey: "1x00000000000000000000AA",
  secretKey: "1x0000000000000000000000000000000AA",
});
for (const method of ["alipay", "wechat"]) {
  const label = Date.now().toString();
  const cat = (await call("adminListCategories")).categories[0];
  const { brandId } = await call("adminUpsertBrand", {
    name: "测试" + label,
    subtitle: "",
    description: "",
    accent: "gold",
    isFeatured: 0,
    sortOrder: 0,
    categoryId: cat.id,
  });
  const methods = (await call("adminListFulfillmentMethods")).methods;
  const autoMethodId = methods.find((m) => m.name === "自动发卡密").id;
  const manualMethodId = methods.find((m) => m.name === "人工发货").id;
  const paymentOptionId = (await call("adminListPaymentMethods")).methods.find((m) => m.methodKey === method).id;
  const product = { name: "模拟卡", priceYuan: 10, isSellable: true };
  const { specId } = await call(
    "adminSaveSpec",
    buildSpecSave(
      product,
      {
        brandId,
        delivery: "codes",
        autoMethodId,
        manualMethodId,
        paymentMethodIds: [paymentOptionId],
        mustRead: "",
        mustReadAck: false,
        maxPerOrder: 10,
        lowStockThreshold: 0,
      },
      null,
      0,
    ),
  );
  try {
    const code = "TEST-" + label;
    const imp = await putCodes(
      {
        createPool: (a) => call("adminCreateVoucherPool", a),
        importCodes: (a) => call("adminImportVoucherCodes", a),
      },
      specId,
      "模拟卡" + label,
      0,
      pastedCodes(code).codes,
    );
    assert(imp.ok && imp.imported === 1);
    const email = "test" + label + "@example.invalid",
      lookupPassword = crypto.randomUUID();
    const { order } = await call(
      "createOrder",
      {
        legal: {
          agreed: true,
          versions: Object.fromEntries(
            Object.entries((await call("getLegalVersions", {}, false)).versions).map(([k, v]) => [k, String(v)]),
          ),
        },
        turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
        specId,
        fulfillmentOptionId: autoMethodId,
        paymentOptionId,
        email,
        emailConfirm: email,
        lookupPassword,
      },
      false,
    );
    const info = await call(
      "getPaymentInfo",
      { kind: "membership", methodKey: method, specId, payableYuan: 10 },
      false,
    );
    assert.equal(info[method + "QrUrl"], "/payment-assets/" + method + ".png");
    const proof = await call(
      "submitPaymentProof",
      { orderId: order.id, email, lookupPassword, paymentProof: "TEST" + label },
      false,
    );
    assert.equal(proof.reason, "submitted");
    const before = await call("lookupOrders", { email, lookupPassword }, false);
    assert(!before.orders[0].deliveryCredential);
    await call("confirmPaid", { orderId: order.id, source: "admin" });
    const result = await call("lookupOrders", { email, lookupPassword }, false);
    assert(result.orders[0].deliveryCredential === code);
    console.log("PASS:", method, "simulated proof submission, manual confirmation and card delivery");
  } finally {
    const loaded = await call("adminGetSpec", { specId });
    await call(
      "adminSaveSpec",
      buildSpecSave({ ...product, id: specId, isSellable: false }, keepForm(loaded), loaded, 0),
    );
  }
}
