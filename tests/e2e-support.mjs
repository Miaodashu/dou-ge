const isolated = process.env.DOUGE_E2E_ISOLATED === "1";
const e2ePort = Number(process.env.DOUGE_E2E_PORT || (isolated ? 5182 : 5173));
export const origin = `http://127.0.0.1:${e2ePort}`;
export const browserOptions = {
  // Keep the established local Chrome flow; isolated runs use Playwright Chromium.
  ...(isolated ? {} : { channel: "chrome" }),
  baseURL: origin,
};
