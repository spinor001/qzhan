// Run with bun cloud/read-test.ts. Only contact the local workerd fixture.
// Same six action groups and name filter as server/tests/read-actions-smoke.test.ts.
import { readFileSync } from "node:fs";
import {
  HOSTED_AIQQ_ONLY_ACTIONS,
  HOSTED_AIQQ_ONLY_REASON,
  HOSTED_OFF_ACTIONS,
  HOSTED_OFF_REASON,
} from "../server/src/core/hosted";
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
const token = JSON.parse(read("stage-secrets.json")).STAGE_TOKEN;
const apiKey = read("fixture/data/secrets/owner-key.txt");
if (!apiKey || !token || names.length <= 30) throw Error("Missing fixture credentials or action definitions");
const results = {
  passed: [] as string[],
  needsArguments: [] as string[],
  internalOnly: [] as string[],
  hostedRefusal: [] as string[],
  unconfigured: [] as string[],
  failed: [] as string[],
};
for (const action of names) {
  const def = registry[action as keyof typeof registry];
  const args = { apiKey };
  try {
    const res = await fetch("http://127.0.0.1:8796/actions", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "X-Qzhan-Staging": token, "Content-Type": "application/json" },
      body: JSON.stringify({ action, args }),
    });
    const body = await res.text();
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
      else if (!def.response.safeParse(data).success) results.failed.push(action + " invalid response schema");
      else if (
        action === "getSubscriptionPlans" &&
        data.ok === false &&
        data.reason === "plans_unavailable" &&
        data.plans.length === 0
      )
        results.unconfigured.push(action);
      else if (data?.ok === false) results.failed.push(action + " rejected");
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
if (results.failed.length || results.passed.length <= 30) process.exitCode = 1;
