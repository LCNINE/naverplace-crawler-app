import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DONGS } from "./crawler/config/dongs.js";

export interface RotationProgress {
  next: number;
  failed: number[];
  city: string;
  district: string;
  dong: string;
  saved: number;
  /** 끝난 동까지의 저장 건수. 이어할 때 여기서부터 센다. */
  settled: number;
  elapsedMs: number;
}

export interface RotationItem {
  id: string;
  /** 화면에 보이는 이름 */
  name: string;
  /** raw_places.category 에 저장하는 값 */
  category: string;
  keyword: string;
  extra: string[];
  /** 한 번이라도 모았으면 true. 이름을 바꾸면 다른 업종으로 쌓이므로 잠근다. */
  locked: boolean;
  progress?: RotationProgress;
  /** 한 바퀴에 걸린 시간 */
  durationMs?: number;
  last?: { finishedAt: string; saved: number; missed: string[] };
}

interface RotationState {
  version: 1;
  items: RotationItem[];
  repeat: boolean;
  running: boolean;
  currentId: string | null;
  error: string | null;
}

export interface RotationView extends Omit<RotationState, "version" | "items"> {
  items: (RotationItem & { percent: number })[];
}

export interface RotationInput {
  id?: string;
  name: string;
  keyword: string;
  extra: string[];
}

export type RunItem = (
  item: RotationItem,
  signal: AbortSignal,
  onProgress: (p: Omit<RotationProgress, "elapsedMs">) => void
) => Promise<void>;

const RESERVED = ["raw_places", "canonical_places", "canonical", "crawl_runs"];

const HOUR = 60 * 60 * 1000;

const seed = (
  name: string,
  category: string,
  keyword: string,
  hours: number,
  extra: string[] = []
): RotationItem => ({
  id: randomUUID(),
  name,
  category,
  keyword,
  extra,
  locked: true,
  durationMs: hours * HOUR,
});

/** 지금까지 손으로 돌리던 네 업종. category 는 이미 쌓인 데이터와 같아야 한다. */
const initialItems = (): RotationItem[] => [
  seed("피부샵", "skin_shops", "피부관리, 피부관리실, 에스테틱, 피부샵", 192, ["체형관리"]),
  seed("네일샵", "nail_shops", "네일, 네일샵, 젤네일, 네일아트", 187),
  seed("속눈썹", "lash_shops", "속눈썹, 속눈썹연장, 속눈썹펌, 래쉬", 92),
  seed("반영구", "PMU_Brows", "반영구, 반영구 화장, 반영구화장, 미용문신", 19),
];

/** 예전 버전의 progress.json. 도·시군구·동 번호로 위치를 저장했다. */
export interface LegacySession {
  mode?: string;
  keyword: string;
  city: string;
  district: string;
  dong: string;
  processed: number;
  status: string;
  updatedAt: string;
}

export function fromLegacy(sessions: LegacySession[]): RotationState {
  const items = initialItems();
  const norm = (s: string) => s.replace(/[\s,]+/g, "");
  let latest = "";
  let currentId: string | null = items[0].id;

  for (const s of sessions) {
    const index = items.findIndex((i) => norm(i.keyword) === norm(s.keyword));
    if (s.mode !== "all_korea" || index < 0) continue;

    const item = items[index];
    const done = s.status === "completed";
    if (done) item.last = { finishedAt: s.updatedAt, saved: s.processed, missed: [] };
    else {
      const next = DONGS.findIndex(
        (d) => d.city === s.city && d.district === s.district && d.dong === s.dong
      );
      if (next < 0) continue;
      const { city, district, dong } = s;
      item.progress = { next, failed: [], city, district, dong, saved: s.processed, settled: s.processed, elapsedMs: 0 };
    }

    if (s.updatedAt > latest) {
      latest = s.updatedAt;
      currentId = items[done ? (index + 1) % items.length : index].id;
    }
  }

  return { version: 1, items, repeat: true, running: false, currentId, error: null };
}

export class Rotation {
  private state: RotationState;
  private abort: AbortController | null = null;
  private loopDone: Promise<void> = Promise.resolve();
  private quitting = false;

  constructor(
    private readonly file: string,
    private readonly run: RunItem,
    private readonly onChange: () => void = () => {},
    private readonly onFinish: (item: RotationItem, next: RotationItem | null) => void = () => {},
    legacy: () => LegacySession[] = () => []
  ) {
    this.state = this.load() ?? fromLegacy(legacy());
  }

  view(): RotationView {
    const { items, repeat, running, currentId, error } = this.state;
    return {
      repeat,
      running,
      currentId,
      error,
      items: items.map((i) => ({
        ...i,
        percent: Math.min(99, Math.floor(((i.progress?.next ?? 0) / DONGS.length) * 100)),
      })),
    };
  }

  /** 앱을 껐다 켰을 때, 돌던 중이었으면 이어서 돈다 */
  resume(): void {
    if (this.state.running) this.startLoop();
  }

