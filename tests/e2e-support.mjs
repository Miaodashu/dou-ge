const isolated = process.env.DOUGE_E2E_ISOLATED === "1";
export const origin = isolated
  ? "http://127.0.0.1:5182"
  : "http://127.0.0.1:5173";
export const browserOptions = {
  // Keep the established local Chrome flow; isolated runs use Playwright Chromium.
  ...(isolated ? {} : { channel: "chrome" }),
  baseURL: origin,
};
