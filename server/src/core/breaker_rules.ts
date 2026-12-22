// L3 · 规则引擎 (风控第 3 阶段) + 自动熔断 B1 / B2 (docs/plans/熔断-开发清单.md, phase5-breaker.md).
//
// ONE rules table (breaker_rules), two kinds of rule:
//   breaker  a number measured over a window (orders paid in 10 minutes, codes sold per spec in an
//            hour, bad callbacks per channel, …) against an alert and an action threshold. The
//            action threshold can follow the past: max(下限 floor, 过去 7 天同类最高值 × multiplier).
//   score    a risk signal on one paid order (same IP 5 orders in an hour, a device with 3 emails,
//            a loyal customer …) worth some points on its risk score (风控方案 规则清单 「新增」).
//
// Each rule has a mode: log (default for every rule: only a breaker_rule_hits row, nothing else) or
// the weekly report (Monday 09:00 Beijing) for two weeks and switches rules to live one by one.
// The exception, live from day one, is not here: 实付低于成本就扣住 is the delivery gate's price floor.
//
// When a live rule reaches its action threshold:
//   cancel window (cancel_window_sec > 0): Telegram (with a 「取消」 button) + email first; the
//     breaker-monitor job executes it when nobody cancelled in time;
//   no window (high-confidence rules): executed at once, then alerted.
// Automatic trips go at most to level 2, never 3, and never recover by themselves (core/breaker.ts).
//
// When rules are evaluated: on the domain events (paid / delivered / refunded, core/events.ts) for
// the rules that watch them, and every minute by the breaker-monitor job for all of them.
// Other lines add their signal by adding a RuleDef below: promoters, lottery cash and agents' own
// collection did (清单 B2 最后一段, docs/refactor/phase5-breaker-rules.md).
import type { Database } from "bun:sqlite";
import type { Ctx } from "../space-sdk";
import { depositLocked, depositRequired } from "./agent_deposit";
import { emit } from "./alerts";
import { isHostedShop } from "./hosted";
import { auditRow, now, settingRaw, sq } from "./db";
import { addHold } from "./holds";
import { on, type EventName, type EventPayload } from "./events";
import { transition } from "./order_state";
import { riskBand } from "./risk";
import { appendBreakerLog, breakerLevel } from "./site_gate";
import { changeBreakerLevel, registerCancelButton, tripLocal, type LocalScope, type Feature } from "./breaker";

export type RuleAction =
  | "alert" | "site_level_2" | "stop_spec" | "hide_channel" | "stop_coupon" | "stop_wholesaler" | "hold_person"
  | "feature_refund" | "feature_ai_chat" | "feature_non_order_email" | "feature_new_orders" | "feature_order_surge"
  | "lock_login" | "freeze_admin" | "score"
  | "feature_payout" | "feature_lottery_cash" | "stop_agent_self_collect";
export const ACTION_LABELS: Record<RuleAction, string> = {
  alert: "只报警", site_level_2: "全站 2 档（停出货）", stop_spec: "停这个商品", hide_channel: "隐藏这个收款通道", stop_coupon: "停这张券",
  stop_wholesaler: "暂停这个批发商接口", hold_person: "扣住此人的订单", feature_refund: "暂停退款", feature_ai_chat: "关 AI 客服",
  feature_non_order_email: "停非订单邮件", feature_new_orders: "新付款的订单全部扣住", feature_order_surge: "强制人机验证 + 同 IP 限量",
  lock_login: "锁这个账号 30 分钟", freeze_admin: "冻结这个后台账号", score: "加风险分",
  feature_payout: "暂停结算和打款（你本人单笔仍可以）", feature_lottery_cash: "停抽奖现金（机会和奖品都保留）", stop_agent_self_collect: "停这个合作伙伴的自有收款",
};

export type RuleRow = {
  key: string; kind: "breaker" | "score"; title: string; enabled: number; mode: "log" | "live";
  alert_threshold: number; action_threshold: number; window_sec: number; action: RuleAction; cancel_window_sec: number;
  floor: number; multiplier: number; min_count: number; points: number; updated_at: number; updated_by: string;
};
export type Measure = { scopeType: string; scopeId: string; value: number; detail?: Record<string, unknown>; /** reach the action stage whatever the threshold (e.g. stock halved) */ force?: boolean };
type Trigger = "monitor" | EventName;
type OrderRow = Record<string, any>;

export type RuleDef = {
  key: string;
  kind: "breaker" | "score";
  group: "B1" | "B2" | "风控";
  title: string;
  /** plain-Chinese explanation for the rules page */
  desc: string;
  unit: string;
  defaults: { alert: number; action: number; windowSec: number; do: RuleAction; cancelSec: number; floor?: number; multiplier?: number; minCount?: number; points?: number };
  triggers: Trigger[];
  liveInShops?: boolean;
  /** only tells, stops nothing, so it doesn't wait for log mode or the master switch: 付款金额暴涨 (2026-11-07), which is no use as a line in a weekly report */
  alwaysTells?: boolean;
  measure?: (ctx: Ctx, rule: RuleRow, since: number, hint?: EventPayload) => Measure[];
  /** the past value the multiplier applies to (default: the highest of the past 7 days, breaker_rule_stats) */
  history?: (ctx: Ctx, rule: RuleRow) => number;
  /** score rules: does this paid order hit? */
  score?: (ctx: Ctx, rule: RuleRow, o: OrderRow) => string;
};

const q = <T>(ctx: Ctx, sql: string, ...args: unknown[]) => sq(ctx).query(sql).all(...(args as never[])) as T[];
const one = <T>(ctx: Ctx, sql: string, ...args: unknown[]) => sq(ctx).query(sql).get(...(args as never[])) as T | null;
const SITE = (value: number, detail?: Record<string, unknown>): Measure[] => [{ scopeType: "site", scopeId: "*", value, detail }];

// ---- B1 / B2 measures --------------------------------------------------------------------------------

function floorHoldsBySpec(ctx: Ctx, since: number) {
  return q<{ sid: number; name: string; n: number }>(ctx, "SELECT o.spec_id AS sid, MAX(o.spec_name) AS name, COUNT(*) AS n FROM order_holds h JOIN orders o ON o.id = h.ref_id WHERE h.source = 'floor' AND h.ref_kind = 'order' AND h.created_at >= ? GROUP BY o.spec_id", since);
}
function unpaidDeliveries(ctx: Ctx, since: number) {
  // delivered although the payment is not confirmed; a person's own manual handling (an audit row
  // by the owner / an admin key on that order) is not counted (店主手动发货排除)
  return q<{ id: string; sid: number; name: string }>(ctx,
    `SELECT o.id, o.spec_id AS sid, o.spec_name AS name FROM orders o
      WHERE o.status = '已交付' AND o.delivered_at >= ? AND o.payment_status != '已确认'
        AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.target = o.id AND a.operator_type IN ('owner', 'ai', 'admin'))`, since);
}
function codesSoldBySpec(ctx: Ctx, since: number) {
  return q<{ sid: number; used: number; left: number }>(ctx,
    `SELECT s.sid, SUM(s.used) AS used, SUM(s.left_) AS left FROM (
       SELECT COALESCE(vc.spec_id, vp.spec_id) AS sid,
              CASE WHEN vc.status != 'available' AND vc.used_at >= ? THEN 1 ELSE 0 END AS used,
              CASE WHEN vc.status = 'available' THEN 1 ELSE 0 END AS left_
         FROM voucher_codes vc LEFT JOIN voucher_pools vp ON vp.id = vc.pool_id) s
     WHERE s.sid IS NOT NULL GROUP BY s.sid HAVING SUM(s.used) > 0`, since);
}
function codeBurstSpecs(ctx: Ctx, rule: RuleRow, since: number): Measure[] {
  return codesSoldBySpec(ctx, since).map((r) => ({
    scopeType: "spec", scopeId: String(r.sid), value: r.used,
    // 1 小时库存少一半且 ≥ 下限：卖掉的 ≥ 还剩的
    force: r.used >= Math.max(1, rule.floor || 20) && r.used >= r.left,
    detail: { sold: r.used, left: r.left },
  }));
}

