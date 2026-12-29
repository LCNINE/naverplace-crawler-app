import { app } from "electron";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { CrawlOptions } from "../types.js";

export interface AppPrefs {
  options?: Partial<CrawlOptions>;
  /** 예전 시작 화면에서 쓰던 값. options 가 없을 때 이어받는다. */
  lastForm?: Partial<CrawlOptions>;
}

const FILE = () => join(app.getPath("userData"), "prefs.json");

let cache: AppPrefs | null = null;

async function load(): Promise<AppPrefs> {
  if (cache) return cache;
  try {
    const raw = await fs.readFile(FILE(), "utf8");
    const parsed = JSON.parse(raw) as AppPrefs;
    cache = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    cache = {};
  }
  return cache;
}

async function persist(): Promise<void> {
  if (!cache) return;
  await fs.mkdir(app.getPath("userData"), { recursive: true });
  const tmp = FILE() + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(cache, null, 2), "utf8");
  await fs.rename(tmp, FILE());
}

export async function getOptions(): Promise<CrawlOptions> {
  const { options, lastForm } = await load();
  const pick = <K extends keyof CrawlOptions>(key: K, fallback: CrawlOptions[K]) =>
    options?.[key] ?? lastForm?.[key] ?? fallback;

  return {
    headful: pick("headful", true),
    slowMo: pick("slowMo", 0),
    collectMenu: pick("collectMenu", false),
  };
}

export async function setOptions(options: Partial<CrawlOptions>): Promise<void> {
  const cur = await load();
  cache = { ...cur, options: { ...cur.options, ...options } };
  await persist();
}
