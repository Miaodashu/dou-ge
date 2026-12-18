import base from "../vite.config.mjs";

// This server cannot reach the real SQLite archive or image API. Browser AI tests mock requests.
export default { ...base, plugins: [] };
