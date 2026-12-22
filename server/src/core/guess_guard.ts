// 防猜密码 (2026-11-09, after the attack on another 发卡 shop, 天策: docs/refactor/guess-guard-2026-11-09.md).
//
// The per-IP limit in server.ts stops one address; an attacker who rotates addresses walks past it. This adds
// what does not care about the address:
//   - logins (authLogin): one account, 5 wrong in 30 minutes → that account is locked until the oldest of
//     them is 30 minutes old; the whole site, 40 wrong in 10 minutes → new logins pause. A browser that has
//     logged in to that account before (the signed sa_dev cookie) still gets in, with its own limit, so
//     someone guessing cannot lock the owner out of a browser they already use.
//   - 查单密码 (the order lookup password): one email or one order, 10 wrong in an hour → locked for that
//     hour; the whole site, 200 wrong in an hour → strict mode: an address that has guessed wrong once
//     waits out the hour (a customer who types the right password the first time never notices).
// Counted in memory per process (each hosted shop is its own process); a restart forgets, which an attacker
// cannot cause. Every check also counts the guesses still running, so 100 sent at once cannot all slip
// through before the first answer is counted.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** timestamps per key inside a moving window */
export class HitWindow {
  private readonly hits = new Map<string, number[]>();
  constructor(readonly ms: number) {}
  private live(key: string, t: number): number[] {
    const kept = (this.hits.get(key) ?? []).filter((x) => t - x < this.ms);
    if (kept.length) this.hits.set(key, kept);
    else this.hits.delete(key);
    return kept;
  }
  count(key: string, t = Date.now()): number {
    return this.live(key, t).length;
  }
  /** the oldest hit still inside the window (0 = none) */
  oldest(key: string, t = Date.now()): number {
    return this.live(key, t)[0] ?? 0;
  }
  add(key: string, t = Date.now()): number {
    this.hits.set(key, [...this.live(key, t), t]);
    if (this.hits.size > 50_000) for (const k of [...this.hits.keys()]) this.live(k, t);
    return t;
  }
  removeOne(key: string, stamp: number): void {
    const cur = this.hits.get(key);
    if (!cur) return;
    const i = cur.lastIndexOf(stamp);
    if (i >= 0) cur.splice(i, 1);
    if (!cur.length) this.hits.delete(key);
  }
  clear(key: string): void {
    this.hits.delete(key);
  }
}

export type GuardLimits = {
  ipMax: number; ipMs: number;
  loginAccountMax: number; loginAccountMs: number;
  loginSiteMax: number; loginSiteMs: number;
  loginDeviceMax: number;
  lookupKeyMax: number; lookupKeyMs: number;
  lookupSiteMax: number;
};
const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
};
export function limitsFromEnv(env: Record<string, string | undefined> = process.env): GuardLimits {
  return {
    ipMax: num(env.SA_RATE_LIMIT_MAX, 30), ipMs: 5 * 60_000,
    loginAccountMax: num(env.SA_LOGIN_ACCOUNT_MAX, 5), loginAccountMs: 30 * 60_000,
    loginSiteMax: num(env.SA_LOGIN_SITE_MAX, 40), loginSiteMs: 10 * 60_000,
    loginDeviceMax: num(env.SA_LOGIN_DEVICE_MAX, 10),
    lookupKeyMax: num(env.SA_LOOKUP_KEY_MAX, 10), lookupKeyMs: 60 * 60_000,
    lookupSiteMax: num(env.SA_LOOKUP_SITE_MAX, 200),
  };
}

/** the account a login names: identity + login, as authLogin finds it (trimmed, lower case) */
export function loginAccount(args: Record<string, unknown>): string {
  const identity = typeof args.identity === "string" ? args.identity.trim().toLowerCase() : "";
  const login = typeof args.login === "string" ? args.login.trim().toLowerCase() : "";
  return identity && login ? `${identity}:${login.slice(0, 200)}` : "";
}
/** the email and the order a 查单密码 guess is aimed at */
export function lookupTargets(args: Record<string, unknown>): string[] {
  const str = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase().slice(0, 200) : "");
  const email = str(args.email) || str(args.currentEmail);
  const order = str(args.orderId) || str(args.bundleId) || str(args.id);
  return [email ? `e:${email}` : "", order ? `o:${order}` : ""].filter(Boolean);
}

