import http from "node:http"
import { buildLiveSnapshot, executeMcpTool, handleJsonRpcMessage } from "./mcp.mjs"

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
  })
  res.end(JSON.stringify(data, null, 2))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on("data", (chunk) => {
      bytes += chunk.length
      if (bytes > 262144) {
        reject(new Error("Request body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>BaseStock Guard · Agentic Stock Finance</title>
  <style>
    :root { color-scheme: dark; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    body { margin: 0; padding: 24px; background: #0a0f18; color: #e2e8f0; }
    h1 { margin: 0 0 6px; font-size: 20px; color: #38bdf8; }
    .sub { color: #94a3b8; font-size: 13px; margin-bottom: 18px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; margin-bottom: 18px; }
    .card { background: #111827; border: 1px solid #1e293b; border-radius: 8px; padding: 12px; }
    .k { font-size: 11px; color: #94a3b8; text-transform: uppercase; }
    .v { font-size: 18px; font-weight: 700; margin-top: 4px; color: #f8fafc; }
    .bar { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
    input, button { background: #0f172a; border: 1px solid #334155; color: #f8fafc; padding: 8px 12px; border-radius: 6px; font-family: inherit; }
    button { background: #0284c7; border-color: #0284c7; cursor: pointer; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; background: #111827; border: 1px solid #1e293b; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #1e293b; text-align: left; }
    th { color: #94a3b8; font-weight: 600; }
    .pass { color: #34d399; } .warn { color: #fbbf24; } .bad { color: #f87171; }
    pre { background: #0f172a; border: 1px solid #1e293b; padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 12px; }
  </style>
</head>
<body>
  <h1>BaseStock Guard · Chainlink NAV &amp; Multiplier Verifier</h1>
  <div class="sub">Zero-key pre-trade oracle + corporate-action safety layer for Coinbase Tokenized Stocks on Base (Chain 8453) · MCP endpoint: <code>POST /mcp</code></div>
  <div class="grid" id="stats"></div>
  <div class="bar">
    <input id="sym" placeholder="Check stock guardrail (e.g. NVDAc, SNDKc)" value="SNDKc" />
    <button id="checkBtn">Run Pre-Trade Guardrail</button>
    <button id="refreshBtn">Refresh Live Chainlink Feeds</button>
  </div>
  <pre id="guardOut">Click "Run Pre-Trade Guardrail" to test agent safety checks...</pre>
  <table>
    <thead>
      <tr>
        <th>Ticker</th><th>Issuer</th><th>Token Supply</th><th>Multiplier</th><th>Share Equiv</th><th>Chainlink NAV</th><th>Age</th><th>Implied Value</th><th>Verdict</th>
      </tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>
  <script>
    async function load() {
      const res = await fetch('/api/stocks?onlyWithNav=false&top=40');
      const data = await res.json();
      const s = data.summary || {};
      document.getElementById('stats').innerHTML = [
        ['Live Tokens', s.totalTokensScanned ?? 0],
        ['Chainlink NAV Feeds', s.verifiedNavLive ?? 0],
        ['Multiplier-Adjusted', s.multiplierAdjustedCount ?? 0],
        ['Implied Onchain Value', '$' + Number(s.totalImpliedOnchainUsd || 0).toLocaleString()]
      ].map(([k, v]) => '<div class="card"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>').join('');
      document.getElementById('rows').innerHTML = (data.stocks || []).map(r => {
        const cls = r.agentVerdict === 'TRADE_READY' ? 'pass' : (r.agentVerdict === 'NO_ORACLE_FEED' ? 'warn' : 'bad');
        return '<tr><td><b>' + r.symbol + '</b></td><td>' + r.name + '</td><td>' +
          r.totalSupply.toLocaleString(undefined, { maximumFractionDigits: 2 }) + '</td><td>' +
          r.multiplier.toFixed(4) + 'x</td><td>' +
          r.underlyingSharesEquivalent.toLocaleString(undefined, { maximumFractionDigits: 2 }) + '</td><td>' +
          (r.navPriceUsd !== null ? '$' + r.navPriceUsd : '—') + '</td><td>' +
          (r.navAgeHours !== null ? r.navAgeHours + 'h' : '—') + '</td><td>' +
          (r.impliedTvlUsd !== null ? '$' + r.impliedTvlUsd.toLocaleString() : '—') + '</td><td class="' + cls + '">' +
          r.agentVerdict + '</td></tr>';
      }).join('');
    }
    async function checkGuard() {
      const sym = document.getElementById('sym').value.trim();
      const res = await fetch('/api/guard?symbol=' + encodeURIComponent(sym));
      document.getElementById('guardOut').textContent = JSON.stringify(await res.json(), null, 2);
    }
    document.getElementById('checkBtn').addEventListener('click', checkGuard);
    document.getElementById('refreshBtn').addEventListener('click', load);
    load();
  </script>
</body>
</html>`

export function createBaseStockServer(deps = {}) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1")
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "content-type",
        })
        res.end()
        return
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(INDEX_HTML)
        return
      }
      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, { ok: true, service: "base-stock-agent", chainId: "8453" })
        return
      }
      if (req.method === "GET" && url.pathname === "/api/stocks") {
        const onlyWithNav = url.searchParams.get("onlyWithNav") !== "false"
        const top = Number(url.searchParams.get("top") || 50)
        const snap = await buildLiveSnapshot(deps, {
          includeZeroSupply: url.searchParams.get("includeZeroSupply") === "true",
        })
        const filtered = onlyWithNav ? snap.stocks.filter((s) => s.navPriceUsd !== null) : snap.stocks
        sendJson(res, 200, { ...snap, stocks: filtered.slice(0, Math.min(250, Math.max(1, top))) })
        return
      }
      if (req.method === "GET" && url.pathname === "/api/guard") {
        const symbolOrAddress = url.searchParams.get("symbol") || ""
        const maxNavAgeHours = Number(url.searchParams.get("maxNavAgeHours") || 72)
        const out = await executeMcpTool("guard_tokenized_stock_trade", { symbolOrAddress, maxNavAgeHours }, deps)
        sendJson(res, out.verdict === "NOT_FOUND" ? 404 : 200, out)
        return
      }
      if (req.method === "GET" && url.pathname === "/api/wallet") {
        const wallet = url.searchParams.get("address") || ""
        const out = await executeMcpTool("inspect_wallet_stock_exposure", { wallet }, deps)
        sendJson(res, 200, out)
        return
      }
      if (req.method === "POST" && url.pathname === "/mcp") {
        const raw = await readBody(req)
        const msg = JSON.parse(raw || "{}")
        const out = await handleJsonRpcMessage(msg, deps)
        if (!out) {
          res.writeHead(202)
          res.end()
          return
        }
        sendJson(res, 200, out)
        return
      }
      sendJson(res, 404, { error: "Not found" })
    } catch (err) {
      sendJson(res, 500, { error: err.message })
    }
  })
}
