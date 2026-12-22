// The scheduled jobs that used to run on Muse, now run by jobs/runner.ts on
// the server. Each job is a plain async function returning a short Chinese
// summary; the runner records it in job_runs and the admin jobs page.
import { callAction, ctx, getSetting, now, sqlite } from "./runtime";
import { pollTelegram } from "../core/telegram";
import { applyDueChanges } from "../core/delayed_change";
import { advanceCooling } from "../core/ledgers";
import { agentPermTick } from "../modules/agent_perm";
import { lotteryTick } from "../modules/lottery";
import { notify } from "./notify";
import { patrolUsdtProofs, scanPlasmaDeposits, type JobResult } from "./usdt";
import "../modules/usdt"; // USDT 聚合收款: the confirmers and customer emails the engine uses (phase5-usdt.md)
import { engineOn, engineTick, shadowOn } from "../chain/engine";
import { chainHealth } from "../chain/health";
import "../modules/self_collect_actions"; // 合作伙伴自有收款: the 24 h appliers for QR codes and gateway accounts (phase5-self-collect.md)
import { scOn, selfCollectTick } from "../modules/self_collect";
import { rateGuardTick } from "../chain/rate_guard";
import { cancelStaleUnpaid } from "./stale_unpaid";
import { backupWorkDir, databaseBytes, runFilesBackup, runOffsiteBackup, vacuumInto } from "./backup";
import { lastSettlementWeek, type Schedule } from "./schedule";
// L3 熔断 (phase5-breaker.md): importing these also registers 「熔断」「状态」, the 「取消」 button and the rule events here
import { flushServerAlerts, processReleaseQueue, syncEpisode } from "../core/breaker";
import { evaluateRules, executeDuePending, HEARTBEAT_KEY, sendWeeklyReport } from "../core/breaker_rules";
import { stateSet } from "../core/job_state";
import { syncPlanState } from "../core/plan";
import { syncUpstreams } from "../modules/shop_supply"; // 店主之间批发
import { hmdListingTick } from "../modules/hmd_listing"; // 让货名单收录
import "../core/platform"; // 合规: a new plan state also applies takedowns and the word list
import { breakerLevel } from "../core/site_gate";

export { lastSettlementWeek, weeklyDue, zonedMidnight, zonedParts, type Schedule } from "./schedule";

export interface JobDef {
  key: string;
  title: string;
  schedule: Schedule;
  /** Start enabled on first deploy (only for jobs that never ran on Muse). */
  startEnabled?: boolean;
  /** Always on in a hosted shop, whatever startEnabled says (core/hosted.ts hostedJobsOn) */
  hostedOn?: boolean;
  run: () => Promise<JobResult>;
}

const MIN = 60;

