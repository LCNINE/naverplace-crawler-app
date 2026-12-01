import { randMs } from "../utils/human.js";
import { sleepUntilAborted } from "../utils/deadline.js";
import type { Logger } from "../logging/logger.js";

export interface PacerOptions {
  /** 1시간에 여는 매장 상세의 최대 개수 */
  placesPerHour: number;
  /** 매장 사이 대기 (ms) */
  gapMs: [number, number];
  /** 이 개수마다 한 번 길게 쉰다 */
  restEvery: [number, number];
  restMs: [number, number];
}

export const DEFAULT_PACE: PacerOptions = {
  placesPerHour: Number(process.env.PLACES_PER_HOUR) || 180,
  gapMs: [4_000, 9_000],
  restEvery: [25, 40],
  restMs: [60_000, 150_000],
};

const HOUR = 60 * 60 * 1000;

/** 네이버에 부담을 주지 않는 속도를 지킨다. 세션 하나에 하나를 쓴다. */
export class Pacer {
  private opened: number[] = [];
  private sinceRest = 0;
  private nextRest: number;

  constructor(
    private log: Logger,
    private signal: AbortSignal,
    private opts: PacerOptions = DEFAULT_PACE
  ) {
    this.nextRest = randMs(...opts.restEvery);
  }

  /** 시간당 한도를 지키려면 지금부터 얼마나 기다려야 하는지 */
  quotaWaitMs(now = Date.now()): number {
    this.opened = this.opened.filter((t) => now - t < HOUR);
    if (this.opened.length < this.opts.placesPerHour) return 0;
    return this.opened[this.opened.length - this.opts.placesPerHour] + HOUR - now;
  }

  async beforePlace(): Promise<void> {
    if (this.sinceRest >= this.nextRest) {
      const ms = randMs(...this.opts.restMs);
      this.log.info(`☕ ${this.sinceRest}곳 처리 — ${Math.round(ms / 1000)}초 휴식`);
      await sleepUntilAborted(ms, this.signal);
      this.sinceRest = 0;
      this.nextRest = randMs(...this.opts.restEvery);
    }

    const quota = this.quotaWaitMs();
    if (quota > 0) {
      this.log.info(`⏳ 시간당 ${this.opts.placesPerHour}곳 한도 — ${Math.ceil(quota / 60000)}분 대기`);
      await sleepUntilAborted(quota, this.signal);
    }

    await sleepUntilAborted(randMs(...this.opts.gapMs), this.signal);
    this.opened.push(Date.now());
    this.sinceRest += 1;
  }
}
