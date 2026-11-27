const MARKET_ANALYSIS_HISTORY_LIMIT = 2500;
const MARKET_ANALYSIS_BOOK_INTERVAL = 15000;
const MARKET_ANALYSIS_FORECASTS_KEY = "polymakr.marketAnalysisForecasts";
const MARKET_ANALYSIS_FORECAST_VERSION = 3;
const MARKET_ANALYSIS_INDEPENDENT_INTERVAL = 2500;

const MARKET_TIMEFRAME_PROFILES = {
  ultra_short: {
    id: "ultra_short",
    label: "Rápido · 5 min",
    windowMs: 5 * 60 * 1000,
    sampleIntervalMs: 500,
    minSamples: 6,
    minDurationMs: 8 * 1000,
    intrinsicScale: 0.0004,
    momentumScalePct: 0.15,
    weights: { market: 0.22, intrinsic: 0.38, external: 0.22, trend: 0.10, book: 0.08 }
  },
  short: {
    id: "short",
    label: "Curto · 15 min",
    windowMs: 15 * 60 * 1000,
    sampleIntervalMs: 1000,
    minSamples: 8,
    minDurationMs: 12 * 1000,
    intrinsicScale: 0.0008,
    momentumScalePct: 0.25,
    weights: { market: 0.30, intrinsic: 0.34, external: 0.18, trend: 0.10, book: 0.08 }
  },
  medium: {
    id: "medium",
    label: "Médio · 1 hora",
    windowMs: 30 * 60 * 1000,
    sampleIntervalMs: 1500,
    minSamples: 10,
    minDurationMs: 15 * 1000,
    intrinsicScale: 0.0018,
    momentumScalePct: 0.50,
    weights: { market: 0.38, intrinsic: 0.30, external: 0.16, trend: 0.09, book: 0.07 }
  },
  long: {
    id: "long",
    label: "Estendido · 4h+",
    windowMs: 60 * 60 * 1000,
    sampleIntervalMs: 2500,
    minSamples: 12,
    minDurationMs: 20 * 1000,
    intrinsicScale: 0.0040,
    momentumScalePct: 1.00,
    weights: { market: 0.45, intrinsic: 0.28, external: 0.13, trend: 0.08, book: 0.06 }
  }
};

let marketAnalysisKey = "";
let marketAnalysisHistory = [];
let marketAnalysisBooks = null;
let marketAnalysisBookFetchedAt = 0;
let marketAnalysisMetadata = null;
let marketAnalysisTimeframeId = "short";
let marketAnalysisStatus = "";
let marketAnalysisStatusIsError = false;
let marketAnalysisLastSampleAt = 0;
let marketAnalysisRefreshRunning = false;
let marketAnalysisActive = false;
let marketAnalysisTimer = null;
let marketAnalysisIndependentTimer = null;
let marketAnalysisForecasts = {};
let marketAnalysisIndependentPrice = null;
let marketAnalysisIndependentStatus = "";
let marketAnalysisLastPersistAt = 0;

chrome.storage.local.get([MARKET_ANALYSIS_FORECASTS_KEY]).then((stored) => {
  const forecasts = stored[MARKET_ANALYSIS_FORECASTS_KEY];
  marketAnalysisForecasts = forecasts && typeof forecasts === "object" && !Array.isArray(forecasts)
    ? forecasts
    : {};
  if (marketAnalysisActive) renderMarketAnalysis();
}).catch(() => {
  marketAnalysisForecasts = {};
});

function getActiveTimeframeProfile() {
  return MARKET_TIMEFRAME_PROFILES[marketAnalysisTimeframeId] || MARKET_TIMEFRAME_PROFILES.short;
}

function classifyDurationMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  if (minutes <= 7) return "ultra_short";
  if (minutes <= 25) return "short";
  if (minutes <= 90) return "medium";
  return "long";
}

function parseTitleTimeRangeMinutes(text) {
  const match = String(text || "").match(
    /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*[-–]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i
  );
  if (!match) return null;
  const toMinutes = (hourStr, minStr, meridiem, fallbackMeridiem) => {
    let hour = Number(hourStr);
    const minute = Number(minStr || 0);
    const mer = (meridiem || fallbackMeridiem || "").toLowerCase();
    if (mer === "pm" && hour < 12) hour += 12;
    if (mer === "am" && hour === 12) hour = 0;
    return hour * 60 + minute;
  };
  const endMeridiem = match[6] || match[3];
  const startMin = toMinutes(match[1], match[2], match[3], endMeridiem);
  let endMin = toMinutes(match[4], match[5], match[6], match[3]);
  if (endMin <= startMin) endMin += 12 * 60;
  const diff = endMin - startMin;
  return diff > 0 && diff <= 24 * 60 ? diff : null;
}

