// Read only the revision or working-tree side the user clicked. All paths
// are literal Git arguments, including new files and names starting with -.
import { commitInfo, oid } from "./git.js";
import { READ, PATCH, CONTEXT } from "./review.js";
import { safePath } from "./workflow.js";

export async function agentAttachment(menu, read) {
  const { root, sha, path, mark, staged } = menu;
  if (menu.on || !root) return { error: "Choose a local repository." };
  const git = args => read([...READ, ...args]);
  if (menu.kind === "commit") {
    if (!oid(sha)) return { error: "Select a commit first." };
    const info = menu.info ?? await commitInfo(git, sha, []);
    const source = ["Commit", root, sha, info.author, info.date].filter(Boolean).join(" · ");
    return { label: sha.slice(0, 7), source, text: info.message };
  }
  if (menu.kind !== "file" || !menu.work || !safePath(path)) return { error: "Choose a changed file." };
  const fresh = mark === "U";
  if (fresh) {
    // --no-index also accepts directories. Verify this is still exactly
    // one non-ignored, untracked entry before comparing it with /dev/null.
    const result = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", path]);
    if (result.code || result.stdout !== path + "\0") return { error: "Untracked file changed. Refresh Changes." };
  }
  const range = fresh ? ["--no-index", "--", "/dev/null"] : staged ? ["--cached", "--"] : ["--"];
  const result = await git([...PATCH, "-U" + CONTEXT, ...range, path]);
  if (result.code !== (fresh ? 1 : 0) || !result.stdout)
    return { error: "No readable changes for this file. Refresh Changes." };
  if (result.stdout.length > 12000) return { error: "Diff exceeds 12,000 characters. Select a smaller excerpt." };
  const side = fresh ? "Untracked" : staged ? "Staged" : mark === "!" ? "Conflict" : "Unstaged";
  return { label: side + " · " + path.split("/").pop(), source: side + " changes · " + root + " · " + path,
    text: result.stdout };
}
