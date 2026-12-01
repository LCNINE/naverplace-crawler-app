const MAX_DEPTH = 12;

const cleanName = (s: string) =>
  s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

/** 목록이 받아 온 데이터에서 매장명 → place_id 를 모은다. */
export class PlaceIndex {
  private idsByName = new Map<string, Set<string>>();

  clear(): void {
    this.idsByName.clear();
  }

  add(json: unknown, depth = 0): void {
    if (depth > MAX_DEPTH || json === null || typeof json !== "object") return;

    const { id, name } = json as { id?: unknown; name?: unknown };
    if (typeof name === "string" && /^\d{5,}$/.test(String(id ?? ""))) {
      const key = cleanName(name);
      const ids = this.idsByName.get(key) ?? new Set<string>();
      this.idsByName.set(key, ids.add(String(id)));
    }
    for (const value of Object.values(json)) this.add(value, depth + 1);
  }

  /** 같은 이름의 매장이 둘 이상이면 어느 쪽인지 알 수 없으므로 undefined */
  idFor(name: string): string | undefined {
    const ids = this.idsByName.get(cleanName(name));
    return ids?.size === 1 ? [...ids][0] : undefined;
  }
}
