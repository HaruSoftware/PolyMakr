const ARCHIVE_KEY = "polymakr.archive";
const EXECUTION_STATE_PREFIX = "polymakr.execution.";
const ORDER_TRACKING_ALARM = "polymakr-order-tracking";
let orderPollRunning = false;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "POLYMAKR_INDEPENDENT_ASSET_PRICE") {
    fetchIndependentAssetPrice(message.symbol)
      .then((result) => sendResponse({ result }))
      .catch((error) => sendResponse({ error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "POLYMAKR_ORACLE_EXTERNAL_DATA") {
    fetchOracleExternalData(message.symbol, message.timeframe)
      .then((result) => sendResponse({ result }))
      .catch((error) => sendResponse({ error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "POLYMAKR_SIMULATION_BOOK") {
    const tokenId = String(message.tokenId || "");
    if (!/^\d+$/.test(tokenId)) {
      sendResponse({ error: "Identificador do resultado inválido." });
      return;
    }
    fetchSimulationOrderBook(tokenId)
      .then((book) => sendResponse({ book }))
      .catch((error) => sendResponse({ error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "POLYMAKR_MARKET_TRADING_DATA") {
    fetchMarketTradingData(message.route, message.slug)
      .then((result) => sendResponse({ result }))
      .catch((error) => sendResponse({ error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "POLYMAKR_BASELINE_TRADES") {
    fetchBaselineTrades(message.walletAddress, message.conditionId)
      .then((result) => sendResponse({ result }))
      .catch((error) => sendResponse({ error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "POLYMAKR_PUBLIC_POSITIONS") {
    fetchPublicPositions(message.walletAddress, message.conditionId)
      .then((result) => sendResponse({ result }))
      .catch((error) => sendResponse({ error: error.message || String(error) }));
    return true;
  }

  if (message?.type !== "POLYMAKR_NOTIFICATION") {
    return;
  }

  chrome.notifications.create({
    type: "basic",
    iconUrl: "icon.png",
    title: message.title || "PolyMakr",
    message: message.message || "Uma regra foi acionada."
  }, (notificationId) => {
    const error = chrome.runtime.lastError;
    if (error) {
      console.error("Não foi possível exibir a notificação PolyMakr:", error.message);
      sendResponse({ error: error.message });
      return;
    }
    sendResponse({ notificationId });
  });
  return true;
});

const SYMBOL_TO_COINBASE_PRODUCT = {
  BTCUSDT: "BTC-USD",
  ETHUSDT: "ETH-USD",
  SOLUSDT: "SOL-USD",
  XRPUSDT: "XRP-USD",
  DOGEUSDT: "DOGE-USD",
  ADAUSDT: "ADA-USD",
  AVAXUSDT: "AVAX-USD",
  LINKUSDT: "LINK-USD",
  SUIUSDT: "SUI-USD",
  LTCUSDT: "LTC-USD"
};

const SYMBOL_TO_COINGECKO_ID = {
  BTCUSDT: "bitcoin",
  ETHUSDT: "ethereum",
  SOLUSDT: "solana",
  XRPUSDT: "ripple",
  DOGEUSDT: "dogecoin",
  ADAUSDT: "cardano",
  AVAXUSDT: "avalanche-2",
  BNBUSDT: "binancecoin",
  LINKUSDT: "chainlink",
  MATICUSDT: "matic-network",
  POLUSDT: "polygon-ecosystem-token",
  SUIUSDT: "sui",
  LTCUSDT: "litecoin"
};

async function fetchCoinbaseSpot(symbol) {
  const coinbaseProduct = SYMBOL_TO_COINBASE_PRODUCT[symbol];
  if (!coinbaseProduct) throw new Error("Par não suportado na Coinbase");
  const response = await fetchWithTimeout(`https://api.exchange.coinbase.com/products/${coinbaseProduct}/ticker`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const result = await response.json();
  const price = Number(result.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error("preço inválido");
  return { price, symbol, checkedAt: Date.now(), source: "Coinbase" };
}

async function fetchBinanceSpot(symbol) {
  const url = new URL("https://api.binance.com/api/v3/ticker/price");
  url.searchParams.set("symbol", symbol);
  const response = await fetchWithTimeout(url.toString());
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const result = await response.json();
  const price = Number(result.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error("preço inválido");
  return { price, symbol, checkedAt: Date.now(), source: "Binance" };
}

async function fetchCoinGeckoSpot(symbol) {
  const coinGeckoId = SYMBOL_TO_COINGECKO_ID[symbol];
  if (!coinGeckoId) throw new Error("Ativo não mapeado no CoinGecko");
  const url = `https://api.coingecko.com/api/v3/simple/price?ids=${coinGeckoId}&vs_currencies=usd`;
  const response = await fetchWithTimeout(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const result = await response.json();
  const price = Number(result[coinGeckoId]?.usd);
  if (!Number.isFinite(price) || price <= 0) throw new Error("preço inválido");
  return { price, symbol, checkedAt: Date.now(), source: "CoinGecko" };
}

async function fetchBinanceKlines(symbol, timeframe) {
  const config = timeframe === "medium"
    ? { interval: "5m", intervalMinutes: 5, limit: 24 }
    : timeframe === "long"
      ? { interval: "15m", intervalMinutes: 15, limit: 24 }
      : { interval: "1m", intervalMinutes: 1, limit: 30 };

  const url = new URL("https://api.binance.com/api/v3/klines");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", config.interval);
  url.searchParams.set("limit", String(config.limit));
  const response = await fetchWithTimeout(url.toString());
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const raw = await response.json();
  if (!Array.isArray(raw) || raw.length < 3) {
    throw new Error("Histórico de candles insuficiente.");
  }

  const candles = raw.map((item) => ({
    openTime: Number(item[0]),
    open: Number(item[1]),
    high: Number(item[2]),
    low: Number(item[3]),
    close: Number(item[4]),
    volume: Number(item[5]),
    closeTime: Number(item[6]),
    takerBuyVolume: Number(item[9])
  })).filter((c) => Number.isFinite(c.close) && c.close > 0);

  if (candles.length < 3) throw new Error("Candles inválidos.");

  const returns = [];
  for (let i = 1; i < candles.length; i += 1) {
    const prev = candles[i - 1].close;
    const curr = candles[i].close;
    if (prev > 0 && curr > 0) {
      returns.push(Math.log(curr / prev));
    }
  }
  const meanReturn = returns.length
    ? returns.reduce((sum, r) => sum + r, 0) / returns.length
    : 0;
  const variance = returns.length > 1
    ? returns.reduce((sum, r) => sum + (r - meanReturn) ** 2, 0) / (returns.length - 1)
    : 0;
  const sigmaPerCandle = Math.sqrt(Math.max(0, variance));
  const sigmaPerMinute = sigmaPerCandle / Math.sqrt(config.intervalMinutes);

  const latest = candles[candles.length - 1];
  const lookbackShort = candles[Math.max(0, candles.length - 4)];
  const lookbackMedium = candles[Math.max(0, candles.length - 11)];
  const lookbackFull = candles[0];

  const pctChange = (from, to) => (from > 0 ? ((to - from) / from) * 100 : 0);
  const recentCandles = candles.slice(-5);
  const totalVol = recentCandles.reduce((sum, c) => sum + (Number.isFinite(c.volume) ? c.volume : 0), 0);
  const takerBuyVol = recentCandles.reduce((sum, c) => sum + (Number.isFinite(c.takerBuyVolume) ? c.takerBuyVolume : 0), 0);
  const takerBuyRatio = totalVol > 0 ? takerBuyVol / totalVol : 0.5;

  return {
    interval: config.interval,
    intervalMinutes: config.intervalMinutes,
    candleCount: candles.length,
    latestClose: latest.close,
    sigmaPerMinute,
    momentumShortPct: pctChange(lookbackShort.close, latest.close),
    momentumMediumPct: pctChange(lookbackMedium.close, latest.close),
    momentumFullPct: pctChange(lookbackFull.close, latest.close),
    takerBuyRatio
  };
}

async function fetchOracleExternalData(symbol, timeframe = "short") {
  if (!/^[A-Z0-9]+USDT$/.test(String(symbol || ""))) {
    throw new Error("O ativo independente solicitado é inválido.");
  }

  const [coinbaseResult, binanceResult, klinesResult] = await Promise.allSettled([
    fetchCoinbaseSpot(symbol),
    fetchBinanceSpot(symbol),
    fetchBinanceKlines(symbol, timeframe)
  ]);

  const spots = [coinbaseResult, binanceResult]
    .filter((r) => r.status === "fulfilled")
    .map((r) => r.value);

  if (spots.length === 0) {
    const cg = await fetchCoinGeckoSpot(symbol);
    spots.push(cg);
  }

  const avgPrice = spots.reduce((sum, s) => sum + s.price, 0) / spots.length;
  const sources = spots.map((s) => s.source).join(" + ");
  const klines = klinesResult.status === "fulfilled" ? klinesResult.value : null;

  return {
    price: avgPrice,
    symbol,
    checkedAt: Date.now(),
    source: sources,
    spots,
    klines
  };
}

async function fetchIndependentAssetPrice(symbol) {
  if (!/^[A-Z0-9]+USDT$/.test(String(symbol || ""))) {
    throw new Error("O ativo independente solicitado é inválido.");
  }
  const failures = [];
  for (const [label, fn] of [
    ["Coinbase", () => fetchCoinbaseSpot(symbol)],
    ["Binance", () => fetchBinanceSpot(symbol)],
    ["CoinGecko", () => fetchCoinGeckoSpot(symbol)]
  ]) {
    try {
      return await fn();
    } catch (error) {
      failures.push(`${label}: ${error.message || String(error)}`);
    }
  }
  throw new Error(`Falha nas fontes independentes — ${failures.join("; ")}`);
}

async function fetchWithTimeout(url) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), 5000)
    : null;
  try {
    return await fetch(url, controller ? { signal: controller.signal } : undefined);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchSimulationOrderBook(tokenId) {
  const url = new URL("https://clob.polymarket.com/book");
  url.searchParams.set("token_id", tokenId);
  const book = await fetchPolymarketJson(url, "livro de ofertas");
  if (!Array.isArray(book.asks) || !Array.isArray(book.bids)) {
    throw new Error("Resposta do livro de ofertas em formato inesperado.");
  }
  return { asks: book.asks, bids: book.bids, hash: book.hash };
}

async function fetchMarketTradingData(route, slug) {
  if (!["markets", "events"].includes(route) || typeof slug !== "string" || !slug) {
    throw new Error("Os dados do mercado solicitados são inválidos.");
  }
  const url = `https://gamma-api.polymarket.com/${route}/slug/${encodeURIComponent(slug)}`;
  return fetchPolymarketJson(url, "dados do mercado");
}

async function fetchBaselineTrades(walletAddress, conditionId) {
  if (typeof walletAddress !== "string" || !walletAddress
    || typeof conditionId !== "string" || !conditionId) {
    throw new Error("Os dados para consultar os trades públicos são inválidos.");
  }
  const url = new URL("https://data-api.polymarket.com/v2/trades");
  url.searchParams.set("user", walletAddress.toLowerCase());
  url.searchParams.set("condition", conditionId);
  url.searchParams.set("limit", "100");
  return fetchPolymarketJson(url, "trades públicos da carteira");
}

async function fetchPublicPositions(walletAddress, conditionId) {
  if (typeof walletAddress !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(walletAddress)
    || typeof conditionId !== "string" || !conditionId) {
    throw new Error("Os dados para consultar posições públicas são inválidos.");
  }
  const url = new URL("https://data-api.polymarket.com/positions");
  url.searchParams.set("user", walletAddress.toLowerCase());
  url.searchParams.set("market", conditionId);
  return fetchPolymarketJson(url, "posições públicas da carteira");
}

async function fetchPolymarketJson(url, resource) {
  let response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error(`Não foi possível conectar à API pública do Polymarket para consultar ${resource}. Verifique sua conexão e tente novamente.`);
  }
  if (!response.ok) {
    throw new Error(`A consulta de ${resource} falhou (${response.status}).`);
  }
  return response.json();
}

chrome.runtime.onStartup.addListener(scheduleOrderTracking);
chrome.runtime.onInstalled.addListener(scheduleOrderTracking);
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[ARCHIVE_KEY]) {
    scheduleOrderTracking();
  }
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ORDER_TRACKING_ALARM) {
    pollArchivedOrders().catch((error) => {
      console.error("Não foi possível acompanhar os fills do Polymarket:", error);
    });
  }
});

async function scheduleOrderTracking() {
  try {
    const stored = await chrome.storage.local.get(ARCHIVE_KEY);
    const hasPending = (Array.isArray(stored[ARCHIVE_KEY]) ? stored[ARCHIVE_KEY] : [])
      .some((entry) => ["awaiting_fill", "partially_filled"].includes(entry.status));
    if (hasPending) {
      const existingAlarm = await chrome.alarms.get(ORDER_TRACKING_ALARM);
      if (!existingAlarm) {
        await chrome.alarms.create(ORDER_TRACKING_ALARM, { delayInMinutes: 0.1, periodInMinutes: 1 });
      }
    } else {
      await chrome.alarms.clear(ORDER_TRACKING_ALARM);
    }
  } catch (error) {
    console.error("Não foi possível agendar o acompanhamento dos fills:", error);
  }
}

async function pollArchivedOrders() {
  if (orderPollRunning) return;
  orderPollRunning = true;
  try {
    await pollArchivedOrdersLocked();
  } finally {
    orderPollRunning = false;
  }
}

async function pollArchivedOrdersLocked() {
  const stored = await chrome.storage.local.get(null);
  const archive = Array.isArray(stored[ARCHIVE_KEY]) ? stored[ARCHIVE_KEY] : [];
  const pending = archive.filter((entry) =>
    ["awaiting_fill", "partially_filled"].includes(entry.status)
    && entry.rule?.walletAddress
    && entry.conditionId
    && entry.assetId
  );
  if (pending.length === 0) {
    await chrome.alarms.clear(ORDER_TRACKING_ALARM);
    return;
  }

  const groups = new Map();
  for (const entry of pending) {
    const key = `${entry.rule.walletAddress.toLowerCase()}|${entry.conditionId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const updates = new Map();
  for (const entries of groups.values()) {
    try {
      const trades = await fetchPublicTrades(entries[0].rule.walletAddress, entries[0].conditionId);
      for (const entry of entries) {
        updates.set(entry.id, reconcileOrderFills(entry, trades, entries));
      }
    } catch (error) {
      for (const entry of entries) {
        updates.set(entry.id, {
          ...entry,
          trackingError: error.message || String(error),
          updatedAt: Date.now()
        });
      }
    }
  }

  await navigator.locks.request("polymakr-rules-storage", async () => {
    const current = await chrome.storage.local.get(null);
    const currentArchive = Array.isArray(current[ARCHIVE_KEY]) ? current[ARCHIVE_KEY] : [];
    const nextArchive = currentArchive.map((entry) => {
      const update = updates.get(entry.id);
      return update && ["awaiting_fill", "partially_filled"].includes(entry.status)
        ? { ...entry, ...update, archivedAt: entry.archivedAt }
        : entry;
    });
    const changes = { [ARCHIVE_KEY]: nextArchive };
    for (const [id, entry] of updates) {
      const stateKey = `${EXECUTION_STATE_PREFIX}${encodeURIComponent(entry.rule.marketKey)}`;
      const states = changes[stateKey] || current[stateKey] || {};
      if (!["awaiting_fill", "partially_filled"].includes(states[id]?.status)) continue;
      states[id] = {
        ...states[id],
        status: entry.status,
        message: entry.message,
        matchedShares: entry.matchedShares || 0,
        updatedAt: entry.updatedAt
      };
      changes[stateKey] = states;
    }
    await chrome.storage.local.set(changes);
  });
  await scheduleOrderTracking();
}

async function fetchPublicTrades(walletAddress, conditionId) {
  const url = new URL("https://data-api.polymarket.com/v2/trades");
  url.searchParams.set("user", walletAddress.toLowerCase());
  url.searchParams.set("condition", conditionId);
  url.searchParams.set("limit", "100");
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Consulta de trades públicos falhou (${response.status}).`);
  }
  const result = await response.json();
  if (!Array.isArray(result.data)) {
    throw new Error("Resposta de trades públicos em formato inesperado.");
  }
  return result.data;
}

function reconcileOrderFills(entry, trades, peers) {
  const matchedTradeKeys = new Set(entry.matchedTradeKeys || []);
  const baselineTradeKeys = new Set(entry.baselineTradeKeys || []);
  let matchedShares = Number(entry.matchedShares) || 0;
  let ambiguous = false;
  for (const trade of trades) {
    if (!matchesArchivedOrder(entry, trade)) continue;
    const key = publicTradeKey(trade);
    if (baselineTradeKeys.has(key) || matchedTradeKeys.has(key)) continue;
    const competingOrders = peers.filter((peer) =>
      matchesArchivedOrder(peer, trade)
      && !new Set(peer.baselineTradeKeys || []).has(key)
      && !(peer.matchedTradeKeys || []).includes(key)
    );
    if (competingOrders.length !== 1) {
      ambiguous = true;
      continue;
    }
    matchedTradeKeys.add(key);
    matchedShares += Number(trade.size) || 0;
  }

  const size = Number(entry.rule.shares ?? entry.rule.amount);
  const fullyFilled = matchedShares + 1e-8 >= size;
  const status = fullyFilled ? "filled" : matchedShares > 0 ? "partially_filled" : "awaiting_fill";
  return {
    ...entry,
    status,
    matchedShares: Math.min(matchedShares, size),
    matchedTradeKeys: [...matchedTradeKeys],
    trackingError: ambiguous
      ? "Há mais de uma ordem compatível; não foi possível atribuir este trade com segurança."
      : "",
    message: fullyFilled
      ? "Quantidade integral preenchida; trades compatíveis encontrados na carteira."
      : matchedShares > 0
        ? "Preenchimento parcial detectado; a ordem ainda não atingiu a quantidade configurada."
        : "Aguardando trades compatíveis; a API pública não informa se uma ordem sem fill continua aberta.",
    updatedAt: Date.now()
  };
}

function matchesArchivedOrder(entry, trade) {
  const side = entry.rule.side === "buy" ? "BUY" : "SELL";
  const timestamp = Number(trade.timestamp) * (Number(trade.timestamp) < 1e12 ? 1000 : 1);
  const submittedAt = Number(entry.submittedAt) || 0;
  const tradePrice = Number(trade.price);
  const limitPrice = Number(entry.rule.orderLimitCents) / 100;
  const priceWithinLimit = side === "BUY"
    ? tradePrice <= limitPrice + 1e-6
    : tradePrice >= limitPrice - 1e-6;
  return String(trade.token_id) === String(entry.assetId)
    && String(trade.condition_id).toLowerCase() === String(entry.conditionId).toLowerCase()
    && String(trade.proxy_wallet || trade.wallet || "").toLowerCase() === entry.rule.walletAddress.toLowerCase()
    && String(trade.side).toUpperCase() === side
    && Number.isFinite(timestamp)
    && timestamp >= submittedAt - 1000
    && Number.isFinite(tradePrice)
    && priceWithinLimit;
}

function publicTradeKey(trade) {
  return [
    trade.transaction_hash,
    trade.timestamp,
    trade.token_id,
    trade.side,
    trade.size,
    trade.price
  ].join("|");
}
