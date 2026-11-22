const MARKET_ANALYSIS_SAMPLE_INTERVAL = 1500;
const MARKET_ANALYSIS_HISTORY_LIMIT = 500;
const MARKET_ANALYSIS_BOOK_INTERVAL = 15000;
const MARKET_ANALYSIS_WINDOW = 5 * 60 * 1000;
const MARKET_ANALYSIS_FORECASTS_KEY = "polymakr.marketAnalysisForecasts";
const MARKET_ANALYSIS_FORECAST_VERSION = 2;
const MARKET_ANALYSIS_FORECAST_MIN_SAMPLES = 20;
const MARKET_ANALYSIS_FORECAST_MIN_DURATION = 60 * 1000;
const MARKET_ANALYSIS_INDEPENDENT_INTERVAL = 2000;
let marketAnalysisKey = "";
let marketAnalysisHistory = [];
let marketAnalysisBooks = null;
let marketAnalysisBookFetchedAt = 0;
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

chrome.storage.local.get([MARKET_ANALYSIS_FORECASTS_KEY]).then((stored) => {
  const forecasts = stored[MARKET_ANALYSIS_FORECASTS_KEY];
  marketAnalysisForecasts = forecasts && typeof forecasts === "object" && !Array.isArray(forecasts)
    ? forecasts
    : {};
  if (marketAnalysisActive) renderMarketAnalysis();
}).catch(() => {
  marketAnalysisForecasts = {};
});

