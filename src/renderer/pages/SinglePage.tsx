import { useState } from "react";
import type { CrawlView } from "../../main/types";
import { REGIONS } from "../../main/crawler/config/dongs";
import { ErrorText, Page } from "../components/ui";
import { count, errorText, stopReason } from "../lib/api";

export default function SinglePage({ view }: { view: CrawlView }) {
  const { single, rotation } = view;
  const [itemId, setItemId] = useState(rotation.items[0]?.id ?? "");
  const [city, setCity] = useState(Object.keys(REGIONS)[0]);
  const [district, setDistrict] = useState(Object.keys(REGIONS[city])[0]);
  const [dong, setDong] = useState(REGIONS[city][district][0]);
  const [error, setError] = useState("");

  const pickCity = (next: string) => {
    setCity(next);
    pickDistrict(next, Object.keys(REGIONS[next])[0]);
  };
  const pickDistrict = (inCity: string, next: string) => {
    setDistrict(next);
    setDong(REGIONS[inCity][next][0]);
  };
  const call = async (channel: string, payload?: unknown) => {
    setError("");
    await window.api.invoke(channel, payload).catch((e) => setError(errorText(e)));
  };

  if (single?.running)
    return (
      <Page>
        <section className="card p-6">
          <h1 className="text-[26px] font-bold leading-9">
            {single.dong} {single.name} 모으는 중
          </h1>
          <p className="mt-1 text-sub">지금까지 {count(single.saved)}곳 모았어요</p>
        </section>
        <button type="button" className="cta cta-stop" onClick={() => call("single:stop")}>
          멈추기
        </button>
        <ErrorText>{error}</ErrorText>
      </Page>
    );

  return (
    <Page>
      <section className="card flex flex-col gap-6 p-6">
        <div>
          <h1 className="text-[26px] font-bold leading-9">한 동네만 모아요</h1>
          {single && (
            <p className={`mt-1 ${single.error ? "text-danger" : "text-sub"}`}>
              {single.error
                ? stopReason(single.error)
                : `${single.dong} ${single.name} ${count(single.saved)}곳을 모으고 ${single.stopped ? "멈췄어요" : "끝냈어요"}`}
            </p>
          )}
        </div>
        <Select
          label="카테고리"
          value={itemId}
          options={rotation.items.map((i) => [i.id, i.name])}
          onChange={setItemId}
        />
        <Select label="시·도" value={city} options={same(Object.keys(REGIONS))} onChange={pickCity} />
        <Select
          label="시·군·구"
          value={district}
          options={same(Object.keys(REGIONS[city]))}
          onChange={(next) => pickDistrict(city, next)}
        />
        <Select label="동" value={dong} options={same(REGIONS[city][district])} onChange={setDong} />
      </section>
      <button
        type="button"
        className="cta"
        disabled={rotation.running || !itemId}
        onClick={() => call("single:start", { itemId, city, district, dong })}
      >
        {rotation.running ? "자동 수집을 멈추면 시작할 수 있어요" : "시작하기"}
      </button>
      <ErrorText>{error}</ErrorText>
    </Page>
  );
}

const same = (names: string[]) => names.map((n): [string, string] => [n, n]);

function Select({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (value: string) => void;
}) {
  return (
    <label className="block text-[15px] text-sub">
      {label}
      <select className="field" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}
