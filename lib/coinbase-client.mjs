export const COINBASE_STOCKS_BASE_URL = "https://api.coinbase.com/v1/tokenized-stocks"
export const BASE_PUBLIC_RPCS = [
  "https://base-rpc.publicnode.com",
  "https://mainnet.base.org",
  "https://base.llamarpc.com",
]

const SELECTOR_DECIMALS = "0x313ce567"
const SELECTOR_LATEST_ROUND_DATA = "0xfeaf968c"
const SELECTOR_BALANCE_OF = "0x70a08231"

async function fetchJsonDefault(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      "user-agent": "base-stock-agent/1.0",
      accept: "application/json",
      ...(init.headers || {}),
    },
    signal: init.signal || AbortSignal.timeout(10000),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`)
  }
  return res.json()
}

export async function listTokenizedStocks({
  includeZeroSupply = false,
  pageSize = 500,
  maxPages = 10,
  fetchFn = fetchJsonDefault,
} = {}) {
  const tokens = []
  let pageToken = ""
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({
      page_size: String(Math.min(500, Math.max(1, pageSize))),
      include_zero_supply: includeZeroSupply ? "true" : "false",
    })
    if (pageToken) qs.set("page_token", pageToken)
    const body = await fetchFn(`${COINBASE_STOCKS_BASE_URL}?${qs.toString()}`)
    if (Array.isArray(body?.tokens)) {
      tokens.push(...body.tokens)
    }
    if (!body?.next_page_token) break
    pageToken = body.next_page_token
  }
  return tokens
}

export async function listNavFeeds({ fetchFn = fetchJsonDefault } = {}) {
  const body = await fetchFn(`${COINBASE_STOCKS_BASE_URL}/nav-feeds`)
  return Array.isArray(body?.nav_feeds) ? body.nav_feeds : []
}

export async function listProtocolChains({ fetchFn = fetchJsonDefault } = {}) {
  const body = await fetchFn(`${COINBASE_STOCKS_BASE_URL}/chains`)
  return Array.isArray(body?.chains) ? body.chains : []
}

export function decodeUint256Word(hexResult, wordIndex = 0) {
  if (!hexResult || typeof hexResult !== "string" || !hexResult.startsWith("0x")) return null
  const clean = hexResult.slice(2)
  const start = wordIndex * 64
  if (clean.length < start + 64) return null
  return BigInt("0x" + clean.slice(start, start + 64))
}

export function decodeInt256Word(hexResult, wordIndex = 0) {
  const unsigned = decodeUint256Word(hexResult, wordIndex)
  if (unsigned === null) return null
  return BigInt.asIntN(256, unsigned)
}

function normalizeEvmAddress(address = "") {
  const s = String(address).trim()
  if (!/^0x[a-fA-F0-9]{40}$/.test(s)) {
    throw new Error(`Invalid EVM address: ${address}`)
  }
  return s.toLowerCase()
}

export async function postRpcBatch(payload, { rpcUrls = BASE_PUBLIC_RPCS, fetchFn = fetchJsonDefault } = {}) {
  if (!Array.isArray(payload) || payload.length === 0) return []
  let lastErr = null
  for (const rpcUrl of rpcUrls) {
    try {
      const json = await fetchFn(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      if (Array.isArray(json)) return json
      lastErr = new Error(`Non-batch response from ${rpcUrl}`)
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr || new Error("All Base RPC endpoints failed")
}

/**
 * Fetches live on-chain Chainlink decimals + latestRoundData for every configured NAV feed
 * in one JSON-RPC batch per chunk.
 */
export async function readNavFeedsOnchain(navFeeds = [], options = {}) {
  const validFeeds = navFeeds.filter((f) => /^0x[a-fA-F0-9]{40}$/.test(f?.nav_feed_address || ""))
  const readings = new Map()
  if (validFeeds.length === 0) return readings

  const calls = []
  validFeeds.forEach((feed, idx) => {
    const decId = idx * 2 + 1
    const roundId = idx * 2 + 2
    calls.push({
      jsonrpc: "2.0",
      id: decId,
      method: "eth_call",
      params: [{ to: feed.nav_feed_address, data: SELECTOR_DECIMALS }, "latest"],
    })
    calls.push({
      jsonrpc: "2.0",
      id: roundId,
      method: "eth_call",
      params: [{ to: feed.nav_feed_address, data: SELECTOR_LATEST_ROUND_DATA }, "latest"],
    })
  })

  const responses = await postRpcBatch(calls, options)
  const byId = new Map(responses.map((r) => [r.id, r]))

  validFeeds.forEach((feed, idx) => {
    const decRes = byId.get(idx * 2 + 1)?.result
    const roundRes = byId.get(idx * 2 + 2)?.result
    const decimalsBig = decodeUint256Word(decRes, 0)
    const decimals = decimalsBig !== null ? Number(decimalsBig) : 8
    const answerBig = decodeInt256Word(roundRes, 1)
    const updatedAtBig = decodeUint256Word(roundRes, 3)

    if (answerBig !== null && answerBig > 0n && decimals >= 0 && decimals <= 18) {
      const priceUsd = Number(answerBig) / 10 ** decimals
      const updatedAtUnix = updatedAtBig ? Number(updatedAtBig) : null
      readings.set(feed.contract_address.toLowerCase(), {
        navFeedAddress: feed.nav_feed_address,
        decimals,
        navPriceUsd: priceUsd,
        updatedAtUnix,
        updatedAtIso: updatedAtUnix ? new Date(updatedAtUnix * 1000).toISOString() : null,
      })
    }
  })

  return readings
}

/**
 * Reads ERC-20 balanceOf(wallet) for a batch of Base tokenized stock contracts.
 */
export async function readWalletBalancesOnchain(walletAddress, tokenContracts = [], options = {}) {
  const normWallet = normalizeEvmAddress(walletAddress).slice(2).padStart(64, "0")
  const calldata = `${SELECTOR_BALANCE_OF}${normWallet}`
  const balances = new Map()
  if (tokenContracts.length === 0) return balances

  const chunkSize = 50
  for (let offset = 0; offset < tokenContracts.length; offset += chunkSize) {
    const chunk = tokenContracts.slice(offset, offset + chunkSize)
    const calls = chunk.map((t, idx) => ({
      jsonrpc: "2.0",
      id: offset + idx + 1,
      method: "eth_call",
      params: [{ to: t.contract_address, data: calldata }, "latest"],
    }))
    const responses = await postRpcBatch(calls, options)
    const byId = new Map(responses.map((r) => [r.id, r]))
    chunk.forEach((t, idx) => {
      const rawHex = byId.get(offset + idx + 1)?.result
      const rawBal = decodeUint256Word(rawHex, 0)
      if (rawBal !== null && rawBal > 0n) {
        const decimals = Number(t.decimals ?? 8)
        balances.set(t.contract_address.toLowerCase(), Number(rawBal) / 10 ** decimals)
      }
    })
  }
  return balances
}
