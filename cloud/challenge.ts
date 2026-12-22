// Temporary public widget test. No shop data, administrative keys or cookies.
export async function challenge(req: Request, env: any) {
  const url = new URL(req.url);
  if (
    url.hostname !== "qzhan-spinor-stage.spinor-46e.workers.dev" ||
    Date.now() > Number(env.CHECK_UNTIL) ||
    !env.CHECK_UNTIL ||
    !env.CHECK_SECRET ||
    !/^[a-zA-Z0-9_-]+$/.test(env.CHECK_SITE || "")
  )
    return new Response("closed", { status: 404 });
  const nonce = crypto.randomUUID();
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "text/html; charset=UTF-8",
    "X-Robots-Tag": "noindex",
    "Content-Security-Policy":
      "default-src 'none'; frame-src https://challenges.cloudflare.com; script-src 'nonce-" +
      nonce +
      "' https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  };
  const html = (message: string) =>
    new Response(
      `<!doctype html><html lang=zh-CN><meta charset=UTF-8><meta name=viewport content="width=device-width, initial-scale=1"><title>Spinor AI · 上线前验证</title><style>body{background:#121216;color:#fafafa;font:16px/1.6 system-ui;margin:12vh auto;max-width:430px;padding:16px}small{color:#e8c269;letter-spacing:.14em}button{background:#ebc76e;border:0;border-radius:10px;padding:14px 32px;margin:20px 0;font-weight:bold;font-size:16px}</style><small>SPINOR AI</small><h2>上线前人机验证</h2>${message}</html>`,
      { headers },
    );
  if (req.method === "GET")
    return html(`<p>请在下方完成验证，成功后将自动提交。此页不会下单或收款。</p>
 <div id="widget"></div><p id="state" role="status">正在加载 Cloudflare 验证…</p>
 <form id="verify" method="POST"><input type="hidden" name="cf-turnstile-response" id="proof"></form>
 <script nonce="${nonce}">
 const msg=document.getElementById("state"),say=t=>{msg.textContent=t}
 const timer=setTimeout(()=>say("验证组件未加载。请在正常浏览器打开此页，检查 challenges.cloudflare.com 是否可访问。"),15000)
 window.ready=function(){
   clearTimeout(timer);say("请等待验证完成，如有复选框请勾选。")
   turnstile.render("#widget",{sitekey:"${env.CHECK_SITE}",action:"stage_check",size:"flexible",callback:t=>{
     say("正在核对结果…");document.getElementById("proof").value=t;document.getElementById("verify").submit()
   },"error-callback":c=>{say("验证失败，错误码 "+c+"。请刷新页面重试。");return true},"timeout-callback":()=>say("验证超时，请刷新页面。")})
 }
 </script><script nonce="${nonce}" src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=ready&amp;render=explicit" defer></script>`);
  if (
    req.method !== "POST" ||
    req.headers.get("origin") !== url.origin ||
    !/^\d{1,4}$/.test(req.headers.get("content-length") || "")
  )
    return new Response("invalid", { status: 400 });
  const token = (await req.formData()).get("cf-turnstile-response");
  if (typeof token !== "string" || !token || token.length > 2048) return html("请返回，等验证完成后再提交。");
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret: env.CHECK_SECRET, response: token }),
    signal: AbortSignal.timeout(10000),
  });
  const result: any = await response.json();
  if (!result.success || result.hostname !== url.hostname || result.action !== "stage_check")
    return html("未通过，请返回刷新页面重试。");
  const saved = await env.SHOP.getByName("stage").fetch("https://internal.invalid/__verified", { method: "POST" });
  return html(saved.ok ? "验证成功。可以关闭此页面。" : "保存失败，请重新验证。");
}