function observeMarketAnalysisQuotes(currentQuotes, currentMarketKey) {
  if (currentMarketKey !== marketAnalysisKey) {
    marketAnalysisKey = currentMarketKey;
    marketAnalysisHistory = [];
    marketAnalysisBooks = null;
    marketAnalysisBookFetchedAt = 0;
    marketAnalysisLastSampleAt = 0;
    marketAnalysisIndependentPrice = null;
    marketAnalysisIndependentStatus = "";
    marketAnalysisStatus = currentMarketKey ? "Coletando cotações observadas nesta sessão." : "";
    marketAnalysisStatusIsError = false;
    if (marketAnalysisActive) refreshMarketAnalysisIndependentPrice();
  }
  if (!currentMarketKey) return;

  const up = currentQuotes.find((quote) => quote.outcome === "Up");
  const down = currentQuotes.find((quote) => quote.outcome === "Down");
  if (!up || !down || !Number.isFinite(up.price) || !Number.isFinite(down.price)) return;

  const now = Date.now();
  if (now - marketAnalysisLastSampleAt >= MARKET_ANALYSIS_SAMPLE_INTERVAL) {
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
      type: "POLYMAKR_INDEPENDENT_ASSET_PRICE",
      symbol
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
  const pageText = [
    up?.marketTitle,
    up?.market,
    up?.marketSlug,
    activeMarketKey,
    document.title,
    document.querySelector("h1")?.textContent,
    document.body?.innerText
  ].filter(Boolean).join(" ").toLowerCase();
  const text = pageText;
  if (/\bbtc\b|bitcoin/.test(text)) return "BTCUSDT";
  if (/\beth\b|ethereum/.test(text)) return "ETHUSDT";
  if (/\bsol\b|solana/.test(text)) return "SOLUSDT";
  if (/\bxrp\b|ripple/.test(text)) return "XRPUSDT";
  return null;
}
async function refreshMarketAnalysisBook() {
  if (marketAnalysisRefreshRunning) return;
  window.clearTimeout(marketAnalysisTimer);
  marketAnalysisTimer = null;
  marketAnalysisRefreshRunning = true;
  const refreshButton = shadow.querySelector(".analysis-refresh");
  refreshButton.disabled = true;
  try {
    const up = quotes.find((quote) => quote.outcome === "Up" && quoteMarketKey(quote) === activeMarketKey);
    const down = quotes.find((quote) => quote.outcome === "Down" && quoteMarketKey(quote) === activeMarketKey);
    if (!activeMarketKey || !up || !down) {
      marketAnalysisStatus = "Abra um mercado com resultados Up e Down para carregar a análise.";
      marketAnalysisStatusIsError = false;
      return;
    }

    const marketData = await resolveMarketTradingData(up);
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
    marketAnalysisStatus = "Livro de ofertas atualizado.";
    marketAnalysisStatusIsError = false;
  } catch (error) {
    marketAnalysisStatus = `Não foi possível atualizar o livro de ofertas: ${error.message || String(error)}`;
    marketAnalysisStatusIsError = true;
  } finally {
    marketAnalysisRefreshRunning = false;
    refreshButton.disabled = false;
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

  const realValue = shadow.querySelector('[data-analysis-value="real"]');
  const displayedValue = shadow.querySelector('[data-analysis-value="displayed"]');
  const beatValue = shadow.querySelector('[data-analysis-value="beat"]');
  const trendValue = shadow.querySelector('[data-analysis-value="trend"]');
  const forecastValue = shadow.querySelector('[data-analysis-value="forecast"]');
  const now = Date.now();
  const windowSamples = marketAnalysisHistory.filter((sample) =>
    sample.at >= now - MARKET_ANALYSIS_WINDOW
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
    trendValue.previousElementSibling.textContent = "Tendência Up · janela observada";
    shadow.querySelector('[data-analysis-detail="trend"]').textContent =
      "A tendência aparece após observar o mercado por algum tempo.";
  }

  ensureMarketAnalysisForecast(up, down, windowSamples, marketPrices);
  const forecast = activeMarketKey ? marketAnalysisForecasts[activeMarketKey] : null;
  if (forecast?.version === MARKET_ANALYSIS_FORECAST_VERSION) {
    forecastValue.textContent = `${forecast.label} · ${forecast.probability.toFixed(0)}%`;
    forecastValue.className = forecast.outcome === "Up" ? "analysis-up" : forecast.outcome === "Down" ? "analysis-down" : "";
    shadow.querySelector('[data-analysis-detail="forecast"]').textContent =
      `Previsão fixa criada às ${new Date(forecast.createdAt).toLocaleTimeString("pt-BR")}; não será recalculada.`;
  } else {
    forecastValue.textContent = "Calculando…";
    forecastValue.className = "";
    const elapsed = last && first ? last.at - first.at : 0;
    const remainingSeconds = Math.max(0, Math.ceil((MARKET_ANALYSIS_FORECAST_MIN_DURATION - elapsed) / 1000));
    shadow.querySelector('[data-analysis-detail="forecast"]').textContent =
      windowSamples.length < MARKET_ANALYSIS_FORECAST_MIN_SAMPLES
        ? `Aguardar coleta: ${windowSamples.length}/${MARKET_ANALYSIS_FORECAST_MIN_SAMPLES} observações e pelo menos 60 s.`
        : remainingSeconds > 0
          ? `Consolidação em aproximadamente ${remainingSeconds} s.`
          : "Calculando previsão com os dados consolidados.";
  }

  status.textContent = marketAnalysisStatusIsError
    ? marketAnalysisStatus
    : !activeMarketKey
      ? "Abra um mercado com resultados Up e Down para carregar a análise."
      : marketAnalysisBookFetchedAt
        ? `Cotações observadas na página · livro atualizado às ${new Date(marketAnalysisBookFetchedAt).toLocaleTimeString("pt-BR")}.`
        : "Cotações observadas na página · aguardando atualização do livro.";
  status.classList.toggle("error", marketAnalysisStatusIsError);
  renderMarketAnalysisChart(windowSamples, now);
  shadow.querySelector(".analysis-sample-count").textContent =
    `${windowSamples.length} ${windowSamples.length === 1 ? "observação" : "observações"} na janela`;
  renderMarketAnalysisBooks();
}

function renderMarketAnalysisChart(samples, now) {
  const chart = shadow.querySelector(".analysis-chart");
  const upPath = chart.querySelector(".analysis-chart-up");
  const downPath = chart.querySelector(".analysis-chart-down");
  if (samples.length < 2) {
    upPath.setAttribute("d", "");
    downPath.setAttribute("d", "");
    return;
  }

  const windowStart = now - MARKET_ANALYSIS_WINDOW;
  const makePath = (outcome) => samples.map((sample, index) => {
    const x = 40 + ((sample.at - windowStart) / MARKET_ANALYSIS_WINDOW) * 550;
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

function ensureMarketAnalysisForecast(up, down, samples, marketPrices) {
  if (!activeMarketKey) return;
  const existing = marketAnalysisForecasts[activeMarketKey];
  if (existing?.version === MARKET_ANALYSIS_FORECAST_VERSION) return;
  if (!up || !down || samples.length < MARKET_ANALYSIS_FORECAST_MIN_SAMPLES
    || marketPrices.priceToBeat === null || marketPrices.priceToBeat <= 0
    || !marketAnalysisIndependentPrice?.price) return;

  const first = samples[0];
  const last = samples[samples.length - 1];
  if (last.at - first.at < MARKET_ANALYSIS_FORECAST_MIN_DURATION) return;
  const movement = last.up - first.up;
  const distance = marketAnalysisIndependentPrice.price - marketPrices.priceToBeat;
  const scale = Math.max(Math.abs(marketPrices.priceToBeat) * 0.0005, 25);
  const intrinsicUp = 1 / (1 + Math.exp(-distance / scale));
  const marketUp = up.price / 100;
  const trendUp = 0.5 + Math.max(-20, Math.min(20, movement)) / 40;

  let imbalance = 0;
  const upBook = marketAnalysisBooks?.Up;
  if (upBook) {
    const bidDepth = marketAnalysisDepth(upBook.bids);
    const askDepth = marketAnalysisDepth(upBook.asks);
    const totalDepth = bidDepth + askDepth;
    if (totalDepth > 0) imbalance = (bidDepth - askDepth) / totalDepth;
  }
  const bookUp = 0.5 + Math.max(-1, Math.min(1, imbalance)) * 0.5;
  const probabilityUp = Math.max(0.01, Math.min(0.99,
    0.55 * marketUp + 0.30 * intrinsicUp + 0.10 * trendUp + 0.05 * bookUp
  ));

  const outcome = probabilityUp >= 0.55 ? "Up" : probabilityUp <= 0.45 ? "Down" : "Equilíbrio";
  const forecast = {
    version: MARKET_ANALYSIS_FORECAST_VERSION,
    outcome,
    label: outcome === "Up" ? "Alta provável" : outcome === "Down" ? "Baixa provável" : "Resultado equilibrado",
    probability: outcome === "Down" ? (1 - probabilityUp) * 100 : probabilityUp * 100,
    createdAt: Date.now()
  };
  marketAnalysisForecasts[activeMarketKey] = forecast;
  chrome.storage.local.set({
    [MARKET_ANALYSIS_FORECASTS_KEY]: marketAnalysisForecasts
  }).catch(() => {});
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
  const minutes = Math.floor(milliseconds / 60000);
  return minutes > 0 ? `${minutes} min` : `${Math.max(1, Math.floor(milliseconds / 1000))} s`;
}
