import type { AuthMeVM } from "../api/auth";

export function visitKey(identity: AuthMeVM | null | undefined) {
  return identity?.userId && identity.activeCompanyRole && identity.isBusinessUser
    ? `kap:recent-knowledge:${identity.userId}:${identity.activeCompanyRole}`
    : "";
}

export function visitedIds(key: string): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(raw)
      ? raw
          .filter(
            (id): id is string =>
              typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id),
          )
          .slice(0, 5)
      : [];
  } catch {
    return [];
  }
}

export function rememberVisit(key: string, id: string) {
  if (!key) return;
  try {
    localStorage.setItem(
      key,
      JSON.stringify([id, ...visitedIds(key).filter((value) => value !== id)].slice(0, 5)),
    );
  } catch {
    /* Browser storage is optional. */
  }
}
