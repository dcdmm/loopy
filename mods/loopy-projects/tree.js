// Use the same terminal as Herdr's space switcher for the current checkout.
// Keep machine ids in every lookup — remote folders can have identical names.
export function locations(spaces, panes) {
  const spaceByTab = new Map(), first = new Map();
  for (const s of spaces) for (const tab of s.tabs) spaceByTab.set(tab.id, s.id);
  for (const p of panes) {
    const id = spaceByTab.get(p.tab);
    if (id && p.terminal && p.cwd && !first.has(id)) first.set(id, p.cwd);
  }
  const places = spaces.map(s => {
    const machine = s.machine ?? null, cwd = first.get(s.id) || s.folder;
    return { machine, cwd, key: JSON.stringify([machine, cwd]) };
  });
  return { spaceByTab, places };
}

export function noteKey(space, environment) {
  // A cd, a checkout or a rename shouldn't move the note to another space.
  return JSON.stringify(["loopy.projects.note", space.machine || environment, space.id]);
}

export const states = ["blocked", "working", "done", "idle"];
export const titles = { blocked: "Needs you", working: "Working", done: "Done", idle: "Idle" };

function statusOf(status) {
  if (status === "error" || status === "waiting") return "blocked";
  return states.includes(status) ? status : null;
}

function label(tab, pane, agent, term, program) {
  const explicit = pane?.name || agent?.pane_name || term?.name;
  if (explicit) return explicit;
  const title = (pane?.title || agent?.title || term?.title || "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?\s*)/u, "").trim();
  const live = title && title !== term?.address && !/^(?:[~/]|[A-Za-z]:[\\/])/.test(title) && !title.includes("@");
  if (tab?.named && tab.panes === 1) return tab.name;
  const name = (live && title) || term?.template || program?.name || agent?.app || "Terminal";
  return tab?.named && tab.name !== name ? tab.name + " · " + name : name;
}

const agentApp = /^(?:claude(?:[ -]code)?|codex|gemini|antigravity|agy)$/i;

function session(address, tab, pane, agent, term, focus) {
  const program = agent?.program ?? pane?.program ?? term?.program;
  const name = [program?.key, program?.name, term?.foreground?.name]
    .map(s => s?.replace(/\.exe$/i, "")).find(s => agentApp.test(s));
  const app = agent?.app || pane?.app || term?.report?.app || name?.replace(" ", "-") || program?.key;
  const isAgent = Boolean(agent || pane?.status || program?.agent || term?.parent || term?.report ||
    agentApp.test(app));
  const status = isAgent ? statusOf(agent?.status ?? pane?.status ?? term?.status) : null;
  const shown = focus?.shown || focus?.terminal || focus?.agent;
  return {
    key: "terminal-" + address, address, pane: pane?.pane ?? agent?.pane, program, app,
    label: label(tab, pane, agent, term, program), status, isAgent, reported: Boolean(agent),
    pinned: Boolean(agent?.pinned), pid: term?.pid, children: [],
    active: shown ? address === shown : Boolean(pane?.focused || agent?.focused),
  };
}

function summarize(node) {
  const counts = { blocked: 0, working: 0, done: 0, idle: 0, agents: 0, shells: 0 };
  if (node.isAgent) {
    counts.agents++;
    if (node.status) counts[node.status]++;
  } else if (node.address) counts.shells++;
  node.containsFocus = node.active;
  for (const child of node.children) {
    summarize(child);
    for (const k of Object.keys(counts)) counts[k] += child.counts[k];
    if (child.containsFocus) node.containsFocus = true;
  }
  node.counts = counts;
  node.urgent = states.find(s => counts[s]) ?? null;
}

// One node per address, whether the helper has a pane of its own or only
// appears in the core's parent graph. Never enumerate a detached session as a
// project. A transient missing parent leaves a visible pane in its own space.
export function projectTree(spaces, panes, agents, terminals, focus, git) {
  const { spaceByTab, places } = locations(spaces, panes);
  const projects = spaces.map((space, index) => {
    const place = places[index], repo = git[place.key];
    return {
      key: "project-" + space.id, space, index, place, repo, children: [],
      folder: repo?.top || place.cwd, branch: repo?.branch || space.branch,
      active: space.active, label: space.name,
    };
  });
  const byId = new Map(projects.map(n => [n.space.id, n]));
  const tabs = new Map(spaces.flatMap(s => s.tabs.map(t => [t.id, t])));
  const live = new Map(terminals.filter(k => k.state === "live").map(k => [k.address, k]));
  const reports = new Map(agents.map(a => [a.address, a]));
  const nodes = new Map(), owners = new Map(), families = new Map();
  for (const k of live.values()) {
    if (!k.parent) continue;
    if (!families.has(k.parent)) families.set(k.parent, []);
    families.get(k.parent).push(k);
  }
  function add(address, tab, owner, pane) {
    if (!owner || !address || nodes.has(address)) return;
    nodes.set(address, session(address, tabs.get(tab), pane, reports.get(address), live.get(address), focus));
    owners.set(address, owner);
  }
  for (const p of panes) add(p.terminal, p.tab, byId.get(spaceByTab.get(p.tab)), p);
  for (const a of agents) add(a.address, a.tab, byId.get(a.space));
  // Start with visible roots and visit each address at most once. A parent
  // can be a helper without its own pane, even when its child has a pane.
  const visible = [...nodes.keys()], attached = new Set();
  function attach(id, owner, parent) {
    if (attached.has(id) || (owners.has(id) && owners.get(id) !== owner)) return;
    attached.add(id);
    add(id, null, owner);
    const node = nodes.get(id);
    parent.children.push(node);
    for (const k of families.get(id) ?? []) attach(k.address, owner, node);
  }
  for (const id of visible) {
    const owner = owners.get(id), parent = live.get(id)?.parent;
    if (!live.has(parent) && !nodes.has(parent)) attach(id, owner, owner);
  }
  // An unseen parent on another machine or a transient cycle must never
  // hide a real pane. Prefer that pane as the local root.
  for (const id of visible) attach(id, owners.get(id), owners.get(id));
  const order = new Map(visible.map((id, i) => [id, i])), mains = new Map();
  for (const p of projects) {
    p.children.sort((a, b) => Number(b.pinned) - Number(a.pinned) || order.get(a.address) - order.get(b.address));
    if (p.repo && !p.repo.linked && !mains.has(p.repo.repo)) mains.set(p.repo.repo, p);
  }
  const roots = [];
  for (const p of projects) {
    const parent = p.repo?.linked && mains.get(p.repo.repo);
    if (parent) parent.children.push(p);
    else roots.push(p);
  }
  for (const root of roots) summarize(root);
  return roots;
}

export function walk(nodes, visit, depth = 0) {
  for (const node of nodes) {
    if (visit(node, depth) !== false) walk(node.children, visit, depth + 1);
  }
}

export function jump(node, run) {
  if (node.space) run("space.select", { id: node.space.id });
  else if (node.pane) run("pane.focus", { pane: node.pane });
  else run("terminal.peek", { terminal: node.address });
}