function detectMarketTimeframe(quote, metadata) {
  const text = [
    quote?.marketTitle,
    quote?.market,
    quote?.marketSlug,
    marketAnalysisKey,
    document.title,
    document.querySelector("h1")?.textContent
  ].filter(Boolean).join(" ");

  const rangeMinutes = parseTitleTimeRangeMinutes(text);
  const fromRange = classifyDurationMinutes(rangeMinutes);
  if (fromRange) return fromRange;

  if (/\b5\s*(?:m|min|mins|minute|minutes)\b|(?:^|[-_])5m(?:[-_]|$)/i.test(text)) return "ultra_short";
  if (/\b15\s*(?:m|min|mins|minute|minutes)\b|(?:^|[-_])15m(?:[-_]|$)/i.test(text)) return "short";
  if (/\b(?:1\s*(?:h|hr|hrs|hour|hours)|60\s*(?:m|min|minutes))\b|(?:^|[-_])1h(?:[-_]|$)/i.test(text)) return "medium";
  if (/\b(?:4\s*(?:h|hr|hrs|hour|hours)|24\s*h|daily)\b|(?:^|[-_])4h(?:[-_]|$)/i.test(text)) return "long";

  if (metadata?.startDate && metadata?.endDate && metadata.endDate > metadata.startDate) {
    const totalMinutes = (metadata.endDate - metadata.startDate) / 60000;
    if (totalMinutes <= 7 * 24 * 60) {
      return classifyDurationMinutes(totalMinutes) || "short";
    }
  }

  if (metadata?.endDate) {
    const remainingMinutes = (metadata.endDate - Date.now()) / 60000;
    if (remainingMinutes > 0) {
      if (remainingMinutes <= 6) return "ultra_short";
      if (remainingMinutes <= 20) return "short";
      if (remainingMinutes <= 75) return "medium";
      return "long";
    }
  }

  return "short";
}

function observeMarketAnalysisQuotes(currentQuotes, currentMarketKey) {
  if (currentMarketKey !== marketAnalysisKey) {
    marketAnalysisKey = currentMarketKey;
    marketAnalysisHistory = [];
    marketAnalysisBooks = null;
    marketAnalysisBookFetchedAt = 0;
    marketAnalysisMetadata = null;
    marketAnalysisLastSampleAt = 0;
    marketAnalysisIndependentPrice = null;
    marketAnalysisIndependentStatus = "";
    marketAnalysisStatus = currentMarketKey ? "Coletando cotações observadas nesta sessão." : "";
    marketAnalysisStatusIsError = false;
    const upQuote = currentQuotes.find((quote) => quote.outcome === "Up");
    marketAnalysisTimeframeId = currentMarketKey ? detectMarketTimeframe(upQuote, null) : "short";
    if (marketAnalysisActive) {
      refreshMarketAnalysisIndependentPrice();
      refreshMarketAnalysisBook();
    }
  }
  if (!currentMarketKey) return;

  const up = currentQuotes.find((quote) => quote.outcome === "Up");
  const down = currentQuotes.find((quote) => quote.outcome === "Down");
  if (!up || !down || !Number.isFinite(up.price) || !Number.isFinite(down.price)) return;

  const detected = detectMarketTimeframe(up, marketAnalysisMetadata);
  if (detected !== marketAnalysisTimeframeId) {
    marketAnalysisTimeframeId = detected;
  }

  const profile = getActiveTimeframeProfile();
  const now = Date.now();
  if (now - marketAnalysisLastSampleAt >= profile.sampleIntervalMs) {
    marketAnalysisHistory.push({ at: now, up: up.price, down: down.price });
    marketAnalysisHistory = marketAnalysisHistory.slice(-MARKET_ANALYSIS_HISTORY_LIMIT);
    marketAnalysisLastSampleAt = now;
    if (marketAnalysisActive) renderMarketAnalysis();
  }
}

function startMarketAnalysis() {
  marketAnalysisActive = true;
  renderMarketAnalysis();
  refreshMarketAnalysisIndependentPrice();
  window.clearTimeout(marketAnalysisIndependentTimer);
  marketAnalysisIndependentTimer = window.setTimeout(refreshMarketAnalysisIndependentPriceLoop,
    MARKET_ANALYSIS_INDEPENDENT_INTERVAL);
  refreshMarketAnalysisBook();
}

