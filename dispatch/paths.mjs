// Compare entire path components, including across projects pointing at nested folders.
export function key(path) {
  return path.replaceAll('\\', '/').replace(/\/+$/, '').toUpperCase();
}

export function overlap(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}