  start(): void {
    if (this.state.running) return;
    if (this.state.items.length === 0) throw new Error("모을 카테고리를 먼저 추가해 주세요");
    this.state.running = true;
    this.state.error = null;
    this.startLoop();
  }

  stop(): void {
    this.state.running = false;
    this.abort?.abort();
    this.changed();
  }

  /** 도는 것이 완전히 끝나 브라우저까지 닫힌 때 */
  idle(): Promise<void> {
    return this.loopDone;
  }

  /** running 을 그대로 두고 멈춘다. 다음에 앱을 켜면 이어서 돈다. */
  async quit(): Promise<void> {
    this.quitting = true;
    this.abort?.abort();
    await this.loopDone;
  }

  save(input: RotationInput): void {
    const name = input.name.trim();
    const keyword = input.keyword.trim();
    const item = this.state.items.find((i) => i.id === input.id);
    if (input.id && !item) throw new Error("목록에 없는 카테고리예요");
    if (!keyword.replace(/[\s,]/g, "")) throw new Error("검색어를 넣어 주세요");

    if (item) Object.assign(item, { keyword, extra: input.extra });
    if (!item?.locked) this.assertName(name, input.id);

    if (item && !item.locked) Object.assign(item, { name, category: name });
    if (!item)
      this.state.items.push({ id: randomUUID(), name, category: name, keyword, extra: input.extra, locked: false });
    this.changed();
  }

  remove(id: string): void {
    const { items, currentId } = this.state;
    const index = items.findIndex((i) => i.id === id);
    if (index < 0) return;

    items.splice(index, 1);
    if (currentId === id) {
      this.state.currentId = items[index]?.id ?? items[0]?.id ?? null;
      this.abort?.abort();
    }
    this.changed();
  }

  lock(id: string): void {
    const item = this.state.items.find((i) => i.id === id);
    if (!item || item.locked) return;

    item.locked = true;
    this.changed();
  }

  raise(id: string): void {
    const { items } = this.state;
    const index = items.findIndex((i) => i.id === id);
    if (index < 1) return;

    [items[index - 1], items[index]] = [items[index], items[index - 1]];
    this.changed();
  }

  setRepeat(repeat: boolean): void {
    this.state.repeat = repeat;
    this.changed();
  }

  private assertName(name: string, id?: string): void {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name))
      throw new Error("이름은 waxing_shops처럼 영어, 숫자, _로 넣어 주세요");
    const key = name.toLowerCase();
    if (RESERVED.includes(key)) throw new Error("쓸 수 없는 이름이에요");
    if (this.state.items.some((i) => i.id !== id && i.category.toLowerCase() === key))
      throw new Error("이미 있는 이름이에요");
  }

  private startLoop(): void {
    this.changed();
    const previous = this.loopDone;
    this.loopDone = previous.then(() => this.loop());
  }

  private async loop(): Promise<void> {
    while (this.state.running && !this.quitting) {
      const { items } = this.state;
      const item = items.find((i) => i.id === this.state.currentId) ?? items[0];
      if (!item) {
        this.state.running = false;
        break;
      }

      this.state.currentId = item.id;
      item.locked = true;
      this.changed();

      const abort = new AbortController();
      this.abort = abort;
      const startedAt = Date.now();
      const elapsedBefore = item.progress?.elapsedMs ?? 0;

      try {
        await this.run(item, abort.signal, (p) => {
          item.progress = { ...p, elapsedMs: elapsedBefore + Date.now() - startedAt };
          this.changed();
        });
      } catch (e) {
        if (!abort.signal.aborted) {
          this.state.running = false;
          this.state.error = e instanceof Error ? e.message : String(e);
          break;
        }
      }
      // 중지·종료면 while 조건에서 끝나고, 돌던 카테고리를 뺀 경우면 다음 것으로 간다
      if (abort.signal.aborted) continue;

      this.finish(item);
    }
    this.abort = null;
    this.changed();
  }

  private finish(item: RotationItem): void {
    const { items, repeat } = this.state;
    const missed = (item.progress?.failed ?? []).map(
      (i) => `${DONGS[i].city} ${DONGS[i].district} ${DONGS[i].dong}`
    );
    item.last = { finishedAt: new Date().toISOString(), saved: item.progress?.saved ?? 0, missed };
    item.durationMs = item.progress?.elapsedMs ?? item.durationMs;
    delete item.progress;

    const after = items[items.indexOf(item) + 1];
    const next = after ?? (repeat ? items[0] : null);
    this.state.currentId = (next ?? items[0]).id;
    if (!next) this.state.running = false;
    this.changed();
    this.onFinish(item, next);
  }

  private changed(): void {
    this.persist();
    this.onChange();
  }

  private load(): RotationState | null {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as RotationState;
      if (parsed.version === 1 && Array.isArray(parsed.items)) return parsed;
    } catch {
      /* 아래에서 원본을 남기고 새로 시작한다 */
    }
    renameSync(this.file, `${this.file}.broken`);
    return null;
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
      renameSync(tmp, this.file);
    } catch (e) {
      console.error("rotation.json 저장 실패:", e instanceof Error ? e.message : String(e));
    }
  }
}
