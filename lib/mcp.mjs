import readline from "node:readline"
import { analyzeStocksSnapshot, evaluateAgentGuardrail } from "./analyzer.mjs"
import {
  listNavFeeds,
  listProtocolChains,
  listTokenizedStocks,
  readNavFeedsOnchain,
  readWalletBalancesOnchain,
} from "./coinbase-client.mjs"

export const MCP_TOOLS = [
  {
    name: "scan_base_tokenized_stocks",
    description:
      "Scans Coinbase Tokenized Stocks on Base (chain 8453), joins live Chainlink NAV feeds, calculates multiplier-adjusted share equivalents, and classifies trade readiness.",
    inputSchema: {
      type: "object",
      properties: {
        top: { type: "number", description: "Max rows to return (default 20)" },
        onlyWithNav: { type: "boolean", description: "Return only stocks with a verified Chainlink NAV feed (default true)" },
        includeZeroSupply: { type: "boolean", description: "Include zero-supply contracts (default false)" },
      },
    },
  },
  {
    name: "guard_tokenized_stock_trade",
    description:
      "Deterministic pre-trade safety gate for AI trading agents. Blocks paused tokens, zero-supply traps, missing Chainlink NAV feeds, stale oracles, and warns on non-1.0 corporate-action multipliers.",
    inputSchema: {
      type: "object",
      required: ["symbolOrAddress"],
      properties: {
        symbolOrAddress: { type: "string", description: "Ticker symbol (e.g. NVDAc, SNDKc) or Base contract address" },
        maxNavAgeHours: { type: "number", description: "Max allowed Chainlink NAV age in hours (default 72)" },
      },
    },
  },
  {
    name: "inspect_wallet_stock_exposure",
    description:
      "Reads non-zero Base tokenized stock balances for an EVM wallet, applies corporate-action multipliers to show share-equivalent units, and values positions against live Chainlink NAV.",
    inputSchema: {
      type: "object",
      required: ["wallet"],
      properties: {
        wallet: { type: "string", description: "EVM wallet address (0x...)" },
      },
    },
  },
]

export async function buildLiveSnapshot(deps = {}, options = {}) {
  const includeZeroSupply = Boolean(options.includeZeroSupply)
  const [tokens, navFeeds, chains] = await Promise.all([
    (deps.listTokenizedStocks || listTokenizedStocks)({ includeZeroSupply, fetchFn: deps.fetchFn }),
    (deps.listNavFeeds || listNavFeeds)({ fetchFn: deps.fetchFn }),
    (deps.listProtocolChains || listProtocolChains)({ fetchFn: deps.fetchFn }),
  ])
  const navReadings = await (deps.readNavFeedsOnchain || readNavFeedsOnchain)(navFeeds, {
    fetchFn: deps.fetchFn,
    rpcUrls: deps.rpcUrls,
  })
  return analyzeStocksSnapshot({
    tokens,
    navFeeds,
    chains,
    navReadings,
    nowMs: deps.nowMs ?? Date.now(),
    maxStaleHours: options.maxNavAgeHours ?? 72,
  })
}

export async function executeMcpTool(name, args = {}, deps = {}) {
  if (name === "scan_base_tokenized_stocks") {
    const snap = await buildLiveSnapshot(deps, { includeZeroSupply: Boolean(args.includeZeroSupply) })
    const onlyWithNav = args.onlyWithNav !== false
    const top = Math.max(1, Math.min(250, Number(args.top || 20)))
    const rows = (onlyWithNav ? snap.stocks.filter((s) => s.navPriceUsd !== null) : snap.stocks).slice(0, top)
    return {
      generatedAt: snap.generatedAt,
      chain: snap.chain,
      summary: snap.summary,
      stocks: rows,
    }
  }

  if (name === "guard_tokenized_stock_trade") {
    const q = String(args.symbolOrAddress || "").trim().toLowerCase()
    const snap = await buildLiveSnapshot(deps, {
      includeZeroSupply: true,
      maxNavAgeHours: Number(args.maxNavAgeHours || 72),
    })
    const match = snap.stocks.find(
      (s) => s.symbol?.toLowerCase() === q || s.contractAddress?.toLowerCase() === q,
    )
    return evaluateAgentGuardrail(match, { maxNavAgeHours: Number(args.maxNavAgeHours || 72) })
  }

  if (name === "inspect_wallet_stock_exposure") {
    const wallet = String(args.wallet || "").trim()
    const snap = await buildLiveSnapshot(deps, { includeZeroSupply: false })
    const targetContracts = snap.stocks.map((s) => ({
      contract_address: s.contractAddress,
      decimals: s.decimals,
    }))
    const balances = await (deps.readWalletBalancesOnchain || readWalletBalancesOnchain)(
      wallet,
      targetContracts,
      { fetchFn: deps.fetchFn, rpcUrls: deps.rpcUrls },
    )
    const holdings = []
    let totalUsd = 0
    for (const s of snap.stocks) {
      const bal = balances.get(s.contractAddress.toLowerCase()) || 0
      if (bal <= 0) continue
      const shareEq = Number((bal * s.multiplier).toFixed(8))
      const usdVal = s.navPriceUsd !== null ? Number((bal * s.navPriceUsd).toFixed(2)) : null
      if (usdVal) totalUsd += usdVal
      holdings.push({
        symbol: s.symbol,
        name: s.name,
        contractAddress: s.contractAddress,
        rawTokenBalance: bal,
        multiplier: s.multiplier,
        underlyingSharesEquivalent: shareEq,
        navPriceUsd: s.navPriceUsd,
        estimatedUsd: usdVal,
      })
    }
    return {
      wallet,
      chainId: "8453",
      holdingsCount: holdings.length,
      totalEstimatedUsd: Number(totalUsd.toFixed(2)),
      holdings,
    }
  }

  throw new Error(`Unknown MCP tool: ${name}`)
}

export async function handleJsonRpcMessage(msg, deps = {}) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    }
  }
  const { id, method, params } = msg
  if (method === "notifications/initialized") {
    return null
  }
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "base-stock-agent", version: "1.0.0" },
      },
    }
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } }
  }
  if (method === "tools/call") {
    try {
      const data = await executeMcpTool(params?.name, params?.arguments || {}, deps)
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        },
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: err.message }],
        },
      }
    }
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  }
}

export function serveMcpStdio(deps = {}) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on("line", async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      const res = await handleJsonRpcMessage(msg, deps)
      if (res) {
        process.stdout.write(JSON.stringify(res) + "\n")
      }
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } }) + "\n",
      )
    }
  })
}