function stopMarketAnalysis() {
  marketAnalysisActive = false;
  window.clearTimeout(marketAnalysisTimer);
  window.clearTimeout(marketAnalysisIndependentTimer);
  marketAnalysisTimer = null;
  marketAnalysisIndependentTimer = null;
}

function refreshMarketAnalysisIndependentPriceLoop() {
  refreshMarketAnalysisIndependentPrice();
  if (marketAnalysisActive) {
    marketAnalysisIndependentTimer = window.setTimeout(refreshMarketAnalysisIndependentPriceLoop,
      MARKET_ANALYSIS_INDEPENDENT_INTERVAL);
  }
}

async function refreshMarketAnalysisIndependentPrice() {
  if (!activeMarketKey) return;
  const symbol = marketAnalysisIndependentSymbol();
  if (!symbol) {
    marketAnalysisIndependentStatus = "Fonte independente indisponível para este ativo.";
    marketAnalysisIndependentPrice = null;
    if (marketAnalysisActive) renderMarketAnalysis();
    return;
  }
  try {
    const response = await chrome.runtime.sendMessage({
      type: "POLYMAKR_ORACLE_EXTERNAL_DATA",
      symbol,
      timeframe: marketAnalysisTimeframeId
    });
    if (!response || response.error) throw new Error(response?.error || "Falha ao consultar fonte independente.");
    marketAnalysisIndependentPrice = response.result;
    marketAnalysisIndependentStatus = "";
  } catch (error) {
    marketAnalysisIndependentPrice = null;
    marketAnalysisIndependentStatus = error.message || String(error);
  }
  if (marketAnalysisActive) renderMarketAnalysis();
}

function marketAnalysisIndependentSymbol() {
  const up = quotes.find((quote) => quote.outcome === "Up" && quoteMarketKey(quote) === activeMarketKey);
  const text = [
    up?.marketTitle,
    up?.market,
    up?.marketSlug,
    activeMarketKey,
    document.title,
    document.querySelector("h1")?.textContent,
    document.body?.innerText
  ].filter(Boolean).join(" ").toLowerCase();
  if (/\bbtc\b|bitcoin/.test(text)) return "BTCUSDT";
  if (/\beth\b|ethereum/.test(text)) return "ETHUSDT";
  if (/\bsol\b|solana/.test(text)) return "SOLUSDT";
  if (/\bxrp\b|ripple/.test(text)) return "XRPUSDT";
  if (/\bdoge\b|dogecoin/.test(text)) return "DOGEUSDT";
  if (/\bada\b|cardano/.test(text)) return "ADAUSDT";
  if (/\bavax\b|avalanche/.test(text)) return "AVAXUSDT";
  if (/\bbnb\b|binance/.test(text)) return "BNBUSDT";
  if (/\blink\b|chainlink/.test(text)) return "LINKUSDT";
  if (/\bsui\b/.test(text)) return "SUIUSDT";
  if (/\bltc\b|litecoin/.test(text)) return "LTCUSDT";
  if (/\bmatic\b|\bpol\b|polygon/.test(text)) return "POLUSDT";
  return null;
}

async function refreshMarketAnalysisBook() {
  if (marketAnalysisRefreshRunning) return;
  window.clearTimeout(marketAnalysisTimer);
  marketAnalysisTimer = null;
  marketAnalysisRefreshRunning = true;
  const refreshButton = shadow.querySelector(".analysis-refresh");
  if (refreshButton) refreshButton.disabled = true;
  try {
    const up = quotes.find((quote) => quote.outcome === "Up" && quoteMarketKey(quote) === activeMarketKey);
    const down = quotes.find((quote) => quote.outcome === "Down" && quoteMarketKey(quote) === activeMarketKey);
    if (!activeMarketKey || !up || !down) {
      marketAnalysisStatus = "Abra um mercado com resultados Up e Down para carregar a análise.";
      marketAnalysisStatusIsError = false;
      return;
    }

    const marketData = await resolveMarketTradingData(up);
    marketAnalysisMetadata = marketData;
    marketAnalysisTimeframeId = detectMarketTimeframe(up, marketData);

    const tokenIds = marketData.outcomeAssets || {};
    if (!marketData.conditionId || !/^\d+$/.test(String(tokenIds.up || ""))
      || !/^\d+$/.test(String(tokenIds.down || ""))) {
      throw new Error("O mercado não forneceu identificadores válidos para os resultados Up e Down.");
    }
    const [upBook, downBook] = await Promise.all([
      fetchSimulationBook(tokenIds.up),
      fetchSimulationBook(tokenIds.down)
    ]);
    if (activeMarketKey !== marketAnalysisKey || quoteMarketKey(up) !== activeMarketKey) return;
    marketAnalysisBooks = { Up: upBook, Down: downBook };
    marketAnalysisBookFetchedAt = Date.now();
    marketAnalysisStatus = "Livro de ofertas e metadados atualizados.";
    marketAnalysisStatusIsError = false;
  } catch (error) {
    marketAnalysisStatus = `Não foi possível atualizar o livro de ofertas: ${error.message || String(error)}`;
    marketAnalysisStatusIsError = true;
  } finally {
    marketAnalysisRefreshRunning = false;
    if (refreshButton) refreshButton.disabled = false;
    if (marketAnalysisActive) {
      renderMarketAnalysis();
      marketAnalysisTimer = window.setTimeout(() => {
        if (marketAnalysisActive) refreshMarketAnalysisBook();
      }, MARKET_ANALYSIS_BOOK_INTERVAL);
    }
  }
}

