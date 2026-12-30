/** A detail URL has exactly one encoded identity segment. Invalid paths never select a list item. */
export function readEntityDetailId(pathname: string, listPath: string): string | null {
  if (!pathname.startsWith(`${listPath}/`)) return null;
  const segment = pathname.slice(listPath.length + 1).replace(/\/+$/, "");
  if (!segment || segment.includes("/")) return null;
  try {
    const id = decodeURIComponent(segment);
    return id && !/[\u0000-\u001f]/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function entityDetailPath(listPath: string, id: string): string {
  return `${listPath}/${encodeURIComponent(id)}`;
}
