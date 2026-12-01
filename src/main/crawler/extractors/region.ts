import { KOREA_CITIES } from "../config/korea-data.js";

export interface Region {
  city: string;
  district?: string;
}

const CITIES: Record<string, Record<string, string[]>> = KOREA_CITIES;

/** "경기 성남시 분당구 …" → 경기 / 성남시. 시·도를 알 수 없으면 undefined. */
export function regionFromAddress(address: string | undefined): Region | undefined {
  const [first = "", second = ""] = (address ?? "").trim().split(/\s+/);
  const district = /(시|군|구)$/.test(second) ? second : undefined;
  const name = first.replace(/특별자치(도|시)?$/, "");

  if (name in CITIES) {
    // 세종은 구·군이 없어 주소 두 번째 토큰이 도로명이다
    const [only, ...others] = Object.keys(CITIES[name]);
    return { city: name, district: others.length === 0 ? only : district };
  }

  // "전남광주 광산구" 처럼 통합된 표기는 구·군이 속한 쪽으로 나눈다
  const city = Object.keys(CITIES).find(
    (c) => name.includes(c) && district !== undefined && district in CITIES[c]
  );
  return city ? { city, district } : undefined;
}
