const DEFAULT_STALE_HOURS = 72

export function classifyNavStaleness(updatedAtIso, hasFeed, nowMs = Date.now(), maxStaleHours = DEFAULT_STALE_HOURS) {
  if (!hasFeed) return { navAgeHours: null, tier: "NO_FEED" }
  if (!updatedAtIso) return { navAgeHours: null, tier: "UNRESOLVED_TIMESTAMP" }
  const ts = Date.parse(updatedAtIso)
  if (!Number.isFinite(ts)) return { navAgeHours: null, tier: "UNRESOLVED_TIMESTAMP" }
  const ageHours = Math.max(0, Number(((nowMs - ts) / 3_600_000).toFixed(2)))
  if (ageHours <= 4) return { navAgeHours: ageHours, tier: "FRESH_MARKET" }
  if (ageHours <= maxStaleHours) return { navAgeHours: ageHours, tier: "OFF_HOURS_HOLD" }
  return { navAgeHours: ageHours, tier: "STALE" }
}

/**
 * Joins Coinbase API records with live Base Chainlink NAV readings,
 * computes multiplier-adjusted share equivalents, implied market cap, and agent risk verdicts.
 */
export function analyzeStocksSnapshot({
  tokens = [],
  navFeeds = [],
  chains = [],
  navReadings = new Map(),
  nowMs = Date.now(),
  maxStaleHours = DEFAULT_STALE_HOURS,
} = {}) {
  const feedByContract = new Map(
    navFeeds.map((f) => [String(f.contract_address || "").toLowerCase(), f.nav_feed_address]),
  )

  const analyzed = tokens.map((t) => {
    const key = String(t.contract_address || "").toLowerCase()
    const totalSupply = Number(t.total_supply ?? 0)
    const multiplier = Number(t.multiplier ?? 1) || 1
    const underlyingSharesEquivalent = Number((totalSupply * multiplier).toFixed(8))
    const onchainNav = navReadings.get(key) || null
    const feedAddress = feedByContract.get(key) || onchainNav?.navFeedAddress || null

    const apiNavPrice = Number(t.nav_price || 0) > 0 ? Number(t.nav_price) : null
    const navPriceUsd = onchainNav?.navPriceUsd ?? apiNavPrice
    const navUpdatedAt = onchainNav?.updatedAtIso ?? t.nav_price_updated_at ?? null
    const pausedFeatures = Array.isArray(t.paused_features) ? t.paused_features : []

    const staleness = classifyNavStaleness(navUpdatedAt, Boolean(feedAddress || navPriceUsd), nowMs, maxStaleHours)
    const impliedTvlUsd =
      navPriceUsd !== null && totalSupply > 0
        ? Number((totalSupply * navPriceUsd).toFixed(2))
        : null
    const impliedUiCapUsd =
      navPriceUsd !== null && underlyingSharesEquivalent > 0
        ? Number((underlyingSharesEquivalent * navPriceUsd).toFixed(2))
        : null

    let agentVerdict = "TRADE_READY"
    if (pausedFeatures.length > 0) agentVerdict = "PAUSED"
    else if (totalSupply <= 0) agentVerdict = "ZERO_SUPPLY"
    else if (navPriceUsd === null) agentVerdict = "NO_ORACLE_FEED"
    else if (staleness.tier === "STALE") agentVerdict = "STALE_ORACLE"

    return {
      symbol: t.symbol,
      name: t.name,
      contractAddress: t.contract_address,
      isin: t.isin || null,
      adgmIsin: t.adgm_isin || null,
      decimals: Number(t.decimals ?? 8),
      totalSupply,
      multiplier,
      multiplierAdjusted: Math.abs(multiplier - 1) > 1e-9,
      underlyingSharesEquivalent,
      navFeedAddress: feedAddress,
      navPriceUsd: navPriceUsd !== null ? Number(navPriceUsd.toFixed(4)) : null,
      navUpdatedAt,
      navAgeHours: staleness.navAgeHours,
      navStalenessTier: staleness.tier,
      impliedTvlUsd,
      impliedUiCapUsd,
      pausedFeatures,
      firstMintDate: t.first_mint_date || null,
      agentVerdict,
    }
  })

  analyzed.sort((a, b) => {
    const tvlDiff = (b.impliedTvlUsd ?? -1) - (a.impliedTvlUsd ?? -1)
    if (tvlDiff !== 0) return tvlDiff
    return b.totalSupply - a.totalSupply
  })

  const totalImpliedOnchainUsd = analyzed.reduce((acc, row) => acc + (row.impliedTvlUsd || 0), 0)

  return {
    generatedAt: new Date(nowMs).toISOString(),
    chain: chains[0] || { chain_id: "8453", chain: "base" },
    summary: {
      totalTokensScanned: analyzed.length,
      positiveSupplyCount: analyzed.filter((r) => r.totalSupply > 0).length,
      configuredNavFeeds: navFeeds.length,
      verifiedNavLive: analyzed.filter((r) => r.navPriceUsd !== null).length,
      pausedCount: analyzed.filter((r) => r.pausedFeatures.length > 0).length,
      multiplierAdjustedCount: analyzed.filter((r) => r.multiplierAdjusted).length,
      totalImpliedOnchainUsd: Number(totalImpliedOnchainUsd.toFixed(2)),
    },
    stocks: analyzed,
  }
}