function renderMarketAnalysis() {
  const title = shadow.querySelector(".analysis-market-title");
  const status = shadow.querySelector(".analysis-status");
  const up = quotes.find((quote) => quote.outcome === "Up" && quoteMarketKey(quote) === activeMarketKey);
  const down = quotes.find((quote) => quote.outcome === "Down" && quoteMarketKey(quote) === activeMarketKey);
  title.textContent = up?.marketTitle || up?.market || "Abra um mercado com resultados Up/Down.";

  const profile = getActiveTimeframeProfile();
  const now = Date.now();
  const timeframeBadge = shadow.querySelector('[data-analysis-badge="timeframe"]');
  const remainingBadge = shadow.querySelector('[data-analysis-badge="remaining"]');
  const windowBadge = shadow.querySelector('[data-analysis-badge="window"]');
  if (timeframeBadge) {
    timeframeBadge.textContent = activeMarketKey ? `Mercado: ${profile.label}` : "Sem mercado ativo";
  }
  if (remainingBadge) {
    const endDate = marketAnalysisMetadata?.endDate;
    if (activeMarketKey && Number.isFinite(endDate)) {
      const remMs = Math.max(0, endDate - now);
      remainingBadge.textContent = remMs > 0
        ? `Restam: ${formatMarketAnalysisCountdown(remMs)}`
        : "Encerrado / aguardando resolução";
    } else {
      remainingBadge.textContent = "Tempo restante: —";
    }
  }
  if (windowBadge) {
    windowBadge.textContent = `Janela: ${formatMarketAnalysisDuration(profile.windowMs)} (${(profile.sampleIntervalMs / 1000).toFixed(1)}s)`;
  }

  const realValue = shadow.querySelector('[data-analysis-value="real"]');
  const displayedValue = shadow.querySelector('[data-analysis-value="displayed"]');
  const beatValue = shadow.querySelector('[data-analysis-value="beat"]');
  const trendValue = shadow.querySelector('[data-analysis-value="trend"]');
  const forecastValue = shadow.querySelector('[data-analysis-value="forecast"]');

  const windowSamples = marketAnalysisHistory.filter((sample) =>
    sample.at >= now - profile.windowMs
  );
  const first = windowSamples[0];
  const last = windowSamples[windowSamples.length - 1];

  const marketPrices = readMarketValueDifference();
  realValue.textContent = marketAnalysisIndependentPrice
    ? formatMarketAnalysisAssetPrice(marketAnalysisIndependentPrice.price)
    : "Não localizado";
  beatValue.textContent = marketPrices.priceToBeat === null
    ? "Não localizado"
    : formatMarketAnalysisAssetPrice(marketPrices.priceToBeat);
  displayedValue.textContent = marketPrices.currentPrice === null
    ? "Não localizado"
    : formatMarketAnalysisAssetPrice(marketPrices.currentPrice);
  shadow.querySelector('[data-analysis-detail="real"]').textContent =
    marketAnalysisIndependentStatus
      ? marketAnalysisIndependentStatus
      : marketAnalysisIndependentPrice
        ? `${marketAnalysisIndependentPrice.source} · dif. vs Beat: ${formatMarketAnalysisDifference(marketAnalysisIndependentPrice.price - marketPrices.priceToBeat)}`
        : "Consultando fonte independente.";
  shadow.querySelector('[data-analysis-detail="displayed"]').textContent =
    marketPrices.currentPrice === null
      ? "Current/Final price não encontrado sem ambiguidade."
      : `Polymarket · dif. vs Beat: ${formatMarketAnalysisDifference(marketPrices.currentPrice - marketPrices.priceToBeat)}`
      + (marketAnalysisIndependentPrice
        ? ` · descolamento: ${formatMarketAnalysisDifference(marketPrices.currentPrice - marketAnalysisIndependentPrice.price)}`
        : "");
  shadow.querySelector('[data-analysis-detail="beat"]').textContent =
    marketPrices.priceToBeat === null
      ? "Limite exibido pelo mercado não encontrado."
      : "Limite usado para resolver o resultado. Independente vs Beat acima.";

  if (first && last && first !== last) {
    const movement = last.up - first.up;
    const observedPeriod = formatMarketAnalysisDuration(last.at - first.at);
    trendValue.previousElementSibling.textContent = `Tendência Up · ${observedPeriod}`;
    const direction = movement >= 0.3 ? "Alta ↑" : movement <= -0.3 ? "Baixa ↓" : "Lateral";
    trendValue.textContent = direction;
    trendValue.className = movement >= 0.3 ? "analysis-up" : movement <= -0.3 ? "analysis-down" : "";
    shadow.querySelector('[data-analysis-detail="trend"]').textContent =
      `Up: ${first.up.toFixed(1)}¢ → ${last.up.toFixed(1)}¢ · ${movement > 0 ? "+" : ""}${movement.toFixed(1)} pp.`;
  } else {
    trendValue.textContent = "Coletando…";
    trendValue.className = "";
    trendValue.previousElementSibling.textContent = `Tendência Up · janela ${formatMarketAnalysisDuration(profile.windowMs)}`;
    shadow.querySelector('[data-analysis-detail="trend"]').textContent =
      "A tendência aparece após observar o mercado por alguns segundos.";
  }

  const oracle = computeMarketOracle(up, down, windowSamples, marketPrices, profile, now);
  if (oracle) {
    forecastValue.textContent = `${oracle.label} · ${oracle.probability.toFixed(0)}%`;
    forecastValue.className = oracle.outcome === "Up" ? "analysis-up" : oracle.outcome === "Down" ? "analysis-down" : "";
    const edgeText = oracle.edgePp >= 0 ? `+${oracle.edgePp.toFixed(1)}` : oracle.edgePp.toFixed(1);
    shadow.querySelector('[data-analysis-detail="forecast"]').textContent =
      `Confiança ${oracle.confidence} · ${edgeText} pp vs mercado · ${new Date(oracle.updatedAt).toLocaleTimeString("pt-BR")}`;
  } else {
    forecastValue.textContent = "Coletando…";
    forecastValue.className = "";
    const elapsed = last && first ? last.at - first.at : 0;
    const remainingSec = Math.max(0, Math.ceil((profile.minDurationMs - elapsed) / 1000));
    shadow.querySelector('[data-analysis-detail="forecast"]').textContent =
      windowSamples.length < profile.minSamples
        ? `Aguardando coleta inicial: ${windowSamples.length}/${profile.minSamples} amostras (${profile.label}).`
        : remainingSec > 0
          ? `Consolidando sinais do Oráculo em ~${remainingSec} s.`
          : "Aguardando cotações Up/Down válidas.";
  }
  renderOracleSignals(oracle, profile);

  status.textContent = marketAnalysisStatusIsError
    ? marketAnalysisStatus
    : !activeMarketKey
      ? "Abra um mercado com resultados Up e Down para carregar a análise."
      : marketAnalysisBookFetchedAt
        ? `Cotações observadas na página · livro atualizado às ${new Date(marketAnalysisBookFetchedAt).toLocaleTimeString("pt-BR")}.`
        : "Cotações observadas na página · aguardando atualização do livro.";
  status.classList.toggle("error", marketAnalysisStatusIsError);
  renderMarketAnalysisChart(windowSamples, now, profile.windowMs);
  shadow.querySelector(".analysis-sample-count").textContent =
    `${windowSamples.length} ${windowSamples.length === 1 ? "observação" : "observações"} na janela de ${formatMarketAnalysisDuration(profile.windowMs)}`;
  renderMarketAnalysisBooks();
}

