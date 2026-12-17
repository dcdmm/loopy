export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// The native macOS traffic lights can extend past the rail when the panel is closed.
export function titleInset(root, win, zoom) {
  if (win?.platform !== "macos" || win.titlebar !== "none" || win.fullscreen || !root?.traffic_lights) return 0;
  const left = root.children.filter(node => !node.hidden && (node.id === "activity" || node.id === "sidebar"))
    .reduce((width, node) => width + (node.size?.px ?? 0), 0);
  return Math.max(0, (root.traffic_lights[0] + 64) / zoom - left);
}
