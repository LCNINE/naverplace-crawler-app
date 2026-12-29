import { KOREA_CITIES } from "./korea-data.js";

export interface DongPlace {
  city: string;
  district: string;
  dong: string;
}

export const REGIONS: Record<string, Record<string, string[]>> = KOREA_CITIES;

/** 전국을 도는 순서 그대로 편 동 목록. 진행 위치는 이 배열의 번호로 저장한다. */
export const DONGS: DongPlace[] = Object.entries(REGIONS).flatMap(([city, districts]) =>
  Object.entries(districts).flatMap(([district, dongs]) =>
    dongs.map((dong) => ({ city, district, dong }))
  )
);