// ---- the trusted-browser cookie --------------------------------------------------------------------------
export const DEVICE_COOKIE = "sa_dev";
export const DEVICE_DAYS = 180;
const accountTag = (account: string) => createHash("sha256").update(`acct:${account}`).digest("base64url").slice(0, 22);
/** HMAC key: from SA_ENCRYPTION_KEY like the pay hand-off key; without one (tests, dev) a key for this process only */
export function deviceKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = (env.SA_ENCRYPTION_KEY ?? "").trim();
  const enc = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  const base = enc.length === 32 ? enc : env.SA_PEPPER_SECRET ? Buffer.from(env.SA_PEPPER_SECRET, "utf8") : (processKey ??= randomBytes(32));
  return createHmac("sha256", base).update("login-device-v1").digest();
}
let processKey: Buffer | undefined;
const sign = (key: Buffer, body: string) => createHmac("sha256", key).update(body).digest("base64url");
/** a new token for this account: tag.issued.random.mac */
export function makeDeviceToken(key: Buffer, account: string, t = Date.now()): string {
  const body = `${accountTag(account)}.${t.toString(36)}.${randomBytes(9).toString("base64url")}`;
  return `${body}.${sign(key, body)}`;
}
/** the device id (its random part) when the cookie holds a valid token for this account, else "" */
export function deviceFor(key: Buffer, cookieHeader: string | null, account: string, t = Date.now()): string {
  if (!account) return "";
  const m = new RegExp(`(?:^|;\\s*)${DEVICE_COOKIE}=([A-Za-z0-9_.-]{20,200})`).exec(cookieHeader ?? "");
  if (!m) return "";
  const parts = m[1]!.split(".");
  if (parts.length !== 4) return "";
  const [tag, issued, rnd, mac] = parts as [string, string, string, string];
  const want = Buffer.from(sign(key, `${tag}.${issued}.${rnd}`));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return "";
  if (tag !== accountTag(account)) return "";
  const at = parseInt(issued, 36);
  if (!Number.isFinite(at) || at > t + 60_000 || t - at > DEVICE_DAYS * 86_400_000) return "";
  return rnd;
}
export function deviceCookieHeader(token: string, secure: boolean): string {
  return `${DEVICE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_DAYS * 86_400}${secure ? "; Secure" : ""}`;
}

// ---- one request ------------------------------------------------------------------------------------------
export const LOGIN_LOCKED = "account_locked: 这个账号登录错太多次，暂时锁住了（最长 30 分钟）。用以前登录成功过的浏览器可以照常登录。";
export const LOGIN_PAUSED = "login_paused: 最近有人在大量试密码，新设备暂停登录（最长 10 分钟）。用以前登录成功过的浏览器可以照常登录。";
export const LOOKUP_LOCKED = "这个订单（或邮箱）的查单密码错太多次，请 1 小时后再试。订单信息在下单时收到的邮件里也有。";
export const LOOKUP_STRICT = "最近有人在大量试查单密码，你所在的网络已经错过一次，请 1 小时后再试。订单信息在下单时收到的邮件里也有。";

export type GuardEvent =
  | { kind: "login_site_paused"; failures: number }
  | { kind: "login_account_locked"; account: string; failures: number }
  | { kind: "lookup_strict"; failures: number }
  | { kind: "lookup_target_locked"; target: string; failures: number };
export type Refusal = { login: string } | { http429: string };
export type Outcome = { ipFailed: boolean; loginFailed: boolean; loginOk: boolean; wrongSecret: boolean };
type Held = { w: HitWindow; key: string; stamp: number; keepOn: keyof Outcome };

export class GuessGuard {
  readonly ip: HitWindow;
  readonly loginAccounts: HitWindow;
  readonly loginSite: HitWindow;
  readonly loginDevices: HitWindow;
  readonly lookupTargets: HitWindow;
  readonly lookupSite: HitWindow;
  readonly lookupIps: HitWindow;
  constructor(readonly limits: GuardLimits = limitsFromEnv()) {
    this.ip = new HitWindow(limits.ipMs);
    this.loginAccounts = new HitWindow(limits.loginAccountMs);
    this.loginSite = new HitWindow(limits.loginSiteMs);
    this.loginDevices = new HitWindow(limits.loginAccountMs);
    this.lookupTargets = new HitWindow(limits.lookupKeyMs);
    this.lookupSite = new HitWindow(limits.lookupKeyMs);
    this.lookupIps = new HitWindow(limits.lookupKeyMs);
  }

