import { execFileSync as run } from "node:child_process";
import { isIP } from "node:net";

export const DEFAULT_NO_PROXY =
  "127.0.0.1,localhost,.volces.com,.deepseek.com,.aliyuncs.com,.siliconflow.cn";

function bypassList(...entries) {
  return [...new Set([DEFAULT_NO_PROXY, ...entries].join(",").toLowerCase()
    .split(/[,\s]+/).filter(Boolean))].join(",");
}

export function matchesNoProxy(hostname, list = DEFAULT_NO_PROXY, port = "443") {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return list.toLowerCase().split(/[,\s]+/).some((entry) => {
    if (entry === "*") return true;
    const portSuffix = entry.match(/:(\d+)$/);
    if (portSuffix && portSuffix[1] !== String(port)) return false;
    const rule = entry.replace(/^\*?\./, "").replace(/:\d+$/, "");
    if (!rule) return false;
    return host === rule || host.endsWith("." + rule);
  });
}

function systemProxy(execFileSync) {
  let output;
  try {
    output = execFileSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 });
  } catch {
    return {};
  }
  const fields = Object.fromEntries(Array.from(
    output.matchAll(/^\s*(HTTPS?(?:Enable|Proxy|Port))\s*:\s*(\S+)\s*$/gm),
    ([, name, value]) => [name, value],
  ));
  function endpoint(protocol) {
    const host = fields[protocol + "Proxy"];
    const port = Number(fields[protocol + "Port"]);
    if (fields[protocol + "Enable"] !== "1" || !host ||
        !Number.isInteger(port) || port < 1 || port > 65535) return;
    if (isIP(host) === 6) return `http://[${host}]:${port}`;
    if (/^[\w.-]+$/.test(host)) return `http://${host}:${port}`;
  }
  return { https: endpoint("HTTPS"), http: endpoint("HTTP") };
}

function proxySettings(env, {
  platform = process.platform, execFileSync = run,
} = {}) {
  let https = env.HTTPS_PROXY || env.https_proxy;
  let http = env.HTTP_PROXY || env.http_proxy;
  if (!https && !http && platform === "darwin" && env.DOUGE_DISABLE_SYSTEM_PROXY !== "1")
    ({ https, http } = systemProxy(execFileSync));
  return { https: https || http, http: http || https };
}

export function deriveProxyEnv(env = process.env, options) {
  const { https, http } = proxySettings(env, options);
  const noProxy = bypassList(env.NO_PROXY, env.no_proxy);
  const result = { ...env, NODE_USE_ENV_PROXY: "1", NO_PROXY: noProxy, no_proxy: noProxy };
  if (https || http) {
    result.HTTPS_PROXY = result.https_proxy = https;
    result.HTTP_PROXY = result.http_proxy = http;
  }
  return result;
}

export function proxyForHttps(url, { proxyUrl, noProxy, lookup, transport }) {
  // A substituted connection must be independent of the developer's machine.
  if (proxyUrl === undefined && (lookup || transport)) return;
  const rules = noProxy === undefined
    ? bypassList(process.env.NO_PROXY, process.env.no_proxy)
    : bypassList(noProxy);
  if (matchesNoProxy(url.hostname, rules, url.port || "443")) return;
  return proxyUrl === undefined ? proxySettings(process.env).https : proxyUrl;
}
