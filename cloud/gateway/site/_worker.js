// External DNS entry. The Pages hostname remains private even after cutover.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const preview = url.hostname === "qzhan-spinor.pages.dev";
    if (!env.SHOP || !env.GATEWAY_KEY || env.GATEWAY_KEY.length < 40)
      return new Response("not ready", { status: 503 });
    if (preview) {
      if (!env.PREVIEW_KEY || request.headers.get("X-Qzhan-Preview") !== env.PREVIEW_KEY)
        return new Response("private", { status: 403 });
    } else if (url.hostname !== "ai.spinor4d.com") return new Response("unknown host", { status: 404 });
    if (url.protocol !== "https:") {
      url.protocol = "https:";
      return Response.redirect(url, 308);
    }
    if (url.pathname.startsWith("/__")) return new Response("not found", { status: 404 });
    url.host = "ai.spinor4d.com";
    const req = new Request(url, request);
    req.headers.delete("X-Qzhan-Preview");
    req.headers.delete("X-Qzhan-Staging");
    req.headers.set("X-Qzhan-Gateway", env.GATEWAY_KEY);
    return env.SHOP.fetch(req);
  },
};