// ---- the lines' own signals (清单 B2 最后一段, phase5-breaker-rules.md) ---------------------------------

/** 推广员提成 booked in [from, to): the positive referral payables (a refund's reverse row is not netted), yuan */
function promoterCommissionYuan(ctx: Ctx, from: number, to: number): number {
  return Number(one<{ s: number | null }>(ctx, "SELECT SUM(cny_fen) AS s FROM payables WHERE payee_kind = 'promoter' AND kind = 'referral' AND cny_fen > 0 AND created_at >= ? AND created_at < ?", from, to)?.s ?? 0) / 100;
}
/** 清单: 「本周总额 ≥ 4 周平均 2 倍」 — the past is the average of the 4 windows before this one */
export const REFERRAL_HISTORY_WINDOWS = 4;
function promoterCommissionHistory(ctx: Ctx, r: RuleRow): number {
  const w = Math.max(1, r.window_sec) * 1000;
  const end = now() - w;
  return Math.round((promoterCommissionYuan(ctx, end - REFERRAL_HISTORY_WINDOWS * w, end) / REFERRAL_HISTORY_WINDOWS) * 100) / 100;
}
/** 抽奖现金 won since `since`, yuan: a cash prize swapped for a coupon still counts its cash face; voided ones count too */
function lotteryCashYuan(ctx: Ctx, since: number): number {
  return Number(one<{ s: number | null }>(ctx, "SELECT SUM(CASE WHEN kind = 'cash' THEN face_fen ELSE COALESCE(swapped_from_fen, 0) END) AS s FROM lottery_rewards WHERE created_at >= ?", since)?.s ?? 0) / 100;
}
const beijingDayStart = (t: number) => Math.floor((t + 8 * 3600_000) / 86400_000) * 86400_000 - 8 * 3600_000;
/** 合作伙伴自有收款: QR-code payments each agent confirmed itself since `since` */
function agentConfirms(ctx: Ctx, since: number) {
  return q<{ a: number; n: number; fen: number | null }>(ctx, "SELECT agent_id AS a, COUNT(*) AS n, SUM(payable_fen) AS fen FROM agent_sc_orders WHERE confirmed_at >= ? AND confirmed_by LIKE 'agent:%' GROUP BY agent_id", since);
}