export const JOBS: JobDef[] = [
  {
    // 套餐开关 (B 端清单第 3 步): a hosted shop takes its signed plan state from the 总控台; aiqq.io has none (noop)
    key: "plan-sync",
    title: "套餐状态同步",
    schedule: { kind: "interval", seconds: 10 * MIN },
    startEnabled: true,
    run: () => syncPlanState(ctx),
  },
  {
    // 店主之间批发: what the upstream shop cannot deliver goes off sale by itself, and comes back when it can
    key: "upstream-sync",
    title: "拿货同步",
    schedule: { kind: "interval", seconds: 5 * MIN },
    startEnabled: true,
    run: () => syncUpstreams(ctx),
  },
  {
    // 让货名单收录: the shop's address is sent once there is something to buy, then asked how it went; off = nothing is sent
    key: "hmd-listing",
    title: "提交给比价网站货名单",
    schedule: { kind: "interval", seconds: 10 * MIN },
    startEnabled: true,
    run: () => hmdListingTick(ctx),
  },
  {
    // 地基 A (2026-10-25): Telegram commands from the owner's chat (「状态」; L3 adds 「熔断」). Only this process reads Telegram.
    key: "telegram-commands",
    title: "Telegram 指令",
    schedule: { kind: "interval", seconds: MIN },
    startEnabled: true,
    async run() {
      const r = await pollTelegram(ctx);
      if (r.skipped) return { status: "noop", summary: r.skipped === "not_configured" ? "没有设置 Telegram" : r.skipped };
      return r.handled > 0 ? { status: "ok", summary: `处理指令 ${r.handled} 条，忽略 ${r.ignored} 条` } : { status: "noop", summary: r.ignored ? `忽略 ${r.ignored} 条` : "没有新指令" };
    },
  },
  {
    // 地基 B (2026-10-25): delayed changes that are due (24 h), payables whose cooling-off ended
    key: "foundation-ticks",
    title: "延迟生效 / 应付冷静期",
    schedule: { kind: "interval", seconds: 5 * MIN },
    startEnabled: true,
    async run() {
      const applied = await applyDueChanges(ctx);
      const cooled = await advanceCooling(ctx);
      const ag = await agentPermTick(ctx); // 合作权限线: re-send reviews overdue, deposits short (does nothing while the switch is off)
      const agentText = ag.overdue + ag.short + ag.downgraded > 0 ? `，合作伙伴补发待复核 ${ag.overdue}、保证金不足 ${ag.short}、降级 ${ag.downgraded}` : "";
      // 抽奖 L7: chances / unclaimed cash that expired, the claim reminder 3 days before the deadline
      const lt = await lotteryTick(ctx);
      const lot = lt.expiredChances + lt.expiredRewards + lt.reminded;
      const lotText = lot ? `，抽奖到期 ${lt.expiredChances + lt.expiredRewards} 条、提醒 ${lt.reminded} 封` : "";
      return applied + cooled + ag.overdue + ag.short + lot > 0 ? { status: "ok", summary: `生效 ${applied} 条修改，${cooled} 笔应付可结算${agentText}${lotText}` } : { status: "noop", summary: "没有到期的" };
    },
  },
  {
    // L3 熔断: the rules every minute (log-only until switched live), automatic trips whose 2-minute
    // cancel window is over, the 「全部放行」 queue at breaker_release_per_min, and a heartbeat the
    // web server watches (5 minutes without one → alert)
    key: "breaker-monitor",
    title: "熔断巡检（自动熔断规则、取消窗口、放行队列）",
    schedule: { kind: "interval", seconds: MIN },
    startEnabled: true,
    async run() {
      stateSet(ctx, HEARTBEAT_KEY, String(now()));
      syncEpisode(ctx);
      await flushServerAlerts(ctx); // a level set by the server command (scripts/breaker.ts)
      const e = await evaluateRules(ctx, "monitor");
      const done = await executeDuePending(ctx);
      const q = await processReleaseQueue(ctx);
      const parts = [e.logged ? `只记日志 ${e.logged}` : "", e.pending ? `等待取消 ${e.pending}` : "", e.executed + done ? `自动熔断 ${e.executed + done}` : "", q.released ? `放行 ${q.released} 单（还剩 ${q.left}）` : ""].filter(Boolean);
      return parts.length ? { status: e.executed + done > 0 ? "warn" : "ok", summary: parts.join("，") } : { status: "noop", summary: `检查了 ${e.evaluated} 条规则，没有到门槛` };
    },
  },
  {
    // L3 熔断: Monday 09:00 Beijing, 「本周本来会触发几次」 (rules stay log-only for two weeks)
    key: "breaker-weekly-report",
    title: "熔断规则周报",
    schedule: { kind: "weekly", dow: 1, hour: 9, minute: 0, tz: "Asia/Shanghai" },
    startEnabled: true,
    async run() {
      await sendWeeklyReport(ctx);
      return { status: "ok", summary: "周报已发" };
    },
  },
  {
    // 合作伙伴自有收款 (phase5-self-collect.md): QR-code orders not confirmed in time are cancelled (the freeze goes
    key: "agent-self-collect-tick",
    title: "合作伙伴自有收款（超时取消、投诉到期、升档）",
    schedule: { kind: "interval", seconds: 5 * MIN },
    startEnabled: true,
    async run() {
      if (!scOn(ctx)) return { status: "noop", summary: "合作伙伴自有收款没打开" };
      const r = await selfCollectTick(ctx);
      const n = r.cancelled + r.escalated + r.upgraded;
      return { status: r.escalated ? "warn" : n ? "ok" : "noop", summary: n ? `取消 ${r.cancelled} 单，投诉到期 ${r.escalated} 条，升档 ${r.upgraded} 个` : "没有要处理的" };
    },
  },
  {
    key: "pending-orders-cleanup",
    title: "待支付订单超时自动取消",
    schedule: { kind: "interval", seconds: 10 * MIN },
    // 2026-11-14: never on in any hosted shop (no startEnabled, and the owner has no 定时任务 page): 耄耋 had 64 unpaid BBpay orders, 60 of
    // them over a day old, each holding one of its customer's 10 unfinished-order places. BBpay / ZPay / 虎皮椒 are asked first (paid →
    // confirmed, no answer → kept), and the customer can still 「去支付」 a timed-out order for a day.
    hostedOn: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; cancelled: number }>("cleanupExpiredPendingOrders");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      return r.cancelled > 0 ? { status: "ok", summary: `取消超时订单 ${r.cancelled} 笔` } : { status: "noop", summary: "无超时订单" };
    },
  },
  {
    // 第 9 次核对 G (2026-11-09): a 「paid」 notice we could not check with ZPay / 虎皮椒 / BBpay, or an unpaid order the timeout could not ask
    // about, is asked again (after 1, 2, 3 minutes, then every 5, for an hour). On in every shop from the start: it only ever confirms or keeps.
    key: "gateway-check-retry",
    title: "付款没核对上的订单再查一次",
    schedule: { kind: "interval", seconds: 1 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; asked: number; confirmed: number; gaveUp: number; forged: number }>("gatewayCheckTick");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (!r.asked) return { status: "noop", summary: "没有要再查的付款" };
      return { status: r.gaveUp || r.forged ? "warn" : "ok", summary: `查了 ${r.asked} 单：确认到账 ${r.confirmed}` + (r.gaveUp ? `，一小时没查到 ${r.gaveUp}` : "") + (r.forged ? `，收款平台不认 ${r.forged}` : "") };
    },
  },
  {
    // USDT 聚合收款 (phase5-usdt.md): every switched-on chain, every 15 s. Does nothing while both
    // usdt_engine_enabled and usdt_engine_shadow are 0; with only the shadow switch it records and
    // compares (log-only week) without confirming anything.
    key: "usdt-engine-scan",
    title: "USDT 多链入账扫描（新引擎）",
    schedule: { kind: "interval", seconds: 15 },
    startEnabled: true,
    async run() {
      if (!engineOn(ctx) && !shadowOn(ctx)) { await chainHealth(ctx, []); return { status: "noop", summary: "新引擎没打开" }; }
      const rep = await engineTick(ctx);
      await chainHealth(ctx, rep);
      const bad = rep.filter((r) => !r.ok);
      const n = (k: "seen" | "matched" | "unmatched" | "held" | "reorged") => rep.reduce((s, r) => s + r[k], 0);
      const summary = `${rep.length} 条链：新入账 ${n("seen")}，确认 ${n("matched")}，待匹配 ${n("unmatched")}${n("held") ? `，扣住 ${n("held")}` : ""}${n("reorged") ? `，消失 ${n("reorged")}` : ""}${bad.length ? `；节点异常 ${bad.map((r) => r.chain).join("、")}（只重试，不确认）` : ""}${engineOn(ctx) ? "" : "（只记日志）"}`;
      return { status: bad.length || n("held") || n("reorged") ? "warn" : n("seen") + n("matched") > 0 ? "ok" : "noop", summary, detail: { rep } };
    },
  },
  {
    key: "usdt-rate-guard",
    title: "USDT 汇率和市场价对比（只提醒）",
    schedule: { kind: "interval", seconds: 10 * MIN },
    startEnabled: true,
    async run() {
      if (!engineOn(ctx) && !shadowOn(ctx)) return { status: "noop", summary: "新引擎没打开" };
      const r = await rateGuardTick(ctx);
      if (!r) return { status: "noop", summary: "两个参考价都没取到，跳过" };
      return { status: r.alerted ? "warn" : "ok", summary: `你的汇率 ${r.ours}，参考 ${r.reference}（OKX ${r.okx || "-"} / 币安 ${r.binance || "-"}），差 ${r.diffPct}%` };
    },
  },
  {
    key: "plasma-deposit-scanner",
    title: "Plasma USDT 入账扫描",
    schedule: { kind: "interval", seconds: 5 * MIN },
    async run() {
      // replaced by usdt-engine-scan once the new engine is switched on
      if (engineOn(ctx)) return { status: "noop", summary: "已由新引擎接管" };
      const r = await scanPlasmaDeposits();
      const d = r.detail as { confirmed?: number; manual?: number; failed?: number; notes?: string[] } | undefined;
      if ((d?.manual ?? 0) > 0 || (d?.failed ?? 0) > 0) {
        await notify(`usdt-scan-${Date.now()}`, `USDT 入账需人工处理：\n${(d?.notes ?? []).join("\n")}`, 0);
      }
      return r;
    },
  },
  {
    key: "usdt-proof-patrol",
    title: "USDT 付款凭证自动核验",
    schedule: { kind: "interval", seconds: 30 * MIN },
    async run() {
      if (engineOn(ctx)) return { status: "noop", summary: "已由新引擎接管" };
      const r = await patrolUsdtProofs();
      const d = r.detail as { anomalies?: number; retired?: number; notes?: string[]; breaker?: { tripped: boolean } } | undefined;
      if (d?.breaker?.tripped) await notify("usdt-patrol-breaker", "USDT 自动核验已熔断，进入只读模式。请到后台检查后手动复位。");
      else if ((d?.anomalies ?? 0) > 0 || (d?.retired ?? 0) > 0) {
        await notify(`usdt-patrol-${Date.now()}`, `USDT 核验异常：\n${(d?.notes ?? []).join("\n")}`, 0);
      }
      return r;
    },
  },
  {
    key: "order-watchdog",
    title: "订单看门狗",
    schedule: { kind: "interval", seconds: 15 * MIN },
    // 2026-11-14: still off in hosted shops (not hostedOn). It cancels nothing; it retries deliveries and mails customers, and its own
    // breaker trips on three orders from one email in an hour (one 3-item cart) while a shop owner has no button to reset it
    // (BreakerAdmin hides 「原来的两个熔断器」 in a shop). Needs its own look before it runs there.
    async run() {
      const r = await callAction<any>("adminRunWatchdog");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      // once when it trips, then once a day while it stays tripped (the scan decides; 2026-11-04)
      if (r.breakerAlert === "new") await notify("watchdog-breaker", `订单看门狗熔断器跳闸了：发货失败的自动重试、邮件补发都暂停了。原因：${r.breakerReason || "连续出现异常"}。请到后台看完异常后复位。`, 0);
      else if (r.breakerAlert === "reminder") await notify("watchdog-breaker", `订单看门狗熔断器还没复位，发货失败的自动重试、邮件补发一直暂停着（${r.breakerReason || "连续出现异常"}）。请到后台看完异常后复位。每天提醒一次。`, 0);
      // The same open items are counted again every run, so remind at most
      // every 6 hours instead of every 15 minutes.
      if ((r.escalated ?? 0) > 0) {
        await notify("watchdog-escalated", `看门狗有 ${r.escalated} 件需要你处理（库存、履约失败、可疑订单等），请到后台查看。`, 6 * 3600 * 1000);
      }
      const summary = `扫描 ${r.scanned ?? 0}，超时 ${r.breached ?? 0}，发邮件 ${r.emailsSent ?? 0}，升级 ${r.escalated ?? 0}`;
      return { status: (r.escalated ?? 0) > 0 || r.breakerTripped ? "warn" : "ok", summary, detail: r };
    },
  },
  {
    key: "stale-unpaid-cancel",
    title: "超时未付款订单自动取消",
    schedule: { kind: "interval", seconds: 60 * MIN },
    // 2026-11-14: the 24-hour one (已提交, no proof), on in hosted shops too; a USDT order only after the chain shows no payment for it
    hostedOn: true,
    async run() {
      const r = await cancelStaleUnpaid();
      const d = r.detail as { keptPaidLike?: number; notes?: string[] } | undefined;
      if ((d?.keptPaidLike ?? 0) > 0) {
        await notify("stale-unpaid-paidlike", `有超时未付款订单在链上找到了金额相近的入账，已保留，请人工核对：\n${(d?.notes ?? []).join("\n")}`);
      }
      return r;
    },
  },
  {
    // 2026-10-20: nothing polled upstream automatically, so finished GPT
    // top-ups stayed 执行中 (no success mail) until someone clicked 轮询.
    key: "gpt-poll",
    title: "上游发货状态回查（GPT 代充等）",
    schedule: { kind: "interval", seconds: 1 * MIN }, // 2026-10-30: was 10 min; a finished GPT order waited up to 10 min for 已交付 and the email
    startEnabled: true,
    async run() {
      // new orders: any adapter step waiting upstream; old GPT top-up table until it is retired
      const a = await callAction<{ ok: boolean; reason: string; polled: number; done: number; failed: number; waiting: number }>("adminPollFulfillment");
      const b = await callAction<{ ok: boolean; reason: string; polled: number; delivered: number; failed: number; needManual: number }>("adminPollGptSubscriptions");
      if (!a.ok) return { status: "error", summary: `接口失败：${a.reason}` };
      const failed = a.failed + (b.ok ? b.failed : 0);
      if (failed > 0) await notify(`fulfil-failed-${Date.now()}`, `有 ${failed} 个订单上游办理失败，顾客已付款，请到后台重新发起或退款。`, 0);
      const polled = a.polled + (b.ok ? b.polled : 0);
      if (polled === 0) return { status: "noop", summary: "没有进行中的上游任务" };
      return { status: failed > 0 ? "warn" : "ok", summary: `回查 ${polled}：完成 ${a.done + (b.ok ? b.delivered : 0)}，失败 ${failed}，等待 ${a.waiting + (b.ok ? b.needManual : 0)}` };
    },
  },
  {
    // 2026-10-28 GPT 自动代充: every 5 minutes, lift a merchant-balance / OrbitCard pause when it is over,
    // then run queued paid orders first come, first served. Does nothing while gpt_auto_enabled is off.
    key: "gpt-auto-resume",
    title: "GPT 自动代充：恢复检查和排队订单",
    schedule: { kind: "interval", seconds: 5 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; resumed: boolean; ran: number; summary: string }>("adminGptAutoTick");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (r.summary === "总开关没开") return { status: "noop", summary: r.summary };
      return { status: r.ran > 0 || r.resumed ? "ok" : "noop", summary: r.summary };
    },
  },
  {
    // hourly: retire cards that are not ACTIVE / expire within 30 days / were declined twice (deleteCard refunds),
    // open cards while fewer than gpt_pool_target are good
    key: "gpt-card-health",
    title: "GPT 自动代充：卡池检查（退坏卡、补开卡）",
    schedule: { kind: "interval", seconds: 60 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; retired: number; opened: number; summary: string }>("adminGptCardHealth");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (r.summary === "总开关没开") return { status: "noop", summary: r.summary };
      return { status: r.retired + r.opened > 0 ? "ok" : "noop", summary: r.summary };
    },
  },
  {
    // once a day after 09:00 Beijing: card flows vs our upstream ledger, then the daily summary
    key: "gpt-reconcile",
    title: "GPT 自动代充：每日对账和 09:00 总结",
    schedule: { kind: "interval", seconds: 30 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; ran: boolean; balanced: boolean; notes: string[] }>("adminGptReconcile");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (!r.ran) return { status: "noop", summary: r.notes[0] ?? "今天已对过账或还没到 9 点" };
      return { status: r.balanced ? "ok" : "warn", summary: r.balanced ? "对账对得上，每日总结已发" : `对账有 ${r.notes.length} 处对不上` };
    },
  },
  {
    // 2026-10-29 合作伙伴自有域名: domains waiting for DNS / Cloudflare (every minute for the first 30 minutes, then
    // every 10), old A-record domains in the migration window. Does nothing while agent_domain_selfserve_enabled is off.
    key: "agent-domains-check",
    title: "合作伙伴域名：检查验证和证书",
    schedule: { kind: "interval", seconds: 1 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; checked: number; active: number; failed: number; summary: string }>("adminAgentDomainsTick");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (r.checked === 0) return { status: "noop", summary: r.summary };
      return { status: r.failed > 0 ? "warn" : "ok", summary: r.summary };
    },
  },
  {
    // once a day: live domains still fine at Cloudflare and in DNS; migration deadline list
    key: "agent-domains-daily",
    title: "合作伙伴域名：每日巡检",
    schedule: { kind: "interval", seconds: 24 * 60 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; checked: number; problems: number; overdue: number; summary: string }>("adminAgentDomainsDaily");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (r.summary === "总开关没开") return { status: "noop", summary: r.summary };
      return { status: r.problems + r.overdue > 0 ? "warn" : "ok", summary: r.summary };
    },
  },
  {
    // 2026-10-20: paid orders that hit an empty stock are delivered as soon as
    // codes / stock arrive (import and restock also trigger it right away).
    key: "out-of-stock-retry",
    title: "缺货订单到货补发",
    schedule: { kind: "interval", seconds: 10 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; checked: number; delivered: number }>("adminRetryOutOfStock");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (r.checked === 0) return { status: "noop", summary: "没有等货的订单" };
      return { status: r.delivered < r.checked ? "warn" : "ok", summary: `等货 ${r.checked} 单，已补发 ${r.delivered} 单` };
    },
  },
  {
    // 2026-10-20: restock tasks were queued but nothing ran them; only the
    // admin button did. Buying costs money, so this starts switched off —
    // turn it on in 定时任务 once the pools' suppliers are checked.
    key: "restock-run",
    title: "卡券池自动补货（采购）",
    schedule: { kind: "interval", seconds: 15 * MIN },
    startEnabled: false,
    // 2026-11-10: in a hosted shop the owner turns 自动补货 on for each 卡密库存 (货源平台 › 用在哪些商品); nothing is bought without that
    hostedOn: true,
    async run() {
      // L3 熔断 2 档以上（停出货）: no buying stock (清单 A 第 6 条)
      if (breakerLevel() >= 2) return { status: "noop", summary: "熔断 2 档以上，暂停自动补货" };
      const r = await callAction<{ ok: boolean; reason: string; processed: number; done: number; failed: number }>("adminProcessRestockTasks");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      if (r.processed === 0) return { status: "noop", summary: "没有待采购任务" };
      if (r.failed > 0) await notify(`restock-failed-${Date.now()}`, `自动补货有 ${r.failed} 个任务失败或结果不明，请到后台「卡券池」查看。`, 0);
      return { status: r.failed > 0 ? "warn" : "ok", summary: `采购 ${r.processed}：成功 ${r.done}，失败 ${r.failed}` };
    },
  },
  {
    // only while the order still waits to be handed to the upstream; same
    // rule as migration 0071.
    key: "gpt-session-purge",
    title: "清除已完成订单的 session / 敏感资料",
    schedule: { kind: "interval", seconds: 60 * MIN },
    startEnabled: true,
    async run() {
      const r = sqlite
        .query(
          `UPDATE gpt_subscriptions SET session_json_enc = ''
            WHERE session_json_enc != ''
              AND (status IN ('已交付', '已退款', '已取消')
                   OR payment_status IN ('已拒绝', '已取消')
                   OR fulfillment_status = '成功'
                   OR created_at < ?)`,
        )
        .run(now() - 7 * 86400 * 1000);
      // order secret fields (session, login info): same rule — wiped once the order is finished or old
      const o = sqlite
        .query(
          `UPDATE orders SET secret_fields_enc = ''
            WHERE secret_fields_enc != ''
              AND (status IN ('已交付', '已退款') OR voided = 1 OR created_at < ?)`,
        )
        .run(now() - 7 * 86400 * 1000);
      // a card's CVV (manual issue, 2026-10-21): kept only until the customer saw it, at most 7 days
      const c = sqlite.query(`UPDATE card_registry SET cvv_enc = '' WHERE cvv_enc != '' AND cvv_expires_at < ?`).run(now());
      const n = r.changes + o.changes + c.changes;
      return n > 0 ? { status: "ok", summary: `清除 ${n} 个订单的敏感资料` } : { status: "noop", summary: "无需清除" };
    },
  },
  {
    // AI 客服 (2026-10-22, L5): conversations are kept 30 days (already masked), then deleted.
    key: "ai-support-purge",
    title: "AI 客服对话 30 天后清除",
    schedule: { kind: "interval", seconds: 6 * 60 * MIN },
    startEnabled: true,
    async run() {
      const cutoff = now() - 30 * 86400 * 1000;
      const m = sqlite.query(`DELETE FROM ai_messages WHERE created_at < ?`).run(cutoff);
      const c = sqlite.query(`DELETE FROM ai_conversations WHERE last_at < ?`).run(cutoff);
      const n = m.changes + c.changes;
      return n > 0 ? { status: "ok", summary: `清除 ${c.changes} 段对话、${m.changes} 条消息` } : { status: "noop", summary: "没有到期的对话" };
    },
  },
  {
    key: "settlement-auto-confirm",
    title: "合作结算 48 小时自动确认",
    schedule: { kind: "interval", seconds: 60 * MIN },
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; confirmed: number }>("autoConfirmSettlements");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      return r.confirmed > 0 ? { status: "ok", summary: `自动确认 ${r.confirmed} 张结算单` } : { status: "noop", summary: "无到期结算单" };
    },
  },
  {
    key: "weekly-settlement",
    title: "合作伙伴周结算单生成",
    schedule: { kind: "weekly", dow: 2, hour: 9, minute: 0, tz: "Europe/London" },
    async run() {
      const tz = getSetting("settlement_timezone", "Europe/London");
      const { start, end } = lastSettlementWeek(new Date(), tz);
      const r = await callAction<any>("adminOpenSettlement", { periodStart: start, periodEnd: end });
      if (!r.ok) {
        await notify("weekly-settlement-failed", `周结算单生成失败：${r.reason}`);
        return { status: "error", summary: `生成失败：${r.reason}` };
      }
      if (!r.id) return { status: "noop", summary: "没有要结算的佣金" };
      await notify(`weekly-settlement-${r.id}`, `本周合作结算单已生成（${r.itemCount ?? 0} 笔明细），请到后台「合作结算」审核。审核通过后会自动推送到各合作后台，合作伙伴确认收款方式（48 小时不确认自动确认）后再打款。`, 0);
      return { status: "ok", summary: `结算单 ${r.id}，${r.itemCount ?? 0} 笔明细，待审核`, detail: r };
    },
  },
  {
    // 2026-10-21 (email plan): 正在办理 / 审核中 emails, a cart's restock email,
    // the merged-alerts summary and the 09:00 daily summary (all decided in the server)
    key: "email-tick",
    title: "邮件：办理中通知、补货补发、告警汇总、每日汇总",
    schedule: { kind: "interval", seconds: 1 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; processing: number; backfills: number; digests: number; summary: boolean }>("emailTick");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      const parts = [r.processing ? `办理中通知 ${r.processing} 封` : "", r.backfills ? `补货补发 ${r.backfills} 封` : "", r.digests ? "告警汇总 1 封" : "", r.summary ? "每日汇总已发" : ""].filter(Boolean);
      return parts.length ? { status: "ok", summary: parts.join("，") } : { status: "noop", summary: "没有要发的邮件" };
    },
  },
  {
    // 2026-10-21 (Alipay plan): a lost callback must not leave a paid order waiting
    key: "alipay-reconcile",
    title: "支付宝付款回查（通知丢失兜底）",
    schedule: { kind: "interval", seconds: 5 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; checked: number; confirmed: number }>("adminAlipayReconcile");
      if (!r.ok) return { status: "error", summary: `接口失败：${r.reason}` };
      return r.confirmed > 0 ? { status: "ok", summary: `回查 ${r.checked} 笔，补确认 ${r.confirmed} 笔` } : { status: "noop", summary: r.checked ? `回查 ${r.checked} 笔，没有新的付款` : "没有待回查的支付宝付款" };
    },
  },
  {
    // 2026-10-22 (storefront redesign, 中英切换): English for new or changed product text,
    // made by the server (it holds the sealed API key); hand-edited English is never redone.
    key: "content-translate",
    title: "商品内容自动翻译成英文",
    schedule: { kind: "interval", seconds: 10 * MIN },
    startEnabled: true,
    async run() {
      const r = await callAction<{ ok: boolean; reason: string; translated: number; pending: number }>("adminTranslateContent", { limit: 25 });
      if (!r.ok && r.reason.startsWith("no_key")) return { status: "noop", summary: "还没填 Anthropic API key" };
      if (!r.ok) return { status: "error", summary: r.reason };
      // 商品富文本 / 横幅的英文 (phase5-rich-content.md): does nothing while both switches are off
      const rc = await callAction<{ ok: boolean; reason: string; translated: number }>("adminTranslateRichContent", { limit: 10 }).catch(() => null);
      if (rc && rc.translated > 0) return { status: "ok", summary: `商品名等 ${r.translated} 条，富文本和横幅 ${rc.translated} 条` };
      return { status: "ok", summary: r.reason === "nothing_to_do" ? "没有要翻译的" : `翻译了  条，还剩  条` };
    },
  },
  {
    // 2026-10-21 (risk plan phase 1): the only other copy was on the same disk
    key: "offsite-backup",
    title: "每日加密异地备份",
    schedule: { kind: "interval", seconds: 24 * 60 * MIN },
    startEnabled: true,
    async run() {
      // A cloud database has no local file. Skip SQLite page pragmas
      // entirely when the backup is disabled.
      const r = await runOffsiteBackup((path) => vacuumInto(sqlite, path), {
        workDir: backupWorkDir(sqlite.filename ?? "/tmp/app.db"),
        dbBytes: process.env.BACKUP_PUBLIC_KEY && process.env.BACKUP_S3_BUCKET ? databaseBytes(sqlite) : undefined,
      });
      if (r.status === "error") await notify("offsite-backup-failed", r.summary, 6 * 3600 * 1000);
      return r;
    },
  },
  {
    // 2026-10-22: the DB backup has no uploaded files (logos, posters, QR codes, activity images)
    key: "offsite-files-backup",
    title: "每周上传文件加密归档",
    schedule: { kind: "weekly", dow: 0, hour: 4, minute: 30, tz: "Asia/Singapore" },
    startEnabled: true,
    async run() {
      const r = await runFilesBackup({ workDir: backupWorkDir(sqlite.filename ?? "/tmp/app.db") });
      if (r.status === "error") await notify("offsite-files-backup-failed", r.summary, 24 * 3600 * 1000);
      return { status: r.status, summary: r.summary };
    },
  },
];
