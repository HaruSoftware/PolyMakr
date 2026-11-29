const status = document.querySelector("#status");
const THEME_KEY = "polymakr.theme";
const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");

function applyTheme(theme) {
  const effectiveTheme = theme === "system"
    ? (systemTheme.matches ? "dark" : "light")
    : (theme === "dark" ? "dark" : "light");
  document.documentElement.dataset.theme = effectiveTheme;
}

chrome.storage.local.get(THEME_KEY).then((stored) => {
  applyTheme(stored[THEME_KEY]);
});

systemTheme.addEventListener("change", async () => {
  const stored = await chrome.storage.local.get(THEME_KEY);
  applyTheme(stored[THEME_KEY]);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[THEME_KEY]) {
    applyTheme(changes[THEME_KEY].newValue);
  }
});

document.querySelector("#open-panel").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.id || !tab.url?.includes("polymarket.com")) {
    status.textContent = "Abra uma página do Polymarket primeiro.";
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { type: "POLYMAKR_TOGGLE_PANEL" });
    window.close();
  } catch {
    status.textContent = "Recarregue a página do Polymarket e tente novamente.";
  }
});