export const RULE_DEFS: RuleDef[] = [
  // ---- B1 ----
  { key: "floor_hold_spec", kind: "breaker", group: "B1", title: "金额漏洞：同一商品被底线扣住", unit: "单",
    desc: "1 小时内同一个商品有几单因为「实付低于成本 / 标价一半」被扣住。到门槛就停这个商品（立即）。单笔扣住本身已经上线就生效。",
    defaults: { alert: 2, action: 3, windowSec: 3600, do: "stop_spec", cancelSec: 0 }, triggers: ["monitor", "paid"],
    measure: (ctx, _r, since) => floorHoldsBySpec(ctx, since).map((r) => ({ scopeType: "spec", scopeId: String(r.sid), value: r.n, detail: { spec: r.name } })) },
  { key: "floor_hold_site", kind: "breaker", group: "B1", title: "金额漏洞：多个商品被底线扣住", unit: "个商品",
    desc: "1 小时内有几个不同的商品出现底线扣住。到门槛就全站 2 档（停出货，立即）。",
    defaults: { alert: 1, action: 2, windowSec: 3600, do: "site_level_2", cancelSec: 0 }, triggers: ["monitor", "paid"],
    measure: (ctx, _r, since) => SITE(floorHoldsBySpec(ctx, since).length) },
  { key: "floor_loss_site", kind: "breaker", group: "B1", title: "金额漏洞：亏损合计", unit: "元",
    desc: "1 小时内被底线扣住的订单，按成本（没有成本按标价）算一共会亏多少钱。到门槛就全站 2 档（立即）。",
    defaults: { alert: 100, action: 300, windowSec: 3600, do: "site_level_2", cancelSec: 0 }, triggers: ["monitor", "paid"],
    measure: (ctx, _r, since) => {
      const rows = q<{ paid: number; cost: number | null; list: number }>(ctx,
        `SELECT o.payable_yuan AS paid, c.cost_cents AS cost, (o.base_yuan + o.delta_yuan + o.agent_markup_yuan) AS list
           FROM order_holds h JOIN orders o ON o.id = h.ref_id LEFT JOIN spec_costs c ON c.spec_id = o.spec_id
          WHERE h.source = 'floor' AND h.ref_kind = 'order' AND h.created_at >= ?`, since);
      const lossFen = rows.reduce((a, r) => a + Math.max(0, (r.cost && r.cost > 0 ? r.cost : Number(r.list) * 100) - Number(r.paid) * 100), 0);
      return SITE(Math.round(lossFen) / 100);
    } },
  { key: "unpaid_delivery_spec", kind: "breaker", group: "B1", title: "发货没收钱：同一商品", unit: "单",
    desc: "付款没有确认却已经交付的订单（店主自己手动处理的不算）。1 单就停这个商品（立即）。",
    defaults: { alert: 1, action: 1, windowSec: 3600, do: "stop_spec", cancelSec: 0 }, triggers: ["monitor", "delivered"],
    measure: (ctx, _r, since) => {
      const by = new Map<number, { n: number; name: string; ids: string[] }>();
      for (const r of unpaidDeliveries(ctx, since)) { const e = by.get(r.sid) ?? { n: 0, name: r.name, ids: [] }; e.n++; e.ids.push(r.id); by.set(r.sid, e); }
      return [...by].map(([sid, e]) => ({ scopeType: "spec", scopeId: String(sid), value: e.n, detail: { spec: e.name, orders: e.ids.slice(0, 10) } }));
    } },
  { key: "unpaid_delivery_site", kind: "breaker", group: "B1", title: "发货没收钱：全站", unit: "单",
    desc: "1 小时内付款没确认就交付的订单一共几单。到门槛就全站 2 档（立即）。",
    defaults: { alert: 1, action: 2, windowSec: 3600, do: "site_level_2", cancelSec: 0 }, triggers: ["monitor", "delivered"],
    measure: (ctx, _r, since) => SITE(unpaidDeliveries(ctx, since).length) },
  // Only notices that passed the signature count: anyone can send a bad signature, and 5 of them must not switch off a shop's payments. A correct
  // signature on a notice the gateway denies, or with the wrong amount, can only come from someone holding the key.
  { key: "callback_bad_channel", kind: "breaker", group: "B1", title: "回调签名对但内容不对", unit: "次", liveInShops: true,
    desc: "同一个收款通道 10 分钟内收到几次签名正确、但收款平台不认或金额对不上的付款通知，说明回调密钥可能泄露了。到门槛就隐藏这个通道（立即）。签名不对的不算，那种谁都能发。",
    defaults: { alert: 3, action: 5, windowSec: 600, do: "hide_channel", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => q<{ s: string; n: number }>(ctx, "SELECT scope_id AS s, COUNT(*) AS n FROM breaker_signals WHERE kind = 'callback_bad' AND created_at >= ? GROUP BY scope_id", since).map((r) => ({ scopeType: "payment_instance", scopeId: r.s, value: r.n })) },
  // 照别家被盗案例 (2026-11-14): there a 合作伙伴's sub-site sent forged "paid" notices for days before anyone saw it. A refused notice that names a
  // real order is counted against that order's 合作伙伴 (actions.ts noteFakeNotify), so slow probing shows up long before the 10-minute rules.
  { key: "partner_fake_notify", kind: "breaker", group: "B1", title: "有人拿真订单号发假的付款通知", unit: "次", alwaysTells: true,
    desc: "7 天内，同一个合作伙伴的订单（没有合作伙伴的订单算在一起）收到几次被拒的付款通知：签名不对、金额或模式对不上、收款平台说没付，或者合作伙伴用自己的收款通道去付别人的单（这种一次算 3 次）。只报警，不停任何东西；收到提醒就去看看这个合作伙伴最近的订单。",
    defaults: { alert: 3, action: 3, windowSec: 7 * 86400, do: "alert", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => q<{ s: string; n: number }>(ctx, "SELECT scope_id AS s, SUM(value) AS n FROM breaker_signals WHERE kind = 'fake_notify' AND created_at >= ? GROUP BY scope_id", since)
      .map((r) => (r.s.startsWith("agent:") ? { scopeType: "agent", scopeId: r.s.slice(6), value: Number(r.n) } : { scopeType: "site", scopeId: "*", value: Number(r.n) })) },
  { key: "code_burst_spec", kind: "breaker", group: "B1", title: "卡密暴涨（单个商品）", unit: "张", liveInShops: true,
    desc: "1 小时内一个商品发出去多少张卡密。门槛 = 下限 和 过去 7 天最高值×倍数 取大的；或者 1 小时内库存少了一半且不少于下限。到门槛停这个商品（先给 2 分钟取消）。",
    defaults: { alert: 10, action: 20, windowSec: 3600, do: "stop_spec", cancelSec: 120, floor: 20, multiplier: 3 }, triggers: ["monitor"],
    measure: (ctx, r, since) => codeBurstSpecs(ctx, r, since) },
  { key: "code_burst_site", kind: "breaker", group: "B1", title: "卡密暴涨（多个商品）", unit: "个商品",
    desc: "同时卡密暴涨的商品有几个。到门槛全站 2 档（先给 2 分钟取消）。",
    defaults: { alert: 2, action: 3, windowSec: 3600, do: "site_level_2", cancelSec: 120 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => {
      const spec = loadRule(ctx, "code_burst_spec");
      if (!spec) return SITE(0);
      const th = actionThreshold(ctx, spec);
      return SITE(codeBurstSpecs(ctx, spec, since).filter((m) => m.force || m.value >= th).length);
    } },
  { key: "order_surge", kind: "breaker", group: "B1", title: "下单暴涨", unit: "单",
    desc: "10 分钟内下了多少单。到门槛就强制人机验证，并限制同一个 IP 10 分钟最多 3 单（立即）。",
    defaults: { alert: 50, action: 100, windowSec: 600, do: "feature_order_surge", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM orders WHERE created_at >= ?", since)?.n ?? 0) },
  { key: "payment_surge", kind: "breaker", group: "B1", title: "付款暴涨", unit: "单",
    desc: "1 小时内付款成功的订单数。门槛 = 下限 和 过去 7 天最高值×倍数 取大的。只报警。",
    defaults: { alert: 30, action: 30, windowSec: 3600, do: "alert", cancelSec: 0, floor: 30, multiplier: 3 }, triggers: ["monitor", "paid"],
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM orders WHERE paid_at >= ?", since)?.n ?? 0) },
  // 2026-11-07: a shop elsewhere lost 513 codes in 14 orders, too few to trip the count above; the money shows it at once
  { key: "payment_amount_surge", kind: "breaker", group: "B1", title: "付款金额暴涨", unit: "元",
    desc: "1 小时内付款成功的总金额。门槛 = 下限 和 过去 7 天最高值×倍数 取大的。只报警。",
    defaults: { alert: 3000, action: 3000, windowSec: 3600, do: "alert", cancelSec: 0, floor: 3000, multiplier: 3 }, triggers: ["monitor", "paid"], alwaysTells: true,
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COALESCE(SUM(CAST(payable_yuan AS REAL)), 0) AS n FROM orders WHERE paid_at >= ?", since)?.n ?? 0) },
  { key: "refund_surge_count", kind: "breaker", group: "B1", title: "退款暴涨（笔数）", unit: "笔",
    desc: "1 小时内记了多少笔退款。到门槛暂停退款（先给 2 分钟取消；店主本人单笔手动退款仍可以）。",
    defaults: { alert: 5, action: 10, windowSec: 3600, do: "feature_refund", cancelSec: 120 }, triggers: ["monitor", "refunded"],
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM refund_records WHERE created_at >= ?", since)?.n ?? 0) },
  { key: "refund_surge_amount", kind: "breaker", group: "B1", title: "退款暴涨（金额）", unit: "元",
    desc: "1 小时内退款金额合计。到门槛暂停退款（先给 2 分钟取消）。",
    defaults: { alert: 1000, action: 2000, windowSec: 3600, do: "feature_refund", cancelSec: 120 }, triggers: ["monitor", "refunded"],
    measure: (ctx, _r, since) => SITE(Number(one<{ s: number | null }>(ctx, "SELECT SUM(amount_yuan) AS s FROM refund_records WHERE created_at >= ?", since)?.s ?? 0)) },
  { key: "same_person_repeat", kind: "breaker", group: "B1", title: "同一人反复下单", unit: "单",
    desc: "同一个邮箱 24 小时内下了几单。到门槛扣住这个人的订单（立即，放行在后台）。",
    defaults: { alert: 6, action: 10, windowSec: 86400, do: "hold_person", cancelSec: 0 }, triggers: ["monitor", "paid"],
    measure: (ctx, r, since, hint) => {
      const email = hint?.ref?.kind === "order" ? (one<{ email: string }>(ctx, "SELECT email FROM orders WHERE id = ?", hint.ref.id)?.email ?? "") : "";
      const rows = email
        ? q<{ e: string; n: number }>(ctx, "SELECT lower(email) AS e, COUNT(*) AS n FROM orders WHERE lower(email) = lower(?) AND created_at >= ? AND voided = 0", email, since)
        : q<{ e: string; n: number }>(ctx, "SELECT lower(email) AS e, COUNT(*) AS n FROM orders WHERE created_at >= ? AND voided = 0 GROUP BY lower(email) HAVING COUNT(*) >= ?", since, Math.max(1, Math.min(r.alert_threshold || r.action_threshold, r.action_threshold)));
      return rows.filter((x) => x.e).map((x) => ({ scopeType: "person", scopeId: x.e, value: x.n }));
    } },
  // ---- B2 ----
  { key: "risk_concentration", kind: "breaker", group: "B2", title: "风险分集中", unit: "%",
    desc: "1 小时内付款的订单里，被风控扣住的占百分之几（至少 10 单才算）。到门槛新付款的订单全部扣住（先给 2 分钟取消）。",
    defaults: { alert: 30, action: 50, windowSec: 3600, do: "feature_new_orders", cancelSec: 120, minCount: 10 }, triggers: ["monitor", "paid"],
    measure: (ctx, r, since) => {
      const row = one<{ total: number; held: number }>(ctx, "SELECT COUNT(*) AS total, SUM(CASE WHEN hold_status IN ('risk_pending', 'confirm_pending') THEN 1 ELSE 0 END) AS held FROM orders WHERE paid_at >= ?", since);
      const total = row?.total ?? 0;
      if (total < Math.max(1, r.min_count)) return SITE(0, { total });
      return SITE(Math.round(((row?.held ?? 0) / total) * 100), { total, held: row?.held ?? 0 });
    } },
  { key: "login_fail", kind: "breaker", group: "B2", title: "登录失败", unit: "次",
    desc: "同一个账号 30 分钟内登录失败几次。到门槛锁这个账号 30 分钟（立即）。",
    defaults: { alert: 3, action: 5, windowSec: 1800, do: "lock_login", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => q<{ s: string; d: string; n: number }>(ctx, "SELECT scope_id AS s, MAX(detail) AS d, COUNT(*) AS n FROM breaker_signals WHERE kind = 'login_fail' AND created_at >= ? GROUP BY scope_id", since).map((r) => ({ scopeType: "login", scopeId: r.s, value: r.n, detail: { who: r.d } })) },
  { key: "admin_money_ops", kind: "breaker", group: "B2", title: "后台资金操作过多", unit: "次",
    desc: "同一个后台账号 1 小时内做了几次资金操作（退款、确认收款、标记已打款、批发充值）。到门槛冻结这个账号（店主本人只报警，不冻结）。",
    defaults: { alert: 10, action: 20, windowSec: 3600, do: "freeze_admin", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => q<{ s: string; n: number }>(ctx, "SELECT scope_id AS s, COUNT(*) AS n FROM breaker_signals WHERE kind = 'admin_money' AND created_at >= ? GROUP BY scope_id", since).map((r) => ({ scopeType: "admin_key", scopeId: r.s, value: r.n })) },
  { key: "admin_new_ip", kind: "breaker", group: "B2", title: "后台异常操作（新 IP 做资金操作）", unit: "次",
    desc: "后台账号从 30 天里没见过的 IP 做资金操作。每次都报警。",
    defaults: { alert: 1, action: 1, windowSec: 3600, do: "alert", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => q<{ s: string; d: string }>(ctx,
      `SELECT DISTINCT s.scope_id AS s, s.detail AS d FROM breaker_signals s WHERE s.kind = 'admin_money' AND s.created_at >= ? AND s.detail != ''
         AND NOT EXISTS (SELECT 1 FROM breaker_signals p WHERE p.kind = 'admin_money' AND p.scope_id = s.scope_id AND p.detail = s.detail AND p.created_at < ? AND p.created_at >= ?)`, since, since, since - 30 * 86400_000)
      .map((r) => ({ scopeType: "admin_key", scopeId: `${r.s}|${r.d}`, value: 1, detail: { ip: r.d } })) },
  { key: "server_5xx", kind: "breaker", group: "B2", title: "服务器出错（5xx）", unit: "次",
    desc: "10 分钟内接口出错几次。只报警。",
    defaults: { alert: 20, action: 20, windowSec: 600, do: "alert", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM breaker_signals WHERE kind = 'http_5xx' AND created_at >= ?", since)?.n ?? 0) },
  { key: "callback_errors", kind: "breaker", group: "B2", title: "付款回调连续出错", unit: "次",
    desc: "10 分钟内付款回调被拒或出错几次（所有通道）。只报警。",
    defaults: { alert: 10, action: 10, windowSec: 600, do: "alert", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM breaker_signals WHERE kind IN ('callback_bad', 'callback_error') AND created_at >= ?", since)?.n ?? 0) },
  { key: "email_surge", kind: "breaker", group: "B2", title: "发信暴涨", unit: "封",
    desc: "1 小时内发了多少封邮件。到门槛停非订单邮件（交付、退款、安全邮件照发，立即）。",
    defaults: { alert: 150, action: 300, windowSec: 3600, do: "feature_non_order_email", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM email_logs WHERE created_at >= ? AND status != '跳过'", since)?.n ?? 0) },
  { key: "ai_surge", kind: "breaker", group: "B2", title: "AI 客服调用暴涨", unit: "条",
    desc: "1 小时内顾客发给 AI 客服多少条。到门槛关 AI 客服（立即）。",
    defaults: { alert: 250, action: 500, windowSec: 3600, do: "feature_ai_chat", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => SITE(one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM ai_messages WHERE role = 'user' AND created_at >= ?", since)?.n ?? 0) },
  { key: "coupon_uses", kind: "breaker", group: "B2", title: "优惠券被薅（次数）", unit: "次",
    desc: "一张券 1 小时内被用了几次。门槛 = 下限 和 过去 7 天最高值×倍数 取大的。到门槛停这张券（先给 2 分钟取消）。",
    defaults: { alert: 10, action: 20, windowSec: 3600, do: "stop_coupon", cancelSec: 120, floor: 20, multiplier: 5 }, triggers: ["monitor", "paid"],
    measure: (ctx, _r, since) => q<{ code: string; n: number }>(ctx, "SELECT c.code AS code, COUNT(*) AS n FROM coupon_redemptions r JOIN coupons c ON c.id = r.coupon_id WHERE r.created_at >= ? GROUP BY c.code", since).map((r) => ({ scopeType: "coupon", scopeId: r.code, value: r.n })) },
  { key: "coupon_discount", kind: "breaker", group: "B2", title: "优惠券被薅（优惠金额）", unit: "元",
    desc: "一张券 1 小时内一共优惠了多少钱。到门槛停这张券（先给 2 分钟取消）。",
    defaults: { alert: 150, action: 300, windowSec: 3600, do: "stop_coupon", cancelSec: 120 }, triggers: ["monitor", "paid"],
    measure: (ctx, _r, since) => q<{ code: string; s: number }>(ctx, "SELECT c.code AS code, SUM(r.discount_yuan) AS s FROM coupon_redemptions r JOIN coupons c ON c.id = r.coupon_id WHERE r.created_at >= ? GROUP BY c.code", since).map((r) => ({ scopeType: "coupon", scopeId: r.code, value: Number(r.s ?? 0) })) },
  { key: "wholesaler_surge", kind: "breaker", group: "B2", title: "批发商采购暴涨", unit: "单",
    desc: "一个批发商 1 小时内下了几单。门槛 = 下限（50）和 过去 7 天最高值×5 取大的。到门槛暂停这个批发商的接口（先给 2 分钟取消）。",
    defaults: { alert: 25, action: 50, windowSec: 3600, do: "stop_wholesaler", cancelSec: 120, floor: 50, multiplier: 5 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => q<{ w: number; n: number }>(ctx, "SELECT wholesaler_id AS w, COUNT(*) AS n FROM wholesaler_orders WHERE created_at >= ? GROUP BY wholesaler_id", since).map((r) => ({ scopeType: "wholesaler", scopeId: String(r.w), value: r.n })) },
  { key: "referral_commission_surge", kind: "breaker", group: "B2", title: "推广员提成暴涨", unit: "元",
    desc: "最近 7 天所有推广员新记的提成合计。门槛 = 下限（¥1,000）和 之前 4 个 7 天的平均值×2 取大的。到门槛暂停结算和打款（先给 2 分钟取消；你本人单笔点「已打款」仍可以）。",
    // no early alert (0): the threshold follows the past, a fixed alert number would ring every ordinary week
    defaults: { alert: 0, action: 1000, windowSec: 7 * 86400, do: "feature_payout", cancelSec: 120, floor: 1000, multiplier: 2 }, triggers: ["monitor"],
    history: (ctx, r) => promoterCommissionHistory(ctx, r),
    measure: (ctx, r, since) => SITE(promoterCommissionYuan(ctx, since, now() + 1), { average: promoterCommissionHistory(ctx, r) }) },
  { key: "lottery_cash_hour", kind: "breaker", group: "B2", title: "抽奖现金暴涨（1 小时）", unit: "元",
    desc: "1 小时内抽中的现金奖合计（换成购物券的按原来的现金算）。到门槛停抽奖现金（立即；顾客的机会和奖品都保留，解除后照常抽、照常领）。",
    defaults: { alert: 50, action: 100, windowSec: 3600, do: "feature_lottery_cash", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => SITE(lotteryCashYuan(ctx, since)) },
  { key: "lottery_cash_day", kind: "breaker", group: "B2", title: "抽奖现金暴涨（当天）", unit: "元",
    desc: "今天（北京时间 0 点起）抽中的现金奖合计。到门槛停抽奖现金（立即；机会和奖品都保留）。抽奖自己的每天现金预算也是 ¥150，这条是预算万一没挡住时的后备。",
    defaults: { alert: 120, action: 150, windowSec: 86400, do: "feature_lottery_cash", cancelSec: 0 }, triggers: ["monitor"],
    // one scope per Beijing day: yesterday's hit does not hide today's
    measure: (ctx) => [{ scopeType: "day", scopeId: dayOf(now()), value: lotteryCashYuan(ctx, beijingDayStart(now())) }] },
  { key: "self_collect_confirm_burst", kind: "breaker", group: "B2", title: "合作伙伴自有收款：确认太多", unit: "单",
    desc: "同一个合作伙伴 1 小时内自己确认了几单收款码订单（你在后台代为确认的不算）。到门槛停这个合作伙伴的自有收款（先给 2 分钟取消；他的主站收款订单不受影响）。",
    defaults: { alert: 6, action: 10, windowSec: 3600, do: "stop_agent_self_collect", cancelSec: 120 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => agentConfirms(ctx, since).map((r) => ({ scopeType: "agent", scopeId: String(r.a), value: r.n })) },
  { key: "self_collect_over_deposit", kind: "breaker", group: "B2", title: "合作伙伴自有收款：确认金额超过保证金", unit: "%",
    desc: "同一个合作伙伴 1 小时内自己确认的收款码订单金额，占他保证金的百分之几（没有保证金要求的合作伙伴不算）。到 100%（超过保证金）就停这个合作伙伴的自有收款（立即）。",
    defaults: { alert: 80, action: 100, windowSec: 3600, do: "stop_agent_self_collect", cancelSec: 0 }, triggers: ["monitor"],
    measure: (ctx, _r, since) => agentConfirms(ctx, since).flatMap((r) => {
      if (depositRequired(ctx, r.a) <= 0) return [];
      const fen = Number(r.fen ?? 0), held = depositLocked(ctx, r.a);
      // no deposit at all while one is required: counted as 10 times over
      const pct = held > 0 ? Math.round((fen / held) * 100) : fen > 0 ? 1000 : 0;
      return [{ scopeType: "agent", scopeId: String(r.a), value: pct, detail: { confirmedYuan: fen / 100, depositYuan: held / 100 } }];
    }) },
  // ---- 风控第 3 阶段：加分规则（付款后对这一单打分；先只记日志） ----
  { key: "score_ip_1h", kind: "score", group: "风控", title: "同一 IP 1 小时内 5 单以上", unit: "单",
    desc: "同一个 IP 1 小时内下单数达到门槛，这一单加分。", defaults: { alert: 0, action: 5, windowSec: 3600, do: "score", cancelSec: 0, points: 25 }, triggers: ["paid"],
    score: (ctx, r, o) => {
      if (!o.ip) return "";
      const n = one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM orders WHERE ip = ? AND created_at >= ? AND created_at <= ?", o.ip, Number(o.created_at) - r.window_sec * 1000, Number(o.created_at))?.n ?? 0;
      return n >= r.action_threshold ? `同一 IP 1 小时内 ${n} 单` : "";
    } },
  { key: "score_device_emails", kind: "score", group: "风控", title: "一个设备 24 小时内用了 3 个以上邮箱", unit: "个邮箱",
    desc: "同一个设备码 24 小时内出现的不同邮箱数达到门槛，这一单加分。", defaults: { alert: 0, action: 3, windowSec: 86400, do: "score", cancelSec: 0, points: 35 }, triggers: ["paid"],
    score: (ctx, r, o) => {
      if (!o.device_code) return "";
      const n = one<{ n: number }>(ctx, "SELECT COUNT(DISTINCT lower(email)) AS n FROM orders WHERE device_code = ? AND created_at >= ?", o.device_code, Number(o.created_at) - r.window_sec * 1000)?.n ?? 0;
      return n >= r.action_threshold ? `同一设备 24 小时内 ${n} 个邮箱` : "";
    } },
  { key: "score_blacklist_link", kind: "score", group: "风控", title: "和黑名单里的人用过同一个 IP", unit: "",
    desc: "这一单的 IP 在黑名单，或者 30 天内用这个 IP 下单的邮箱 / 设备在黑名单里，这一单加分。", defaults: { alert: 0, action: 1, windowSec: 30 * 86400, do: "score", cancelSec: 0, points: 25 }, triggers: ["paid"],
    score: (ctx, r, o) => {
      if (!o.ip) return "";
      const direct = one<{ n: number }>(ctx, "SELECT COUNT(*) AS n FROM blacklist WHERE type = 'ip' AND value = ?", o.ip)?.n ?? 0;
      if (direct > 0) return "IP 在黑名单";
      const linked = one<{ n: number }>(ctx,
        `SELECT COUNT(*) AS n FROM orders x JOIN blacklist b ON ((b.type = 'email' AND lower(b.value) = lower(x.email)) OR (b.type = 'device' AND b.value = x.device_code AND x.device_code != ''))
          WHERE x.ip = ? AND x.created_at >= ? AND x.id != ?`, o.ip, Number(o.created_at) - r.window_sec * 1000, o.id)?.n ?? 0;
      return linked > 0 ? "和黑名单里的人用过同一个 IP" : "";
    } },
  { key: "score_gibberish_email", kind: "score", group: "风控", title: "邮箱名像乱码", unit: "",
    desc: "邮箱 @ 前面像随手打的乱码（字母数字来回交错，或一长串没有元音），这一单加分。", defaults: { alert: 0, action: 1, windowSec: 0, do: "score", cancelSec: 0, points: 10 }, triggers: ["paid"],
    score: (_ctx, _r, o) => (looksGibberish(String(o.email ?? "")) ? "邮箱名像乱码" : "") },
  { key: "score_loyal", kind: "score", group: "风控", title: "老顾客：3 单以上已交付且从没退款", unit: "单",
    desc: "同一个邮箱已经交付过的单数达到门槛且从来没有退款，这一单减分。", defaults: { alert: 0, action: 3, windowSec: 0, do: "score", cancelSec: 0, points: -20 }, triggers: ["paid"],
    score: (ctx, r, o) => {
      const row = one<{ d: number; rf: number }>(ctx, "SELECT SUM(CASE WHEN status = '已交付' THEN 1 ELSE 0 END) AS d, SUM(CASE WHEN status = '已退款' THEN 1 ELSE 0 END) AS rf FROM orders WHERE lower(email) = lower(?) AND id != ?", o.email, o.id);
      return (row?.d ?? 0) >= r.action_threshold && (row?.rf ?? 0) === 0 ? `老顾客（已交付 ${row?.d} 单，没有退款）` : "";
    } },
  { key: "score_amount_vs_history", kind: "score", group: "风控", title: "金额超过这个顾客平均的 5 倍", unit: "倍",
    desc: "这一单金额超过同一邮箱以前付款订单平均金额的几倍（至少有 2 单历史才算），这一单加分。", defaults: { alert: 0, action: 5, windowSec: 0, do: "score", cancelSec: 0, points: 15 }, triggers: ["paid"],
    score: (ctx, r, o) => {
      const row = one<{ n: number; avg: number | null }>(ctx, "SELECT COUNT(*) AS n, AVG(payable_yuan) AS avg FROM orders WHERE lower(email) = lower(?) AND id != ? AND paid_at IS NOT NULL AND paid_at < ?", o.email, o.id, Number(o.paid_at ?? now()));
      if (!row || row.n < 2 || !row.avg || row.avg <= 0) return "";
      const x = Number(o.payable_yuan) / row.avg;
      return x > r.action_threshold ? `金额是平时的 ${x.toFixed(1)} 倍` : "";
    } },
];
const DEF_BY_KEY = new Map(RULE_DEFS.map((d) => [d.key, d] as const));
export const ruleDef = (key: string) => DEF_BY_KEY.get(key);

/** a@b: the local part looks typed at random (letters and digits flipping back and forth, or 6+ consonants in a row) */
export function looksGibberish(email: string): boolean {
  const local = email.trim().toLowerCase().split("@")[0] ?? "";
  if (local.length < 8 || !/^[a-z0-9]+$/.test(local)) return false;
  let flips = 0;
  for (let i = 1; i < local.length; i++) if (/\d/.test(local[i]!) !== /\d/.test(local[i - 1]!)) flips++;
  if (flips >= 4) return true;
  return /[bcdfghjklmnpqrstvwxz]{6,}/.test(local);
}

// ---- the table -----------------------------------------------------------------------------------

// once a minute per database (tests run several databases in one process)
const ensuredAt = new WeakMap<Database, number>();
/** Insert the rows a new RuleDef brings. */
export function ensureRuleRows(ctx: Ctx): void {
  const db = sq(ctx);
  if (now() - (ensuredAt.get(db) ?? 0) < 60_000) return;
  ensuredAt.set(db, now());
  const ins = db.query(`INSERT OR IGNORE INTO breaker_rules (key, kind, title, enabled, mode, alert_threshold, action_threshold, window_sec, action, cancel_window_sec, floor, multiplier, min_count, points, updated_at, updated_by)
    VALUES (?, ?, ?, 1, 'log', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'system')`);
  for (const d of RULE_DEFS) {
    const x = d.defaults;
    ins.run(d.key, d.kind, d.title, x.alert, x.action, x.windowSec, x.do, x.cancelSec, x.floor ?? 0, x.multiplier ?? 0, x.minCount ?? 0, x.points ?? 0, now());
    // once: a row nobody has touched goes live. updated_by then differs, so an owner who sets it back to log stays on log.
    if (d.liveInShops && isHostedShop()) db.query("UPDATE breaker_rules SET mode = 'live', title = ?, updated_by = 'system-2026-11-07', updated_at = ? WHERE key = ? AND mode = 'log' AND updated_by = 'system'").run(d.title, now(), d.key);
  }
}
export function loadRules(ctx: Ctx): RuleRow[] {
  ensureRuleRows(ctx);
  return q<RuleRow>(ctx, "SELECT * FROM breaker_rules ORDER BY kind, key");
}
export function loadRule(ctx: Ctx, key: string): RuleRow | null {
  ensureRuleRows(ctx);
  return one<RuleRow>(ctx, "SELECT * FROM breaker_rules WHERE key = ?", key);
}
export const autoLive = (ctx: Ctx) => settingRaw(ctx, "breaker_auto_enabled", "0").trim() === "1";
const isLive = (ctx: Ctx, r: RuleRow) => r.mode === "live" && (autoLive(ctx) || (isHostedShop() && !!ruleDef(r.key)?.liveInShops));

export type RulePatch = Partial<Pick<RuleRow, "enabled" | "mode" | "alert_threshold" | "action_threshold" | "window_sec" | "cancel_window_sec" | "floor" | "multiplier" | "min_count" | "points">>;
/** Edit one rule (the admin checked owner + step-up). Returns the refusal or "". */
export function updateRule(ctx: Ctx, key: string, patch: RulePatch, by: string): string {
  const before = loadRule(ctx, key);
  if (!before) return "rule_not_found: 没有这条规则";
  const def = ruleDef(key);
  const num = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
  if (patch.mode !== undefined && patch.mode !== "log" && patch.mode !== "live") return "rule_invalid: 模式只能是 log（只记日志）或 live（真执行）";
  if (patch.enabled !== undefined && patch.enabled !== 0 && patch.enabled !== 1) return "rule_invalid: 开关只能是 0 或 1";
  for (const k of ["alert_threshold", "action_threshold", "floor"] as const) if (patch[k] !== undefined && !num(patch[k], 0, 1e9)) return `rule_invalid: ${k} 要填不小于 0 的数字`;
  if (patch.multiplier !== undefined && !num(patch.multiplier, 0, 1000)) return "rule_invalid: 倍数要填 0 到 1000";
  if (patch.window_sec !== undefined && !num(patch.window_sec, 0, 90 * 86400)) return "rule_invalid: 时间窗要填 0 到 90 天的秒数";
  if (patch.cancel_window_sec !== undefined && !num(patch.cancel_window_sec, 0, 3600)) return "rule_invalid: 取消窗口要填 0 到 3600 秒";
  if (patch.min_count !== undefined && !num(patch.min_count, 0, 1e6)) return "rule_invalid: 最少单数要填不小于 0 的整数";
  if (patch.points !== undefined && !num(patch.points, -100, 100)) return "rule_invalid: 分数要填 -100 到 100";
  if (def?.kind === "score" && patch.mode === "live" && (patch.points ?? before.points) === 0) return "rule_invalid: 加分规则的分数是 0，改成真执行没有意义";
  const sets: string[] = [], vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) { if (v === undefined) continue; sets.push(`${k} = ?`); vals.push(v); }
  if (!sets.length) return "";
  sets.push("updated_at = ?", "updated_by = ?");
  vals.push(now(), by.slice(0, 120), key);
  sq(ctx).query(`UPDATE breaker_rules SET ${sets.join(", ")} WHERE key = ?`).run(...(vals as never[]));
  auditRow(ctx, by, "breaker.rule_updated", `rule:${key}`, { patch }, { operatorType: "owner", operatorId: by, before, after: loadRule(ctx, key) });
  return "";
}

// ---- thresholds ----------------------------------------------------------------------------------

const dayOf = (t: number) => new Date(t + 8 * 3600_000).toISOString().slice(0, 10); // Beijing day
function hist7Max(ctx: Ctx, key: string): number {
  const today = dayOf(now());
  const from = dayOf(now() - 7 * 86400_000);
  return Number(one<{ m: number | null }>(ctx, "SELECT MAX(max_value) AS m FROM breaker_rule_stats WHERE rule_key = ? AND day >= ? AND day < ?", key, from, today)?.m ?? 0);
}
/** 门槛 = max(固定下限, 过去 7 天同类最高值 × 倍数); without a multiplier it is the fixed number. */
export function actionThreshold(ctx: Ctx, r: RuleRow): number {
  if (r.multiplier > 0) {
    const def = ruleDef(r.key);
    const past = def?.history ? def.history(ctx, r) : hist7Max(ctx, r.key);
    return Math.max(r.floor > 0 ? r.floor : r.action_threshold, past * r.multiplier);
  }
  return r.action_threshold;
}
function noteStat(ctx: Ctx, key: string, value: number): void {
  sq(ctx).query("INSERT INTO breaker_rule_stats (rule_key, day, max_value) VALUES (?, ?, ?) ON CONFLICT(rule_key, day) DO UPDATE SET max_value = excluded.max_value WHERE excluded.max_value > max_value").run(key, dayOf(now()), value);
}

// ---- evaluation ----------------------------------------------------------------------------------

export type HitRow = { id: number; rule_key: string; mode: string; stage: string; scope_type: string; scope_id: string; value: number; threshold: number; detail_json: string; outcome: string; execute_at: number | null; decided_at: number | null; decided_by: string; created_at: number };
export type EvalSummary = { evaluated: number; hits: number; executed: number; pending: number; logged: number };

function recentHit(ctx: Ctx, r: RuleRow, m: Measure, stage: string): boolean {
  const win = Math.max(60, r.window_sec) * 1000;
  return !!one(ctx, `SELECT 1 FROM breaker_rule_hits WHERE rule_key = ? AND scope_type = ? AND scope_id = ? AND created_at >= ? AND (stage = ? OR stage = 'action') AND outcome != 'cancelled' LIMIT 1`, r.key, m.scopeType, m.scopeId, now() - win, stage)
    // a cancelled automatic trip is not re-proposed inside the same window either
    || !!one(ctx, `SELECT 1 FROM breaker_rule_hits WHERE rule_key = ? AND scope_type = ? AND scope_id = ? AND created_at >= ? AND outcome = 'cancelled' LIMIT 1`, r.key, m.scopeType, m.scopeId, now() - win);
}
function insertHit(ctx: Ctx, r: RuleRow, m: Measure, stage: string, threshold: number, outcome: string, executeAt: number | null = null): number {
  const row = sq(ctx).query("INSERT INTO breaker_rule_hits (rule_key, mode, stage, scope_type, scope_id, value, threshold, detail_json, outcome, execute_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .get(r.key, r.mode, stage, m.scopeType, m.scopeId, m.value, threshold, JSON.stringify(m.detail ?? {}), outcome, executeAt, now()) as { id: number };
  return row.id;
}
const scopeText = (m: { scopeType: string; scopeId: string }) => (m.scopeType === "site" ? "全站" : m.scopeType === "agent" ? `合作伙伴 #${m.scopeId}` : `${m.scopeType}:${m.scopeId}`);

/** Evaluate the breaker rules for one trigger (the monitor job: all of them). Never throws. */
export async function evaluateRules(ctx: Ctx, trigger: Trigger, hint?: EventPayload): Promise<EvalSummary> {
  const out: EvalSummary = { evaluated: 0, hits: 0, executed: 0, pending: 0, logged: 0 };
  let rules: RuleRow[] = [];
  try { rules = loadRules(ctx).filter((r) => r.enabled === 1 && r.kind === "breaker"); } catch { return out; }
  for (const r of rules) {
    const def = ruleDef(r.key);
    if (!def?.measure || !def.triggers.includes(trigger)) continue;
    out.evaluated++;
    try {
      const since = now() - Math.max(1, r.window_sec) * 1000;
      const ms = def.measure(ctx, r, since, hint);
      const th = actionThreshold(ctx, r);
      if (trigger === "monitor") noteStat(ctx, r.key, ms.reduce((a, m) => Math.max(a, m.value), 0));
      for (const m of ms) {
        const stage = m.force || m.value >= th ? "action" : r.alert_threshold > 0 && m.value >= r.alert_threshold ? "alert" : "";
        if (!stage || recentHit(ctx, r, m, stage)) continue;
        out.hits++;
        const res = await handleHit(ctx, r, def, m, stage, stage === "action" ? th : r.alert_threshold);
        if (res === "executed") out.executed++; else if (res === "pending") out.pending++; else if (res === "logged") out.logged++;
      }
    } catch (e) {
      console.error(`[breaker-rules] ${r.key} failed:`, e);
      try { auditRow(ctx, "system", "breaker.rule_failed", `rule:${r.key}`, { error: e instanceof Error ? e.message : String(e) }, { operatorType: "system" }); } catch { /* ignore */ }
    }
  }
  return out;
}

async function handleHit(ctx: Ctx, r: RuleRow, def: RuleDef, m: Measure, stage: string, threshold: number): Promise<string> {
  const what = `${def.title}（${scopeText(m)}）：${m.value}${def.unit}，门槛 ${threshold}${def.unit}`;
  if (!isLive(ctx, r) && !def.alwaysTells) {
    insertHit(ctx, r, m, stage, threshold, "logged");
    return "logged";
  }
  if (stage === "alert" || r.action === "alert") {
    insertHit(ctx, r, m, stage, threshold, "alerted");
    await emit(ctx, "breaker_rule", { subject: `【AI基地】熔断规则提醒：${def.title}`, body: `${what}\n现在只是提醒，没有自动处理。`, everyMin: stage === "action" && r.action === "alert" ? 0 : undefined });
    return "alerted";
  }
  if (r.cancel_window_sec > 0) {
    const executeAt = now() + r.cancel_window_sec * 1000;
    const id = insertHit(ctx, r, m, stage, threshold, "pending", executeAt);
    appendBreakerLog({ kind: "auto_pending", hit: id, rule: r.key, scope: scopeText(m), value: m.value, threshold });
    await emit(ctx, "breaker_auto", {
      subject: `【AI基地】${Math.round(r.cancel_window_sec / 60) || 1} 分钟后自动熔断：${def.title}`,
      body: `${what}\n将要：${ACTION_LABELS[r.action]}。\n${r.cancel_window_sec} 秒内没人取消就执行。要取消：点下面的「取消」按钮，或到后台「风控 › 紧急停止」取消。`,
      telegramButtons: [{ text: "取消这次自动熔断", data: `brk_cancel:${id}` }],
    });
    return "pending";
  }
  const id = insertHit(ctx, r, m, stage, threshold, "executed");
  sq(ctx).query("UPDATE breaker_rule_hits SET decided_at = ?, decided_by = 'system' WHERE id = ?").run(now(), id);
  await executeAction(ctx, r, def, m, id);
  return "executed";
}

/** Do what a live rule says (the caller decided it is due). */
async function executeAction(ctx: Ctx, r: RuleRow, def: RuleDef, m: { scopeType: string; scopeId: string; value: number }, hitId: number): Promise<string> {
  const by = `rule:${r.key}`;
  const reason = `${def.title}：${m.value}${def.unit}（规则 ${r.key}，命中 #${hitId}）`;
  const local = async (scope: LocalScope, id: string, action: "stop" | "hold" | "hide" = "stop", expiresAt: number | null = null) => {
    const t = await tripLocal(ctx, { scope, id, action, reason, source: "auto", by, ruleKey: r.key, expiresAt });
    return t.ok ? (t.already ? "already" : "tripped") : t.reason;
  };
  let result = "";
  switch (r.action) {
    case "site_level_2": {
      if (breakerLevel() >= 2) { result = "already"; break; }
      const c = await changeBreakerLevel(ctx, { level: 2, reason, by, via: "auto" });
      result = c.ok ? "level_2" : c.reason;
      break;
    }
    case "stop_spec": result = await local("spec", m.scopeId); break;
    case "hide_channel": result = await local("payment_instance", m.scopeId, "hide"); break;
    case "stop_coupon": result = await local("coupon", m.scopeId); break;
    case "stop_wholesaler": result = await local("wholesaler", m.scopeId); break;
    case "hold_person": result = await local("person", m.scopeId, "hold"); break;
    case "feature_refund": result = await local("feature", "refund"); break;
    case "feature_ai_chat": result = await local("feature", "ai_chat"); break;
    case "feature_non_order_email": result = await local("feature", "non_order_email"); break;
    case "feature_new_orders": result = await local("feature", "new_orders", "hold"); break;
    case "feature_order_surge": result = await local("feature", "order_surge"); break;
    case "feature_payout": result = await local("feature", "payout"); break;
    case "feature_lottery_cash": result = await local("feature", "lottery_cash"); break;
    case "stop_agent_self_collect": result = await local("agent_self_collect", m.scopeId); break;
    case "lock_login": result = await local("login", m.scopeId, "stop", now() + 30 * 60_000); break;
    case "freeze_admin":
      // the owner is never frozen; she is told instead
      if (m.scopeId.startsWith("owner:")) {
        await emit(ctx, "breaker_rule", { subject: `【AI基地】所有者账号资金操作很多`, body: `${reason}\n所有者不会被自动冻结。不是你本人在操作的话，请立刻换密码和验证器。`, everyMin: 0 });
        result = "owner_not_frozen";
      } else result = await local("admin_key", m.scopeId);
      break;
    default: result = "alert_only";
  }
  auditRow(ctx, "system", "breaker.auto_executed", `rule:${r.key}`, { hit: hitId, scope: scopeText(m), value: m.value, result }, { operatorType: "system" });
  appendBreakerLog({ kind: "auto_executed", hit: hitId, rule: r.key, scope: scopeText(m), result });
  return result;
}

/** Jobs (every minute): run the automatic trips whose cancel window is over. */
export async function executeDuePending(ctx: Ctx): Promise<number> {
  let n = 0;
  for (const h of q<HitRow>(ctx, "SELECT * FROM breaker_rule_hits WHERE outcome = 'pending' AND execute_at <= ? ORDER BY id", now())) {
    const r = loadRule(ctx, h.rule_key);
    const def = ruleDef(h.rule_key);
    // switched back to log mode (or the master switch off) during the window: not executed
    const stillLive = !!r && !!def && r.enabled === 1 && isLive(ctx, r);
    const claim = sq(ctx).query("UPDATE breaker_rule_hits SET outcome = ?, decided_at = ?, decided_by = 'system' WHERE id = ? AND outcome = 'pending'").run(stillLive ? "executed" : "cancelled", now(), h.id);
    if (claim.changes !== 1) continue;
    if (!stillLive) { auditRow(ctx, "system", "breaker.auto_dropped", `rule:${h.rule_key}`, { hit: h.id, why: "rule_not_live_anymore" }, { operatorType: "system" }); continue; }
    await executeAction(ctx, r!, def!, { scopeType: h.scope_type, scopeId: h.scope_id, value: h.value }, h.id);
    n++;
  }
  return n;
}

/** The owner (Telegram button or admin) cancels an automatic trip still in its window. */
export async function cancelHit(ctx: Ctx, id: number, by: string): Promise<string> {
  const h = one<HitRow>(ctx, "SELECT * FROM breaker_rule_hits WHERE id = ?", id);
  if (!h) return "没有这条自动熔断。";
  const r = sq(ctx).query("UPDATE breaker_rule_hits SET outcome = 'cancelled', decided_at = ?, decided_by = ? WHERE id = ? AND outcome = 'pending'").run(now(), by.slice(0, 120), id);
  if (r.changes !== 1) return h.outcome === "executed" ? "来不及了：这次自动熔断已经执行。解除请到后台。" : "这条已经处理过了。";
  auditRow(ctx, by, "breaker.auto_cancelled", `rule:${h.rule_key}`, { hit: id, scope: `${h.scope_type}:${h.scope_id}` }, { operatorType: "owner", operatorId: by });
  appendBreakerLog({ kind: "auto_cancelled", hit: id, rule: h.rule_key, by });
  await emit(ctx, "breaker", { subject: `【AI基地】已取消自动熔断：${ruleDef(h.rule_key)?.title ?? h.rule_key}`, body: `由 ${by} 在取消窗口内取消（命中 #${id}，${h.scope_type}:${h.scope_id}）。` });
  return "已取消，这次不会自动熔断。";
}
registerCancelButton((ctx, id, by) => cancelHit(ctx, id, by));

// ---- score rules (风控第 3 阶段) -------------------------------------------------------------------------

/** A paid order goes through the score rules: logged always; live rules add their points and may hold it. */
export async function scorePaidOrder(ctx: Ctx, orderId: string): Promise<{ added: number; reasons: string[] }> {
  const o = one<OrderRow>(ctx, "SELECT * FROM orders WHERE id = ?", orderId);
  if (!o) return { added: 0, reasons: [] };
  let added = 0;
  const reasons: string[] = [];
  for (const r of loadRules(ctx).filter((x) => x.enabled === 1 && x.kind === "score")) {
    const def = ruleDef(r.key);
    if (!def?.score) continue;
    let why = "";
    try { why = def.score(ctx, r, o); } catch (e) { console.error(`[breaker-rules] ${r.key} failed:`, e); continue; }
    if (!why) continue;
    const live = isLive(ctx, r);
    insertHit(ctx, r, { scopeType: "order", scopeId: orderId, value: r.points, detail: { why } }, "score", r.points, live ? "executed" : "logged");
    if (live) { added += r.points; reasons.push(`${why}（${r.points > 0 ? "+" : ""}${r.points}）`); }
  }
  if (added === 0) return { added, reasons };
  const before = Number(o.risk_score ?? 0);
  const score = Math.max(0, before + added);
  let old: string[] = [];
  try { old = JSON.parse(o.risk_reasons || "[]") as string[]; } catch { old = []; }
  sq(ctx).query("UPDATE orders SET risk_score = ?, risk_reasons = ? WHERE id = ?").run(score, JSON.stringify([...old, ...reasons]), orderId);
  auditRow(ctx, "system", "risk.rule_engine_scored", orderId, { before, after: score, reasons }, { operatorType: "system" });
  // now in the 人工审核 band (and was not before): hold it like enterPaidOne does
  if (riskBand(ctx, score) === "hold" && riskBand(ctx, before) !== "hold" && o.status === "已支付" && o.hold_status !== "risk_released") {
    addHold(ctx, { kind: "order", id: orderId }, { source: "risk", reason: `风险分 ${score}（规则引擎：${reasons.join("；")}）` });
    transition(ctx, "order", orderId, { from: ["已支付"], set: { fulfillmentStatus: "风控审核", holdStatus: "risk_pending", holdReason: `风险分 ${score}（规则引擎）` } });
    await emit(ctx, "risk_hold", { subject: `【AI基地】高风险订单待审核 ${orderId}`, body: `${o.spec_name}，¥${o.payable_yuan}，风险分 ${before} → ${score}。${reasons.join("；")}\n钱已收到，没有发货。请到后台核对后放行或退款。`, todo: { orderId, title: `高风险订单待审核 ${orderId}`, detail: reasons.join("；"), pinned: true, escalated: true } });
  }
  return { added, reasons };
}

// ---- events (core/events.ts): the rules that watch a sub-order event run right away ----------------

on("paid", "breaker_rules", async (ctx, p) => {
  if (p.ref?.kind === "order") await scorePaidOrder(ctx, p.ref.id);
  await evaluateRules(ctx, "paid", p);
});
on("delivered", "breaker_rules", async (ctx, p) => { await evaluateRules(ctx, "delivered", p); });
on("refunded", "breaker_rules", async (ctx, p) => { await evaluateRules(ctx, "refunded", p); });

// ---- weekly report (Monday 09:00 Beijing) ----------------------------------------------------------

export function weeklyReport(ctx: Ctx, days = 7): { rows: { key: string; title: string; mode: string; logged: number; alerted: number; executed: number; cancelled: number; pending: number; maxValue: number }[]; text: string } {
  const since = now() - days * 86400_000;
  // 「本来会触发」 counts the action stage (and score hits); reaching only the alert threshold is not a trigger
  const stats = q<{ k: string; o: string; n: number; mx: number }>(ctx, "SELECT rule_key AS k, outcome AS o, COUNT(*) AS n, MAX(value) AS mx FROM breaker_rule_hits WHERE created_at >= ? AND (outcome != 'logged' OR stage != 'alert') GROUP BY rule_key, outcome", since);
  const rows = loadRules(ctx).map((r) => {
    const mine = stats.filter((s) => s.k === r.key);
    const c = (o: string) => mine.find((s) => s.o === o)?.n ?? 0;
    return { key: r.key, title: ruleDef(r.key)?.title ?? r.title, mode: r.mode, logged: c("logged"), alerted: c("alerted"), executed: c("executed"), cancelled: c("cancelled"), pending: c("pending"), maxValue: mine.reduce((a, s) => Math.max(a, Number(s.mx ?? 0)), 0) };
  });
  const hit = rows.filter((r) => r.logged + r.alerted + r.executed + r.cancelled > 0);
  const lines = hit.length
    ? hit.map((r) => `· ${r.title}：${r.mode === "log" ? `本来会触发 ${r.logged} 次（只记日志）` : `提醒 ${r.alerted}，执行 ${r.executed}，取消 ${r.cancelled}`}`)
    : ["这一周没有任何规则到门槛。"];
  const text = `过去 ${days} 天熔断规则的命中情况：\n${lines.join("\n")}\n\n总开关（自动熔断真的执行）：${autoLive(ctx) ? "开" : "关"}。规则在后台「安全和系统 › 紧急熔断 › 规则」逐条改成「真执行」。`;
  return { rows, text };
}
export async function sendWeeklyReport(ctx: Ctx): Promise<string> {
  const r = weeklyReport(ctx);
  await emit(ctx, "breaker_weekly", { subject: "【AI基地】熔断规则周报", body: r.text });
  return r.text;
}

// ---- the monitor job's heartbeat (the web server alerts when it stops) --------------------------------

export const HEARTBEAT_KEY = "breaker_monitor_heartbeat";
/** Web server, every minute: the monitor has not run for 5 minutes while its job is switched on → alert. */
export async function checkMonitorHeartbeat(ctx: Ctx): Promise<boolean> {
  try {
    const hb = Number(one<{ value: string }>(ctx, "SELECT value FROM job_state WHERE key = ?", HEARTBEAT_KEY)?.value ?? 0);
    if (!hb) return false; // the jobs process never ran it (a fresh install, tests)
    const job = one<{ enabled: number }>(ctx, "SELECT enabled FROM jobs WHERE key = 'breaker-monitor'");
    if (!job || job.enabled !== 1) return false;
    if (now() - hb <= 5 * 60_000) return false;
    await emit(ctx, "breaker_monitor_stale", { subject: "【AI基地】熔断巡检 5 分钟没有运行", body: `上次运行：${new Date(hb).toISOString()}。自动熔断规则现在不会被检查。请看服务器上的 aiqq-jobs 服务是不是停了。`, todo: { title: "熔断巡检没在跑", detail: "aiqq-jobs 服务可能停了", pinned: true, escalated: true } });
    return true;
  } catch {
    return false;
  }
}

export type { Feature };
