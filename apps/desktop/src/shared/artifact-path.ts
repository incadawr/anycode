/** Remove a trailing source location from a local artifact path. */
export function stripArtifactLocation(path: string): string {
  return path.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, "");
}

const KNOWN_URI_SCHEMES = new Set([
  "http", "https", "file", "mailto", "tel", "sms", "data", "ftp", "ftps",
  "ssh", "ws", "wss", "irc", "ircs", "news", "urn", "blob", "javascript",
]);

/** Recognize URI schemes before interpreting a numeric location suffix. */
export function hasArtifactUriScheme(href: string): boolean {
  if (/^[a-zA-Z]:[\\/]/.test(href)) return false;
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(href);
  if (!match) return false;
  if (KNOWN_URI_SCHEMES.has(match[1]!.toLowerCase())) return true;
  // Bare names (including extensionless ones) may end in a source location.
  return !/^[^/\\]+:\d+(?::\d+)?$/.test(href);
}

/** Strip query and ordinary fragment, preserving a line fragment on a path. */
export function documentHrefPath(href: string): string {
  const hash = href.indexOf("#");
  const beforeHash = hash < 0 ? href : href.slice(0, hash);
  const path = beforeHash.split("?", 1)[0]!;
  const fragment = hash < 0 ? "" : href.slice(hash);
  return path && /^#L\d+(?:-L\d+)?$/.test(fragment) ? path + fragment : path;
}
