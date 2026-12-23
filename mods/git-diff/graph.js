// Repository history for Loopy. Only object IDs from Git may become revision arguments.
import { oid } from "./review.js";
import { CARD_FIELDS, PAGE, historyPage, logMessage, readLog } from "./git.js";

export { PAGE, historyPage, readLog };
export const LIMIT = 2400, DISPLAY_LANES = 48;
export function logArgs(all, limit, skip = 0) {
  // A topological walk visits every child before any of its parents. Names and
  // subjects may contain punctuation, so all six fields have NUL boundaries.
  return ["log", "--topo-order", "--no-color", "--no-notes", "--no-show-signature",
    "--decorate=full", "-z", "--format=%H%x00%P%x00%an%x00%as%x00%D%x00" + CARD_FIELDS,
    "--max-count=" + (limit + 1), ...(skip ? ["--skip=" + skip] : []), all ? "--all" : "HEAD", "--"];
}

function labels(names) {
  return names.split(", ").filter(Boolean).map(raw => {
    const head = raw === "HEAD" || raw.startsWith("HEAD -> ");
    const ref = raw.replace(/^HEAD -> |^tag: /, "");
    const type = head ? "head" : ref.startsWith("refs/tags/") ? "tag"
      : ref.startsWith("refs/remotes/") ? "remote" : "branch";
    return { type, name: ref.replace(/^refs\/(heads|tags|remotes)\//, "") };
  }).sort((a, b) => Number(b.type === "head") - Number(a.type === "head"));
}

export function parseLog(text) {
  const fields = text.split("\0"), commits = [];
  for (let i = 0; i + 5 < fields.length; i += 6) {
    const [sha, ids, author, day, names, subject] = fields.slice(i, i + 6);
    const parents = ids ? ids.split(" ") : [];
    if (!oid(sha) || !parents.every(oid)) throw new Error("Invalid Git history record.");
    const refs = labels(names);
    const message = logMessage(author, subject);
    commits.push({ sha, parents, author, day, refs, ...message, subject: message.subject || "(no subject)" });
  }
  return commits;
}

// A slot remembers the ancestor it's heading towards. Leave converging lanes
// separate until their common parent, then join them at the parent node. Reuse
// the first parent's lane and fill vacancies on forks, without shifting peers.
export function tracks(commits) {
  const lanes = [], rows = [];
  let nextColor = 0, width = 1;
  const free = () => {
    const hole = lanes.indexOf(null);
    return hole < 0 ? lanes.length : hole;
  };
  for (const commit of commits) {
    const incoming = [], edges = [];
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i];
      if (!lane) continue;
      if (lane.to === commit.sha) incoming.push(i);
      // Keep tracking off-screen branches, but avoid storing a line for
      // every off-screen lane on every row of a repository with many refs.
      else if (i < DISPLAY_LANES) edges.push({ from: i, to: i, half: "full", color: lane.color });
    }
    const node = incoming[0] ?? free();
    const color = lanes[node]?.color ?? nextColor++;
    for (const i of incoming) {
      edges.push({ from: i, to: node, half: "top", color: lanes[i].color });
      lanes[i] = null;
    }
    // First parent stays on this lane; other parents start distinct branches.
    commit.parents.forEach((to, j) => {
      const i = j ? free() : node, tint = j ? nextColor++ : color;
      lanes[i] = { to, color: tint };
      edges.push({ from: node, to: i, half: "bottom", color: tint });
    });
    width = Math.max(width, lanes.length, node + 1);
    rows.push({ ...commit, node, color, edges });
  }
  return { rows, width };
}

export function source(row, base, parentIndex = 0) {
  if (!oid(row?.sha)) throw new Error("Choose a commit.");
  const sub = [row.sha.slice(0, 8), row.author, row.day].join(" · ");
  if (base && base !== row.sha) {
    if (!oid(base)) throw new Error("Choose a valid base commit.");
    return { kind: "compare", from: base, to: row.sha, title: base.slice(0, 8) + " → " + row.sha.slice(0, 8), sub: row.subject };
  }
  const parent = row.parents[parentIndex] ?? null;
  if (row.parents.length && !oid(parent)) throw new Error("Choose a parent commit.");
  return { kind: "commit", sha: row.sha, parent, title: row.subject, sub };
}