  /**
   * Before the action runs. ipKey: the per-IP bucket ("" = none); reserveIp: count it while running (password
   * actions; not the shared "key|ip" bucket that a busy admin page fills with parallel calls).
   * login: the account this authLogin names and the trusted-browser id for it ("" = none).
   * lookup: the email / order this 查单密码 guess is aimed at, with the caller's address.
   */
  begin(o: { ipKey: string; reserveIp: boolean; login?: { account: string; device: string }; lookup?: { targets: string[]; ip: string } }, t = Date.now()): Ticket {
    const L = this.limits;
    if (o.ipKey && this.ip.count(o.ipKey, t) >= L.ipMax) return new Ticket(this, { http429: "" }, [], o.login?.account ?? "");
    const held: Held[] = [];
    const hold = (w: HitWindow, key: string, keepOn: keyof Outcome) => held.push({ w, key, stamp: w.add(key, t), keepOn });
    if (o.login && o.login.account) {
      const { account, device } = o.login;
      if (device) {
        // a browser that logged in here before: its own limit, never the account lock or the site pause
        if (this.loginDevices.count(device, t) >= L.loginDeviceMax) return new Ticket(this, { login: LOGIN_LOCKED }, [], account);
        hold(this.loginDevices, device, "loginFailed");
      } else {
        if (this.loginSite.count("site", t) >= L.loginSiteMax) return new Ticket(this, { login: LOGIN_PAUSED }, [], account);
        if (this.loginAccounts.count(account, t) >= L.loginAccountMax) return new Ticket(this, { login: LOGIN_LOCKED }, [], account);
        hold(this.loginAccounts, account, "loginFailed");
      }
      hold(this.loginSite, "site", "loginFailed");
    }
    if (o.lookup) {
      for (const k of o.lookup.targets) if (this.lookupTargets.count(k, t) >= L.lookupKeyMax) return this.refuse({ http429: LOOKUP_LOCKED }, held);
      const ipTag = o.lookup.ip || "unknown";
      if (this.lookupSite.count("site", t) >= L.lookupSiteMax && this.lookupIps.count(ipTag, t) >= 1) return this.refuse({ http429: LOOKUP_STRICT }, held);
      for (const k of o.lookup.targets) hold(this.lookupTargets, k, "wrongSecret");
      hold(this.lookupSite, "site", "wrongSecret");
    }
    if (o.ipKey && o.reserveIp) hold(this.ip, o.ipKey, "ipFailed");
    // the address's own wrong guesses are added after the answer, never reserved: the order page asks for normal and
    // GPT orders at the same moment, and in strict mode the second must not be refused because of the first
    return new Ticket(this, null, held, o.login?.account ?? "", o.ipKey && !o.reserveIp ? o.ipKey : "", o.lookup ? o.lookup.ip || "unknown" : "");
  }
  private refuse(r: Refusal, held: Held[]): Ticket {
    for (const h of held) h.w.removeOne(h.key, h.stamp);
    return new Ticket(this, r, [], "");
  }
}

export class Ticket {
  private kept = new Set<Held>();
  private settled = false;
  private events: GuardEvent[] = [];
  constructor(private readonly g: GuessGuard, readonly refusal: Refusal | null, private readonly held: Held[], private readonly account: string, private readonly lateIpKey = "", private readonly lookupIp = "") {}
  /** after the action: which reservations stay as failures; returns what crossed a line (for alerts) */
  settle(out: Outcome, t = Date.now()): GuardEvent[] {
    if (this.refusal || this.settled) return [];
    this.settled = true;
    const L = this.g.limits;
    for (const h of this.held) if (out[h.keepOn]) this.kept.add(h);
    if (out.ipFailed && this.lateIpKey) this.g.ip.add(this.lateIpKey, t);
    if (out.wrongSecret && this.lookupIp) this.g.lookupIps.add(this.lookupIp, t);
    if (out.loginOk && this.account) this.g.loginAccounts.clear(this.account);
    // this request's failure took the count to the line (alerts are throttled per kind, so a few more are harmless)
    const crossed = (w: HitWindow, key: string, max: number) => this.held.some((h) => h.w === w && h.key === key && this.kept.has(h)) && w.count(key, t) >= max;
    if (out.loginFailed) {
      if (crossed(this.g.loginSite, "site", L.loginSiteMax)) this.events.push({ kind: "login_site_paused", failures: L.loginSiteMax });
      if (this.account && crossed(this.g.loginAccounts, this.account, L.loginAccountMax)) this.events.push({ kind: "login_account_locked", account: this.account, failures: L.loginAccountMax });
    }
    if (out.wrongSecret) {
      if (crossed(this.g.lookupSite, "site", L.lookupSiteMax)) this.events.push({ kind: "lookup_strict", failures: L.lookupSiteMax });
      for (const h of this.held) if (h.w === this.g.lookupTargets && crossed(h.w, h.key, L.lookupKeyMax)) this.events.push({ kind: "lookup_target_locked", target: h.key, failures: L.lookupKeyMax });
    }
    return this.events;
  }
  /** always, in a finally: gives back every reservation that did not turn into a failure */
  end(): void {
    for (const h of this.held) if (!this.kept.has(h)) h.w.removeOne(h.key, h.stamp);
  }
}
