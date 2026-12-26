import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const defaultPrivateDir = join(homedir(), ".local", "state", "douge", "platform-private");

export async function privateDirectory(path = defaultPrivateDir) {
  const root = await realpath(new URL("../../", import.meta.url));
  const directory = resolve(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  const rel = relative(root, canonical);
  if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
    throw Error("Private files must be outside the project");
  return canonical;
}
