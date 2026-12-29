import type { RotationView } from "./rotation.js";

export interface Secrets {
  url: string;
  anonKey: string;
  /** Google Chat incoming webhook URL (key + token 포함). 안전 저장. */
  chatWebhookUrl?: string;
}

export interface SecretsLoadResponse {
  url: string;
  anonKey: string;
  encryptionAvailable: boolean;
  /** webhook URL 자체는 노출하지 않고 설정 여부만 boolean 으로 전달 */
  hasChatWebhook: boolean;
}

export interface CrawlOptions {
  headful: boolean;
  slowMo: number;
  collectMenu: boolean;
}

/** 한 동네만 모으기 */
export interface SingleView {
  name: string;
  city: string;
  district: string;
  dong: string;
  saved: number;
  running: boolean;
  stopped?: boolean;
  error: string | null;
}

export interface CrawlView {
  rotation: RotationView;
  single: SingleView | null;
}

export interface LogEvent {
  level: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
  msg: string;
  time: number;
  ctx?: Record<string, unknown>;
}
