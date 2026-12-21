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

export async function copyInto(source, into) {
  if (!absolute(source) || (into !== "/" && !absolute(into))) return { error: "Choose an absolute WSL path." };
  const name = source.slice(source.lastIndexOf("/") + 1);
  try {
    const result = await sh(["-c", COPY, "file-explorer", source, into, name], { timeout: 600000 });
    if (result.code === 0) return { name };
    if (result.code === 17) return { error: `“${name}” already exists in the destination folder` };
    if (result.code === 18) return { error: `“${name}” is no longer there` };
    if (result.code === 20) return { error: "The destination folder is unavailable" };
    if (result.code === 22) return { error: "A folder can't be copied into itself" };
    if (result.code === 23) return { error: "Special files cannot be copied" };
    return { error: result.stderr?.trim() || "It could not be copied" };
  } catch (e) { return { error: String(e.message ?? e) }; }
}
