/**
 * AnimePahe proxy — Deno Deploy
 *
 * Deploy at: https://dash.deno.com
 * Set as entrypoint: deno_worker.ts
 *
 * Usage:
 *   GET <deploy-url>?url=<encoded-target>&referer=<encoded-referer>
 *   GET <deploy-url>?health=1
 *   GET <deploy-url>?debug=1&url=<encoded-target>
 */

const CHROME_VERSION = "136";
const UA    = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION}.0.0.0 Safari/537.36`;
const CH_UA = `"Chromium";v="${CHROME_VERSION}", "Google Chrome";v="${CHROME_VERSION}", "Not.A/Brand";v="99"`;

const MIRRORS = [
  "https://animepahe.pw",
  "https://animepahe.ru",
  "https://animepahe.org",
  "https://animepahe.com",
];

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin":   "*",
    "Access-Control-Allow-Methods":  "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers":  "Range, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
  };
}

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function buildUpstreamHeaders(targetUrl: URL, referer: string): Record<string, string> {
  const refOrigin = (() => { try { return new URL(referer).origin; } catch { return "https://animepahe.pw"; } })();
  const isApi = targetUrl.pathname.includes("/api") || targetUrl.search.includes("m=");

  const headers: Record<string, string> = {
    "Referer":            referer,
    "Origin":             refOrigin,
    "User-Agent":         UA,
    "Accept-Language":    "en-US,en;q=0.9",
    "Accept-Encoding":    "gzip, deflate, br",
    "sec-ch-ua":          CH_UA,
    "sec-ch-ua-mobile":   "?0",
    "sec-ch-ua-platform": '"Windows"',
    "Cookie":             "__ddg1_=;__ddg2_=",
  };

  if (isApi) {
    headers["Accept"]           = "application/json, text/javascript, */*; q=0.01";
    headers["X-Requested-With"] = "XMLHttpRequest";
    headers["Sec-Fetch-Dest"]   = "empty";
    headers["Sec-Fetch-Mode"]   = "cors";
    headers["Sec-Fetch-Site"]   = "same-origin";
  } else {
    headers["Accept"]                    = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
    headers["Sec-Fetch-Dest"]            = "document";
    headers["Sec-Fetch-Mode"]            = "navigate";
    headers["Sec-Fetch-Site"]            = "same-origin";
    headers["Upgrade-Insecure-Requests"] = "1";
  }

  return headers;
}

async function proxyFetch(target: string, referer: string): Promise<Response> {
  const targetUrl = new URL(target);
  const headers = buildUpstreamHeaders(targetUrl, referer);

  const RETRY_ON = new Set([429, 503]);
  let upstream!: Response;

  for (let attempt = 0; attempt <= 3; attempt++) {
    upstream = await fetch(target, { method: "GET", headers, redirect: "follow" });
    if (!RETRY_ON.has(upstream.status) || attempt >= 3) break;
    await upstream.arrayBuffer().catch(() => {});
    await new Promise(r => setTimeout(r, 600 * Math.pow(2, attempt)));
  }

  return upstream;
}

Deno.serve(async (request: Request): Promise<Response> => {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const target     = url.searchParams.get("url");
  const referer    = url.searchParams.get("referer") || "https://animepahe.pw/";
  const isDebug    = url.searchParams.has("debug");

  // Simple health check
  if (!target && !url.searchParams.has("health")) {
    return jsonResponse({ status: "Deno proxy is alive! Pass ?url= to proxy a request." });
  }

  // Deep health check
  if (url.searchParams.has("health")) {
    const results = await Promise.all(MIRRORS.map(async (mirror) => {
      const probeUrl = `${mirror}/api?m=search&q=naruto`;
      const start = Date.now();
      try {
        const headers = buildUpstreamHeaders(new URL(probeUrl), `${mirror}/`);
        const r = await fetch(probeUrl, {
          headers,
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        const ms = Date.now() - start;
        const body = await r.text().catch(() => "");
        const isDdosGuard = /ddos-guard|checking your browser|just a moment|turnstile/i.test(body);
        const isJson = body.trimStart().startsWith("{") || body.trimStart().startsWith("[");
        let preview: unknown;
        if (isJson) {
          try {
            const parsed = JSON.parse(body);
            preview = Array.isArray(parsed)
              ? `[array of ${parsed.length}]`
              : { keys: Object.keys(parsed), total: (parsed as Record<string, unknown>).total ?? "?" };
          } catch { preview = body.slice(0, 200); }
        } else {
          preview = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
        }
        return { mirror, status: r.status, ok: r.status === 200 && isJson, ddos_guard: isDdosGuard, ms, preview };
      } catch (e) {
        return { mirror, status: "error", ok: false, error: (e as Error).message, ms: Date.now() - start };
      }
    }));

    const anyOk = results.some(r => r.ok);
    return jsonResponse({
      runtime: "deno",
      chrome_version: CHROME_VERSION,
      upstream_reachable: anyOk,
      mirrors: results,
    }, anyOk ? 200 : 503);
  }

  // Validate target
  let targetUrl: URL;
  try {
    targetUrl = new URL(target!);
  } catch {
    return jsonResponse({ error: "Invalid ?url parameter" }, 400);
  }

  try {
    const upstream = await proxyFetch(targetUrl.toString(), referer);

    // Debug mode — render raw upstream response so you can see exactly what
    // animepahe is returning to Deno's IPs
    if (isDebug) {
      const bodyText = await upstream.text().catch(() => "(failed to read body)");
      const headersObj: Record<string, string> = {};
      upstream.headers.forEach((v, k) => { headersObj[k] = v; });
      return new Response(
        `<!-- DENO PROXY DEBUG -->\n<!-- Status: ${upstream.status} ${upstream.statusText} -->\n<!-- Headers: ${JSON.stringify(headersObj, null, 2)} -->\n\n${bodyText}`,
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", ...corsHeaders() } }
      );
    }

    // 403 — return structured JSON so animepahe.js can read upstream_status
    if (upstream.status === 403) {
      const bodyText = await upstream.text().catch(() => "");
      const isDdosGuard = /ddos-guard|checking your browser|just a moment|turnstile/i.test(bodyText);
      return jsonResponse({
        error: isDdosGuard
          ? "DDoS-Guard JS challenge — Deno IPs may be blocked by upstream"
          : "Upstream returned 403 Forbidden",
        upstream_status: 403,
        ddos_guard: isDdosGuard,
      }, 403);
    }

    // Pass through with CORS headers
    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.set("Access-Control-Allow-Origin", "*");
    responseHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    responseHeaders.set("Access-Control-Allow-Headers", "Range, Content-Type");
    responseHeaders.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");

    return new Response(upstream.body, {
      status:  upstream.status,
      headers: responseHeaders,
    });

  } catch (err) {
    return jsonResponse({ error: (err as Error).message, target }, 500);
  }
});