function computeMarketOracle(up, down, samples, marketPrices, profile, now) {
  if (!activeMarketKey || !up || !down) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last) return null;
  if (samples.length < profile.minSamples || last.at - first.at < profile.minDurationMs) {
    return null;
  }

  const marketUp = up.price / 100;
  const weights = profile.weights;
  let weightedSum = 0;
  let totalWeight = 0;
  const signals = [];

  // 1. Market consensus
  weightedSum += weights.market * marketUp;
  totalWeight += weights.market;

  // 2. Intrinsic value (External spot or displayed price vs Price To Beat + time remaining + volatility)
  const refPrice = marketAnalysisIndependentPrice?.price ?? marketPrices.currentPrice;
  const beat = marketPrices.priceToBeat;
  const klines = marketAnalysisIndependentPrice?.klines || null;
  const endDate = marketAnalysisMetadata?.endDate;
  const remainingMinutes = Number.isFinite(endDate) && endDate > now
    ? (endDate - now) / 60000
    : null;

  let intrinsicUp = null;
  let intrinsicDetail = "Price To Beat não localizado na página.";
  if (Number.isFinite(refPrice) && refPrice > 0 && Number.isFinite(beat) && beat > 0) {
    const distancePct = (refPrice - beat) / beat;
    if (klines?.sigmaPerMinute > 0 && Number.isFinite(remainingMinutes) && remainingMinutes > 0) {
      const expectedVol = klines.sigmaPerMinute * Math.sqrt(Math.max(remainingMinutes, 0.25));
      const z = distancePct / Math.max(expectedVol, 0.00015);
      intrinsicUp = 1 / (1 + Math.exp(-1.7 * Math.max(-8, Math.min(8, z))));
      intrinsicDetail = `Distância ${(distancePct * 100).toFixed(3)}% · σ ${(klines.sigmaPerMinute * 100).toFixed(3)}%/min · z=${z.toFixed(2)}`;
    } else {
      intrinsicUp = 1 / (1 + Math.exp(-distancePct / profile.intrinsicScale));
      intrinsicDetail = `Distância ${(distancePct * 100).toFixed(3)}% vs Beat (${marketAnalysisIndependentPrice ? marketAnalysisIndependentPrice.source : "Polymarket"})`;
    }
    weightedSum += weights.intrinsic * intrinsicUp;
    totalWeight += weights.intrinsic;
  }
  signals.push({
    key: "intrinsic",
    prob: intrinsicUp,
    detail: intrinsicDetail
  });

  // 3. External momentum + taker buy flow (from Binance klines)
  let externalUp = null;
  let externalDetail = "Aguardando histórico externo (klines).";
  if (klines) {
    const shortRatio = profile.id === "ultra_short" ? 0.72 : profile.id === "short" ? 0.55 : 0.35;
    const blendedMomPct = shortRatio * klines.momentumShortPct + (1 - shortRatio) * klines.momentumMediumPct;
    const momScore = 0.5 + 0.5 * Math.tanh(blendedMomPct / profile.momentumScalePct);
    const flowBias = Math.max(-0.5, Math.min(0.5, (klines.takerBuyRatio - 0.5) * 1.6));
    const flowScore = 0.5 + flowBias;
    externalUp = 0.72 * momScore + 0.28 * flowScore;
    weightedSum += weights.external * externalUp;
    totalWeight += weights.external;
    externalDetail = `Mom. ${blendedMomPct >= 0 ? "+" : ""}${blendedMomPct.toFixed(2)}% (${klines.interval}) · Compra agressiva ${(klines.takerBuyRatio * 100).toFixed(0)}%`;
  }
  signals.push({
    key: "external",
    prob: externalUp,
    detail: externalDetail
  });

  // 4. Internal Polymarket quote trend (full window + recent acceleration)
  const movement = last.up - first.up;
  const recentSlice = samples.slice(-Math.max(3, Math.floor(samples.length * 0.3)));
  const recentMove = recentSlice[recentSlice.length - 1].up - recentSlice[0].up;
  const blendedMove = 0.55 * movement + 0.45 * recentMove * 1.5;
  const trendUp = 0.5 + Math.max(-18, Math.min(18, blendedMove)) / 36;
  weightedSum += weights.trend * trendUp;
  totalWeight += weights.trend;
  signals.push({
    key: "internal",
    prob: 0.65 * trendUp + 0.35 * marketUp,
    detail: `Mercado ${up.price.toFixed(1)}¢ · Tendência ${movement >= 0 ? "+" : ""}${movement.toFixed(1)} pp na janela`
  });

  // 5. CLOB Order book pressure (combining Up and inverse Down imbalance)
  let bookUp = null;
  let bookDetail = "Livro de ofertas ainda não carregado.";
  const upBook = marketAnalysisBooks?.Up;
  const downBook = marketAnalysisBooks?.Down;
  if (upBook || downBook) {
    const calcImb = (book) => {
      if (!book) return null;
      const b = marketAnalysisDepth(book.bids);
      const a = marketAnalysisDepth(book.asks);
      return b + a > 0 ? (b - a) / (b + a) : null;
    };
    const upImb = calcImb(upBook);
    const downImb = calcImb(downBook);
    const parts = [];
    if (upImb !== null) parts.push(upImb);
    if (downImb !== null) parts.push(-downImb);
    if (parts.length > 0) {
      const netImb = parts.reduce((s, v) => s + v, 0) / parts.length;
      bookUp = 0.5 + Math.max(-1, Math.min(1, netImb)) * 0.5;
      weightedSum += weights.book * bookUp;
      totalWeight += weights.book;
      bookDetail = `Desequilíbrio líquido ${netImb >= 0 ? "+" : ""}${(netImb * 100).toFixed(1)}% (bids vs asks)`;
    }
  }
  signals.push({
    key: "book",
    prob: bookUp,
    detail: bookDetail
  });

  const probabilityUp = Math.max(0.01, Math.min(0.99, totalWeight > 0 ? weightedSum / totalWeight : marketUp));
  const outcome = probabilityUp >= 0.54 ? "Up" : probabilityUp <= 0.46 ? "Down" : "Equilíbrio";
  const displayProb = outcome === "Down" ? (1 - probabilityUp) * 100 : probabilityUp * 100;
  const edgePp = (probabilityUp - marketUp) * 100;

  // Confidence scoring
  const availableProbs = [marketUp, intrinsicUp, externalUp, trendUp, bookUp].filter((p) => p !== null);
  const targetSide = probabilityUp >= 0.5 ? 1 : -1;
  const agreementCount = availableProbs.filter((p) => (p - 0.5) * targetSide > 0.015).length;
  const agreementRatio = availableProbs.length ? agreementCount / availableProbs.length : 0;
  const completeness = (intrinsicUp !== null ? 0.3 : 0) + (externalUp !== null ? 0.3 : 0) + (bookUp !== null ? 0.2 : 0) + Math.min(0.2, (samples.length / Math.max(profile.minSamples * 2, 12)) * 0.2);
  const margin = Math.abs(probabilityUp - 0.5);
  const confScore = 0.45 * agreementRatio + 0.35 * completeness + 0.20 * Math.min(1, margin / 0.25);
  const confidence = confScore >= 0.72 && margin >= 0.06 ? "Alta" : confScore >= 0.48 ? "Média" : "Baixa";

  const forecast = {
    version: MARKET_ANALYSIS_FORECAST_VERSION,
    timeframe: profile.id,
    outcome,
    label: outcome === "Up" ? "Alta provável" : outcome === "Down" ? "Baixa provável" : "Equilíbrio",
    probability: displayProb,
    probabilityUp: probabilityUp * 100,
    edgePp,
    confidence,
    signals,
    updatedAt: now
  };

  marketAnalysisForecasts[activeMarketKey] = forecast;
  if (now - marketAnalysisLastPersistAt >= 5000) {
    marketAnalysisLastPersistAt = now;
    chrome.storage.local.set({
      [MARKET_ANALYSIS_FORECASTS_KEY]: marketAnalysisForecasts
    }).catch(() => { });
  }
  return forecast;
}

