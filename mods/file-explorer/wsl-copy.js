import { sh } from "./sh.js";

// Pass paths as arguments, including the basename. Inspect links without
// following them. -samefile also catches a destination reached via an alias.
const COPY = `
cd -P "$2" || exit 20
target=./$3
exists() { [ -e "$1" ] || [ -L "$1" ]; }
exists "$target" && exit 17
exists "$1" || exit 18
bad=$(find -P "$1" -samefile . -printf self -quit -o ! -type f ! -type d ! -type l -printf special -quit) || exit 21
case "$bad" in self) exit 22;; special) exit 23;; esac

# Pin the private directory so cleanup can never recurse into a replacement
# under the same name. The visible destination is never a cleanup target.
stage=$(mktemp -d -- ./.loopy-copy.XXXXXXXXXX) || exit 21
exec 3<"$stage"
pin=/proc/self/fd/3
[ -d "$pin" ] && [ ! -L "$stage" ] && [ "$stage" -ef "$pin" ] || exit 21
cleanup() {
  rm -rf --one-file-system -- "$pin/item"
  if [ "$stage" -ef "$pin" ]; then rmdir -- "$stage"; fi
}
trap cleanup EXIT
trap 'exit 21' HUP INT TERM
cp -RPT --preserve=timestamps -- "$1" "$pin/item" || exit 21

# GNU mv -n may report success even when another copy took the name.
mv -nT -- "$pin/item" "$target" || exit 21
if exists "$pin/item"; then exit 17; fi
`;

function absolute(path) {
  return typeof path === "string" && path.startsWith("/") && !path.includes("\0") &&
    path.slice(1).split("/").every(part => part && part !== "." && part !== "..");
}

function outcome(name, code, reason) {
  if (code === 0) return { name };
  if (code === 17) return { error: `“${name}” already exists in the destination folder` };
  if (code === 18) return { error: `“${name}” is no longer there` };
  if (code === 20) return { error: "The destination folder is unavailable" };
  if (code === 22) return { error: "A folder can't be copied into itself" };
  if (code === 23) return { error: "Special files cannot be copied" };
  return { error: reason || "It could not be copied" };
}

export async function copyInto(source, into) {
  if (!absolute(source) || (into !== "/" && !absolute(into))) return { error: "Choose an absolute WSL path." };
  const name = source.slice(source.lastIndexOf("/") + 1);
  try {
    const result = await sh(["-c", COPY, "file-explorer", source, into, name], { timeout: 600000 });
    return outcome(name, result.code, result.stderr?.trim());
  } catch (e) { return { error: String(e.message ?? e) }; }
}

// Both copy scripts accept source, destination and name. A subshell per
// item isolates cd, open descriptors, traps and exits, while one Herdr
// launch serves the whole chunk. Only numeric statuses cross stdout.
export async function copyManyInto(sources, into, current, windowsCopy) {
  if (!windowsCopy && ((into !== "/" && !absolute(into)) || !sources.every(absolute)))
    return sources.map(() => ({ error: "Choose an absolute WSL path." }));
  const script = `
copy_one() (
  ${windowsCopy || COPY}
)
dest=$1
shift
for path do
  copy_one "$path" "$dest" "\${path##*/}" "" 0 >/dev/null
  printf '%s\\n' "$?"
done`;
  const results = [];
  // Recheck project ownership between chunks. Leave room for the shell
  // wrapper and quoted arguments in the Windows command line.
  for (let start = 0; start < sources.length && current();) {
    const chunk = [];
    let size = into.length;
    while (start < sources.length && chunk.length < 16) {
      const path = sources[start];
      if (size + path.length > 12000) break;
      chunk.push(path);
      size += path.length;
      start++;
    }
    if (!chunk.length) {
      results.push({ error: "This path is too long to copy." });
      start++;
      continue;
    }
    try {
      const reply = await sh(["-c", script, "file-explorer", into, ...chunk], { timeout: 600000 });
      const codes = reply.stdout.split(/\r?\n/);
      if (reply.code !== 0 || codes.pop() !== "" || codes.length !== chunk.length ||
          codes.some(code => !/^\d{1,3}$/.test(code))) throw Error("Incomplete copy response.");
      for (const [i, source] of chunk.entries())
        results.push(outcome(source.slice(source.lastIndexOf("/") + 1), Number(codes[i])));
    } catch {
      // The command may have completed before its reply was lost. Retrying
      // could copy an item twice or give the wrong result for an existing one.
      for (const _ of chunk) results.push({ error: "Copy could not be verified. Check the destination." });
    }
  }
  return results;
}