/**
 * Deterministic pre-trade safety gate for autonomous DeFi agents on Base.
 */
export function evaluateAgentGuardrail(record, { maxNavAgeHours = DEFAULT_STALE_HOURS, requireFeed = true } = {}) {
  if (!record) {
    return { allowed: false, verdict: "NOT_FOUND", reasons: ["Tokenized stock not found in Coinbase registry"] }
  }
  const reasons = []
  if (record.pausedFeatures?.length > 0) {
    reasons.push(`Paused protocol features: ${record.pausedFeatures.join(", ")}`)
  }
  if (record.totalSupply <= 0) {
    reasons.push("Zero positive on-chain supply (no minted circulation)")
  }
  if (requireFeed && record.navPriceUsd === null) {
    reasons.push("No live Chainlink NAV feed configured — autonomous slippage bounds unsafe")
  }
  if (record.navAgeHours !== null && record.navAgeHours > maxNavAgeHours) {
    reasons.push(`Chainlink NAV age ${record.navAgeHours}h exceeds maxNavAgeHours=${maxNavAgeHours}h`)
  }
  if (record.multiplierAdjusted) {
    reasons.push(
      `Corporate action multiplier=${record.multiplier} active (1 raw token = ${record.multiplier} underlying shares; verify DEX quotes against raw vs balanceOfUI units)`,
    )
  }

  const blocking =
    record.pausedFeatures?.length > 0 ||
    record.totalSupply <= 0 ||
    (requireFeed && record.navPriceUsd === null) ||
    (record.navAgeHours !== null && record.navAgeHours > maxNavAgeHours)

  return {
    allowed: !blocking,
    symbol: record.symbol,
    contractAddress: record.contractAddress,
    verdict: blocking ? record.agentVerdict : "PASS",
    navPriceUsd: record.navPriceUsd,
    effectiveSharesPerToken: record.multiplier,
    impliedUiUsdPerToken:
      record.navPriceUsd !== null ? Number((record.navPriceUsd * record.multiplier).toFixed(4)) : null,
    reasons,
  }
}

export function formatMarkdownReport(snapshot) {
  const s = snapshot?.summary || {}
  const lines = [
    "# BaseStock Guard — Live Tokenized Stocks Audit Report",
    "",
    `- **Generated:** \`${snapshot.generatedAt}\``,
    `- **Chain:** Base (\`${snapshot.chain?.chain_id || "8453"}\`)`,
    `- **Positive-Supply Stocks Scanned:** ${s.positiveSupplyCount ?? 0}`,
    `- **Configured Chainlink NAV Feeds:** ${s.configuredNavFeeds ?? 0} (\`${s.verifiedNavLive ?? 0}\` live on-chain)`,
    `- **Multiplier-Adjusted Tokens:** ${s.multiplierAdjustedCount ?? 0}`,
    `- **Total Implied Onchain NAV Value:** $${Number(s.totalImpliedOnchainUsd || 0).toLocaleString()}`,
    "",
    "| Ticker | Name | Supply | Multiplier | Share Equiv | Chainlink NAV | Age (h) | Implied Value | Verdict |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ]
  for (const row of (snapshot.stocks || []).filter((x) => x.navPriceUsd !== null)) {
    lines.push(
      `| **${row.symbol}** | ${row.name} | ${row.totalSupply.toFixed(2)} | ${row.multiplier.toFixed(4)}x | ${row.underlyingSharesEquivalent.toFixed(2)} | $${row.navPriceUsd.toFixed(2)} | ${row.navAgeHours ?? "-"} | $${Number(row.impliedTvlUsd || 0).toLocaleString()} | \`${row.agentVerdict}\` |`,
    )
  }
  lines.push("")
  return lines.join("\n")
}
