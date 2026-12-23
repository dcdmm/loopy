// A working tree is mutable. The optional patch belongs only to this read,
// and only to the requested side of a file that may have both kinds of edits.
import { CONTEXT, DIFF, PATCH, READ } from "./review.js";
import { parseNameStatus, parseNumstat } from "./diff.js";

const reads = [
  ...[["--cached"], []].flatMap(side => ["--name-status", "--numstat"].map(format => [...DIFF, format, "-z", ...side])),
  ["ls-files", "--others", "--exclude-standard", "-z"],
  ["symbolic-ref", "-q", "HEAD"],
  ["rev-parse", "-q", "--verify", "HEAD"],
];

// Only fixed Git options appear in the script. The path always comes after
// -- as a single positional argument, including spaces, newlines and quotes.
const git = "git " + READ.join(" ");
const patch = git + " " + PATCH.join(" ") + " -U" + CONTEXT;
const end = "printf '\\000\\000\\n'";
const list = reads.map((args, i) =>
  git + " " + args.join(" ") + (i < 5 ? " || exit 1" : " || :") + "\n" + end
).join("\n");
export const SCRIPT = `if [ "$3" != patch ]; then
${list}
fi
case "$1" in
  staged) ${patch} --cached -- "$2" || exit 1 ;;
  unstaged) ${patch} -- "$2" || exit 1 ;;
esac
if [ "$3" != patch ]; then ${end}; fi`;

export function group(label, id, names, stats) {
  if (names.code !== 0) throw new Error(names.stderr.trim() || "git diff failed");
  const counts = parseNumstat(stats.stdout);
  // Without an index refresh, name-status also reports files only touched.
  const files = parseNameStatus(names.stdout).filter(f => counts[f.path] || f.mark === "U")
    .map(f => ({ ...f, mark: f.mark === "U" ? "!" : f.mark, ...counts[f.path] }));
  return { id, label, files };
}

export async function read(gitOf, batch, target) {
  let results, preview;
  if (batch) {
    const path = target?.path;
    const side = path && !/\.(png|jpe?g|gif|webp)$/i.test(path) &&
      (target.group === "staged" || target.group === "unstaged") ? target.group : "";
    try {
      const result = await batch(side, side ? path : "");
      const parts = result.code === 0 && result.stdout.split("\0\0\n");
      // A missing final frame means the host truncated our combined output.
      if (parts && parts.length === reads.length + 2 && parts.at(-1) === "") {
        results = parts.slice(0, reads.length).map(stdout => ({ code: 0, stdout }));
        if (side) preview = { group: side, path, stdout: parts[reads.length] };
      }
    } catch { /* Fall back to individual Git reads on bridge errors. */ }
  }
  const [sn, ss, un, us, fresh, branch, tip] = results ?? await Promise.all(reads.map(gitOf));
  const staged = group("Staged", "staged", sn, ss);
  const unstaged = group(staged.files.length ? "Unstaged" : "Changes", "unstaged", un, us);
  for (const path of fresh.stdout.split("\0")) if (path) unstaged.files.push({ path, mark: "U" });
  const head = { branch: branch.code === 0 && branch.stdout ? branch.stdout.trim().replace(/^refs\/heads\//, "") : null,
    refs: [["HEAD", tip.code === 0 && tip.stdout ? tip.stdout.trim() : null]] };
  return { groups: [staged, unstaged], head, preview };
}
