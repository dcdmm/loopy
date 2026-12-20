import { settings, shared, setShared, window } from "herdr";

const KEY = "files.exclude";
export const DEFAULT_EXCLUDES = Object.freeze({
  "**/__pycache__": true,
  "**/.idea": true,
  "**/.ipynb_checkpoints": true,
  "**/out": true,
  "**/target": true,
});

const normalize = pattern => pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");

export function validatePattern(pattern) {
  if (typeof pattern !== "string" || !pattern.trim()) return "Enter a pattern.";
  if (pattern.length > 200) return "Use at most 200 characters per pattern.";
  const path = normalize(pattern);
  if (/[\x00-\x1f]/.test(pattern) || /^[a-z]:\//i.test(path) || path.split("/").some(s => !s || s === "." || s === ".."))
    return "Use a project-relative path, such as **/build.";
  return null;
}

function valid(map) {
  return map && typeof map === "object" && !Array.isArray(map) && Object.keys(map).length <= 64 &&
    Object.entries(map).every(([pattern, enabled]) => typeof enabled === "boolean" && !validatePattern(pattern));
}

// Keep the last valid file snapshot available to the tree while its reader starts.
// An empty map deliberately shows everything.
export function readExcludes() {
  const map = shared(KEY);
  return { ...(valid(map) ? map : DEFAULT_EXCLUDES) };
}

export function publishExcludes(map, enabled = true) {
  if (!valid(map)) throw Error("Invalid Files exclusion rules.");
  if (JSON.stringify(shared(KEY)) !== JSON.stringify(map)) setShared(KEY, { ...map });
  if ((shared("files.excludeEnabled") !== false) !== enabled) setShared("files.excludeEnabled", enabled);
}

// Match one name without treating input as a regular expression. After a
// mismatch only the most recent star needs to consume another character.
function segment(pattern, name) {
  if (pattern === "*") return true;
  if (!pattern.includes("*") && !pattern.includes("?")) return name === pattern;
  const chars = Array.from(name), glob = Array.from(pattern);
  let p = 0, i = 0, star = -1, retry = 0;
  while (i < chars.length) {
    if (glob[p] === "*") { star = p++; retry = i; }
    else if (glob[p] === "?" || glob[p] === chars[i]) { i++; p++; }
    else if (star >= 0) { p = star + 1; i = ++retry; }
    else return false;
  }
  while (glob[p] === "*") p++;
  return p === glob.length;
}

// Matching any prefix also hides its descendants (Reveal and expanded folders).
function matches(parts, path) {
  let p = 0, i = 0, star = -1, retry = 0;
  while (i < path.length && p < parts.length) {
    if (parts[p] === "**") { star = p++; retry = i; }
    else if (segment(parts[p], path[i])) { p++; i++; }
    else if (star >= 0) { p = star + 1; i = ++retry; }
    else return false;
  }
  while (parts[p] === "**") p++;
  return p === parts.length;
}

export function compileExcludes(map, fold = false) {
  const patterns = Object.keys(map).filter(k => map[k]).map(normalize);
  const names = new Set(), paths = [];
  for (const pattern of patterns) {
    const parts = (fold ? pattern.toLowerCase() : pattern).split("/");
    if (parts.length === 2 && parts[0] === "**" && !/[*?]/.test(parts[1])) names.add(parts[1]);
    else paths.push(parts);
  }
  return {
    // Pass only data to the isolated Python reader, never shell or regex code.
    argument: JSON.stringify({ patterns, fold }),
    matches(relative) {
      if (!relative || !patterns.length) return false;
      const path = (fold ? relative.toLowerCase() : relative).split("/");
      return path.some(name => names.has(name)) || paths.some(parts => matches(parts, path));
    },
  };
}

// Keep compiled matchers across draws without starting a process or reading a file.
export function currentExcludes(previous, on) {
  const raw = shared("files.excludeEnabled") === false ? {} : shared(KEY);
  const fold = !on && window()?.platform === "windows" && !settings()?.wsl;
  const key = (fold ? "i" : "s") + JSON.stringify(raw);
  if (key === previous?.key) return previous;
  return { key, ...compileExcludes(valid(raw) ? raw : DEFAULT_EXCLUDES, fold) };
}
