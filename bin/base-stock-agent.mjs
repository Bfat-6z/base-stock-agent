#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import { formatMarkdownReport } from "../lib/analyzer.mjs"
import { buildLiveSnapshot, executeMcpTool, serveMcpStdio } from "../lib/mcp.mjs"
import { createBaseStockServer } from "../lib/server.mjs"

const args = process.argv.slice(2)
const cmd = args[0] && !args[0].startsWith("-") ? args[0] : "scan"
const wantJson = args.includes("--json")

function getFlag(name, fallback) {
  const idx = args.indexOf(name)
  if (idx !== -1 && args[idx + 1]) return args[idx + 1]
  return fallback
}

if (cmd === "mcp") {
  serveMcpStdio()
} else if (cmd === "report") {
  const outPath = getFlag("--out", "")
  const registryPath = getFlag("--registry-out", "")
  const snap = await buildLiveSnapshot({}, { includeZeroSupply: false })
  const content = wantJson ? JSON.stringify(snap, null, 2) : formatMarkdownReport(snap)
  if (registryPath) {
    fs.mkdirSync(path.dirname(path.resolve(registryPath)), { recursive: true })
    fs.writeFileSync(path.resolve(registryPath), JSON.stringify(snap, null, 2), "utf8")
    console.log(`Wrote JSON registry snapshot to ${path.resolve(registryPath)}`)
  }
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
    fs.writeFileSync(path.resolve(outPath), content, "utf8")
    console.log(`Wrote report to ${path.resolve(outPath)}`)
  } else if (!registryPath) {
    console.log(content)
  }
} else if (cmd === "serve") {
  const port = Number(getFlag("--port", process.env.PORT || 4790))
  const srv = createBaseStockServer()
  srv.listen(port, "127.0.0.1", () => {
    console.log(`BaseStock Guard UI & MCP server listening at http://127.0.0.1:${port}`)
  })
} else if (cmd === "guard") {
  const target = args[1]
  if (!target) {
    console.error("Usage: base-stock-agent guard <SYMBOL_OR_ADDRESS> [--json]")
    process.exit(1)
  }
  const maxNavAgeHours = Number(getFlag("--max-age", 72))
  const result = await executeMcpTool("guard_tokenized_stock_trade", {
    symbolOrAddress: target,
    maxNavAgeHours,
  })
  console.log(JSON.stringify(result, null, 2))
  if (!result.allowed) process.exitCode = 2
} else if (cmd === "wallet") {
  const wallet = args[1]
  if (!wallet) {
    console.error("Usage: base-stock-agent wallet <0xADDRESS> [--json]")
    process.exit(1)
  }
  const result = await executeMcpTool("inspect_wallet_stock_exposure", { wallet })
  console.log(JSON.stringify(result, null, 2))
} else {
  const top = Number(getFlag("--top", 20))
  const onlyWithNav = !args.includes("--all")
  const result = await executeMcpTool("scan_base_tokenized_stocks", {
    top,
    onlyWithNav,
    includeZeroSupply: args.includes("--zero"),
  })
  if (wantJson) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(
      `BaseStock Guard | chain=${result.chain.chain_id} | liveTokens=${result.summary.totalTokensScanned} | liveChainlinkNav=${result.summary.verifiedNavLive} | multAdjusted=${result.summary.multiplierAdjustedCount}`,
    )
    console.log("-".repeat(102))
    console.log(
      `${"SYMBOL".padEnd(9)} ${"SUPPLY".padStart(12)} ${"MULT".padStart(9)} ${"NAV (USD)".padStart(12)} ${"AGE".padStart(8)} ${"IMPLIED VAL".padStart(15)}  VERDICT`,
    )
    for (const s of result.stocks) {
      console.log(
        `${String(s.symbol).padEnd(9)} ${s.totalSupply.toFixed(2).padStart(12)} ${`${s.multiplier.toFixed(3)}x`.padStart(9)} ${String(s.navPriceUsd !== null ? "$" + s.navPriceUsd.toFixed(2) : "-").padStart(12)} ${String(s.navAgeHours !== null ? s.navAgeHours.toFixed(1) + "h" : "-").padStart(8)} ${String(s.impliedTvlUsd !== null ? "$" + Math.round(s.impliedTvlUsd).toLocaleString() : "-").padStart(15)}  ${s.agentVerdict}`,
      )
    }
  }
}
