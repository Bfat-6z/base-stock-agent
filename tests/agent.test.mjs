import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { analyzeStocksSnapshot, evaluateAgentGuardrail, formatMarkdownReport } from "../lib/analyzer.mjs"
import { decodeInt256Word, decodeUint256Word, listTokenizedStocks } from "../lib/coinbase-client.mjs"
import { handleJsonRpcMessage } from "../lib/mcp.mjs"
import { createBaseStockServer } from "../lib/server.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

test("decodes Chainlink int256 answer and pagination cleanly", async () => {
  const word0 = "0000000000000000000000000000000000000000000000000000000000000008"
  const word1 = "00000000000000000000000000000000000000000000000000000002d84f24c0"
  assert.equal(decodeUint256Word("0x" + word0, 0), 8n)
  assert.equal(decodeInt256Word("0x" + word0 + word1, 1), 12219000000n)

  let pageCalls = 0
  const all = await listTokenizedStocks({
    fetchFn: async (url) => {
      pageCalls++
      if (!url.includes("page_token=p2")) {
        return { tokens: [{ symbol: "ANTc" }], next_page_token: "p2" }
      }
      return { tokens: [{ symbol: "TSLAc" }] }
    },
  })
  assert.equal(pageCalls, 2)
  assert.deepEqual(
    all.map((t) => t.symbol),
    ["ANTc", "TSLAc"],
  )
})

test("analyzeStocksSnapshot and evaluateAgentGuardrail handle multipliers, pauses, and missing feeds", () => {
  const nowMs = Date.parse("2026-12-04T12:00:00Z")
  const navReadings = new Map([
    [
      "0x1111111111111111111111111111111111111111",
      { navFeedAddress: "0xfeed1", decimals: 8, navPriceUsd: 845.2, updatedAtIso: "2026-12-04T11:30:00Z" },
    ],
    [
      "0x2222222222222222222222222222222222222222",
      { navFeedAddress: "0xfeed2", decimals: 8, navPriceUsd: 100.0, updatedAtIso: "2026-12-04T11:45:00Z" },
    ],
  ])

  const snap = analyzeStocksSnapshot({
    nowMs,
    tokens: [
      { contract_address: "0x1111111111111111111111111111111111111111", symbol: "SNDKc", name: "Sandisk", total_supply: 100, multiplier: 8 },
      { contract_address: "0x2222222222222222222222222222222222222222", symbol: "PAUSEDc", name: "Paused", total_supply: 50, multiplier: 1, paused_features: ["transfer"] },
      { contract_address: "0x3333333333333333333333333333333333333333", symbol: "NOFEEDc", name: "NoFeed", total_supply: 20, multiplier: 1 },
    ],
    navFeeds: [
      { contract_address: "0x1111111111111111111111111111111111111111", nav_feed_address: "0xfeed1" },
      { contract_address: "0x2222222222222222222222222222222222222222", nav_feed_address: "0xfeed2" },
    ],
    navReadings,
  })

  assert.equal(snap.summary.multiplierAdjustedCount, 1)
  const sndk = snap.stocks.find((s) => s.symbol === "SNDKc")
  assert.equal(sndk.underlyingSharesEquivalent, 800)
  assert.equal(sndk.agentVerdict, "TRADE_READY")

  const sndkGuard = evaluateAgentGuardrail(sndk)
  assert.equal(sndkGuard.allowed, true)
  assert.match(sndkGuard.reasons[0], /multiplier=8/)

  const pausedGuard = evaluateAgentGuardrail(snap.stocks.find((s) => s.symbol === "PAUSEDc"))
  assert.equal(pausedGuard.allowed, false)
  assert.equal(pausedGuard.verdict, "PAUSED")

  const noFeedGuard = evaluateAgentGuardrail(snap.stocks.find((s) => s.symbol === "NOFEEDc"))
  assert.equal(noFeedGuard.allowed, false)
  assert.equal(noFeedGuard.verdict, "NO_ORACLE_FEED")
})

test("MCP JSON-RPC handler and HTTP server serve live endpoints", async () => {
  const deps = {
    nowMs: Date.parse("2026-12-04T12:00:00Z"),
    listTokenizedStocks: async () => [
      { contract_address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", symbol: "TSLAc", name: "Tesla", total_supply: 100, multiplier: 1 },
    ],
    listNavFeeds: async () => [
      { contract_address: "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", nav_feed_address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    ],
    listProtocolChains: async () => [{ chain_id: "8453", chain: "base" }],
    readNavFeedsOnchain: async () =>
      new Map([
        [
          "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          { navFeedAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", decimals: 8, navPriceUsd: 420.5, updatedAtIso: "2026-12-04T11:50:00Z" },
        ],
      ]),
  }

  const listRes = await handleJsonRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  assert.equal(listRes.result.tools.length, 3)

  const srv = createBaseStockServer(deps)
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  const port = srv.address().port
  try {
    const stocksRes = await fetch(`http://127.0.0.1:${port}/api/stocks`)
    assert.equal(stocksRes.status, 200)
    const stocksJson = await stocksRes.json()
    assert.equal(stocksJson.stocks[0].symbol, "TSLAc")

    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "guard_tokenized_stock_trade", arguments: { symbolOrAddress: "TSLAc" } },
      }),
    })
    assert.equal(mcpRes.status, 200)
    const mcpJson = await mcpRes.json()
    assert.equal(mcpJson.result.structuredContent.allowed, true)
    assert.equal(mcpJson.result.structuredContent.navPriceUsd, 420.5)
  } finally {
    await new Promise((r) => srv.close(r))
  }
})

test("formatMarkdownReport renders table and stdio MCP responds to initialize & tools/list", async () => {
  const md = formatMarkdownReport({
    generatedAt: "2026-12-04T00:00:00Z",
    chain: { chain_id: "8453" },
    summary: { positiveSupplyCount: 1, configuredNavFeeds: 1, verifiedNavLive: 1, multiplierAdjustedCount: 1, totalImpliedOnchainUsd: 1000 },
    stocks: [
      { symbol: "SNDKc", name: "Sandisk", totalSupply: 1, multiplier: 8, underlyingSharesEquivalent: 8, navPriceUsd: 845.2, navAgeHours: 0.5, impliedTvlUsd: 845.2, agentVerdict: "TRADE_READY" },
    ],
  })
  assert.match(md, /\| \*\*SNDKc\*\* \| Sandisk \|/)

  const binPath = path.resolve(__dirname, "../bin/base-stock-agent.mjs")
  const child = spawn(process.execPath, [binPath, "mcp"], { stdio: ["pipe", "pipe", "pipe"] })
  const replies = await new Promise((resolve, reject) => {
    let out = ""
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`stdio MCP timed out: ${out}`))
    }, 5000)
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8")
      const lines = out.trim().split("\n").filter(Boolean)
      if (lines.length >= 2) {
        clearTimeout(timer)
        child.kill()
        resolve(lines.map((l) => JSON.parse(l)))
      }
    })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n")
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n")
    child.stdin.end()
  })
  assert.equal(replies[0].result.serverInfo.name, "base-stock-agent")
  assert.equal(replies[1].result.tools.length, 3)
})
