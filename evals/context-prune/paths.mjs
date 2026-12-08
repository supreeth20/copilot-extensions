import { isAbsolute, relative, resolve, sep } from "node:path";

export function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const normalize = (path) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  return normalize(left) === normalize(right);
}

export function withinDirectory(root, path) {
  const child = relative(resolve(root), resolve(path));
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}
