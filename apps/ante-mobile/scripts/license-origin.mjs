export function githubSlug(value) {
  if (!value) return null;
  const m = /github\.com[/:]([^/\s]+)\/([^/\s#]+?)(?:\.git)?(?:[#/].*)?$/i.exec(value) ?? /^github:([^/]+)\/([^/#]+)/i.exec(value) ?? /^([\w.-]+)\/([\w.-]+)$/.exec(value);
  return m ? `${m[1]}/${m[2]}` : null;
}