function renderOracleSignals(oracle, profile) {
  const confBadge = shadow.querySelector("[data-oracle-confidence]");
  if (confBadge) {
    confBadge.textContent = oracle
      ? `Confiança ${oracle.confidence} · ${profile.label}`
      : `Aguardando dados · ${profile.label}`;
    confBadge.className = `analysis-oracle-confidence ${oracle ? oracle.confidence.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "") : ""}`;
  }

  for (const key of ["intrinsic", "external", "internal", "book"]) {
    const card = shadow.querySelector(`[data-oracle-signal="${key}"]`);
    if (!card) continue;
    const badge = card.querySelector("[data-signal-direction]");
    const detailEl = card.querySelector("[data-signal-detail]");
    const signal = oracle?.signals?.find((s) => s.key === key);
    if (!signal || signal.prob === null) {
      badge.textContent = "—";
      badge.className = "analysis-signal-dir";
      detailEl.textContent = signal?.detail || "Aguardando coleta…";
      continue;
    }
    const isUp = signal.prob >= 0.53;
    const isDown = signal.prob <= 0.47;
    badge.textContent = isUp
      ? `Alta ${(signal.prob * 100).toFixed(0)}%`
      : isDown
        ? `Baixa ${((1 - signal.prob) * 100).toFixed(0)}%`
        : `Neutro ${(signal.prob * 100).toFixed(0)}%`;
    badge.className = `analysis-signal-dir ${isUp ? "up" : isDown ? "down" : "neutral"}`;
    detailEl.textContent = signal.detail;
  }
}

function renderMarketAnalysisChart(samples, now, windowMs) {
  const chart = shadow.querySelector(".analysis-chart");
  const upPath = chart.querySelector(".analysis-chart-up");
  const downPath = chart.querySelector(".analysis-chart-down");
  const startLabel = chart.querySelector('[data-chart-label="start"]');
  const midLabel = chart.querySelector('[data-chart-label="mid"]');
  if (startLabel) startLabel.textContent = `-${formatMarketAnalysisDuration(windowMs)}`;
  if (midLabel) midLabel.textContent = `-${formatMarketAnalysisDuration(windowMs / 2)}`;

  if (samples.length < 2) {
    upPath.setAttribute("d", "");
    downPath.setAttribute("d", "");
    return;
  }

  const windowStart = now - windowMs;
  const makePath = (outcome) => samples.map((sample, index) => {
    const x = 40 + ((sample.at - windowStart) / windowMs) * 550;
    const y = 150 - (sample[outcome] / 100) * 130;
    return `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(" ");
  upPath.setAttribute("d", makePath("up"));
  downPath.setAttribute("d", makePath("down"));
}

function renderMarketAnalysisBooks() {
  for (const outcome of ["Up", "Down"]) {
    const card = shadow.querySelector(`[data-analysis-book="${outcome}"]`);
    const book = marketAnalysisBooks?.[outcome];
    const spreadValue = card.querySelector('[data-book-value="spread"]');
    const quotesValue = card.querySelector('[data-book-value="quotes"]');
    const depthValue = card.querySelector('[data-book-value="depth"]');
    const imbalanceValue = card.querySelector('[data-book-value="imbalance"]');
    if (!book) {
      quotesValue.textContent = "—";
      spreadValue.textContent = "—";
      depthValue.textContent = "—";
      imbalanceValue.textContent = "—";
      continue;
    }

    const bid = book.bids[0];
    const ask = book.asks[0];
    quotesValue.textContent = bid && ask
      ? `${(bid.price * 100).toFixed(1)}¢ / ${(ask.price * 100).toFixed(1)}¢`
      : "Sem bid ou ask";
    spreadValue.textContent = bid && ask
      ? `${((ask.price - bid.price) * 100).toFixed(1)}¢`
      : "—";
    const bidDepth = marketAnalysisDepth(book.bids);
    const askDepth = marketAnalysisDepth(book.asks);
    depthValue.textContent = `${formatMarketAnalysisUsd(bidDepth)} / ${formatMarketAnalysisUsd(askDepth)}`;
    const totalDepth = bidDepth + askDepth;
    const imbalance = totalDepth > 0 ? ((bidDepth - askDepth) / totalDepth) * 100 : null;
    imbalanceValue.textContent = imbalance === null
      ? "Sem profundidade"
      : `${imbalance > 0 ? "+" : ""}${imbalance.toFixed(1)}% ${imbalance > 0 ? "mais bids" : imbalance < 0 ? "mais asks" : "equilibrado"}`;
  }
}

function marketAnalysisDepth(levels) {
  return levels.slice(0, 5).reduce((total, level) => total + level.price * level.size, 0);
}

function formatMarketAnalysisUsd(value) {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2
  }).format(value);
}

function formatMarketAnalysisAssetPrice(value) {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value);
}

function formatMarketAnalysisDifference(value) {
  if (!Number.isFinite(value)) return "—";
  const formatted = formatMarketAnalysisAssetPrice(Math.abs(value));
  return `${value > 0 ? "+" : value < 0 ? "-" : ""}${formatted.replace("US$", "")}`;
}

function formatMarketAnalysisDuration(milliseconds) {
  const minutes = Math.round(milliseconds / 60000);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const remMin = minutes % 60;
    return remMin > 0 ? `${hours}h ${remMin}min` : `${hours}h`;
  }
  return minutes > 0 ? `${minutes} min` : `${Math.max(1, Math.floor(milliseconds / 1000))} s`;
}

function formatMarketAnalysisCountdown(milliseconds) {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}
