import { useState } from "react";
import type { RotationInput, RotationView } from "../../main/rotation";
import { ErrorText, Chevron, Icon, Page, Sheet, SwitchRow, TextField } from "../components/ui";
import { count, errorText, stopReason } from "../lib/api";

type Item = RotationView["items"][number];

export default function HomePage({ rotation }: { rotation: RotationView }) {
  const [editing, setEditing] = useState<Item | "new" | null>(null);
  const [error, setError] = useState("");
  const { items, running, repeat } = rotation;
  const current = items.find((i) => i.id === rotation.currentId) ?? items[0];

  if (editing)
    return (
      <Page>
        <CategoryForm
          item={editing === "new" ? undefined : editing}
          first={editing !== "new" && items[0]?.id === editing.id}
          onClose={() => setEditing(null)}
        />
      </Page>
    );

  const call = async (channel: string, payload?: unknown) => {
    setError("");
    await window.api.invoke(channel, payload).catch((e) => setError(errorText(e)));
  };

  return (
    <Page>
      <section className="card p-6">
        {running && current ? (
          <Running item={current} />
        ) : (
          <Idle current={current} error={rotation.error} />
        )}
      </section>

      <section className="card pb-2 pt-5">
        <h2 className="px-6 pb-2 text-[19px] font-bold leading-7">모으는 순서</h2>
        {items.map((item, index) => {
          const now = running && item.id === current?.id;
          return (
            <button key={item.id} type="button" className="row" onClick={() => setEditing(item)}>
              <span className={`w-5 font-semibold tabular-nums ${now ? "text-brand" : "text-sub"}`}>
                {index + 1}
              </span>
              <span className="min-w-0 flex-1 truncate font-semibold">{item.name}</span>
              <span className={`text-[15px] ${now ? "text-brand" : "text-sub"}`}>
                {now ? "모으는 중" : duration(item.durationMs)}
              </span>
              <Chevron />
            </button>
          );
        })}
        <button type="button" className="row font-semibold text-brand" onClick={() => setEditing("new")}>
          <span className="w-5">
            <Icon size={18} path="M12 4v16M4 12h16" />
          </span>
          카테고리 추가
        </button>
      </section>

      <section className="card">
        <SwitchRow
          label="다 돌면 처음부터 반복"
          on={repeat}
          onChange={(on) => call("rotation:setRepeat", on)}
        />
      </section>

      {running ? (
        <button type="button" className="cta cta-stop" onClick={() => call("rotation:stop")}>
          멈추기
        </button>
      ) : (
        <button
          type="button"
          className="cta"
          disabled={items.length === 0}
          onClick={() => call("rotation:start")}
        >
          시작하기
        </button>
      )}
      <ErrorText>{error}</ErrorText>
    </Page>
  );
}

function Running({ item }: { item: Item }) {
  const { progress, percent } = item;
  return (
    <>
      <h1 className="text-[26px] font-bold leading-9">{item.name} 모으는 중</h1>
      <p className="mt-1 text-sub">지금까지 {count(progress?.saved ?? 0)}곳 모았어요</p>
      <div
        role="progressbar"
        aria-label="전국 진행률"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mt-5 h-2.5 overflow-hidden rounded-full bg-[#e8ebee]"
      >
        <div className="h-full rounded-full bg-brand" style={{ width: `${percent}%` }} />
      </div>
      <div className="mt-2 flex justify-between text-[15px] text-sub">
        <span>{progress ? `${progress.city} ${progress.district} ${progress.dong}` : "준비하고 있어요"}</span>
        <span>전국 {percent}%</span>
      </div>
    </>
  );
}

function Idle({ current, error }: { current?: Item; error: string | null }) {
  if (error)
    return (
      <>
        <h1 className="text-[26px] font-bold leading-9">수집이 멈췄어요</h1>
        <p className="mt-1 break-words text-sub">{stopReason(error)}</p>
      </>
    );

  return (
    <h1 className="text-[26px] font-bold leading-9">
      {current?.progress ? `${current.name}부터 이어서` : "시작하면"}
      <br />
      순서대로 계속 모아요
    </h1>
  );
}

function CategoryForm({ item, first, onClose }: { item?: Item; first: boolean; onClose: () => void }) {
  const [name, setName] = useState(item?.name ?? "");
  const [keyword, setKeyword] = useState(item?.keyword ?? "");
  const [extra, setExtra] = useState(item?.extra.join(", ") ?? "");
  const [error, setError] = useState("");

  const submit = async (channel: string, payload: unknown) => {
    try {
      await window.api.invoke(channel, payload);
      onClose();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const save = () => {
    const input: RotationInput = {
      id: item?.id,
      name,
      keyword,
      extra: extra.split(",").map((w) => w.trim()).filter(Boolean),
    };
    return submit("rotation:save", input);
  };

  const remove = () => {
    if (window.confirm(`${item!.name}을(를) 목록에서 뺄까요?\n모아 둔 매장은 그대로 남아요.`))
      void submit("rotation:remove", { id: item!.id });
  };

  return (
    <Sheet title={item ? "카테고리 수정" : "어떤 샵을 모을까요?"} onBack={onClose}>
      <form
        className="flex flex-col gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <TextField
          label={item?.locked ? "이름 (모으기 시작하면 못 바꿔요)" : "이름 (영어로)"}
          placeholder="waxing_shops"
          value={name}
          disabled={item?.locked}
          onChange={(e) => setName(e.target.value)}
        />
        <TextField
          label="검색어"
          placeholder="왁싱, 왁싱샵"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
        <TextField
          label="더 모을 네이버 업종 (선택)"
          placeholder="체형관리"
          value={extra}
          onChange={(e) => setExtra(e.target.value)}
        />
        <ErrorText>{error}</ErrorText>
        <button type="submit" className="cta mt-2" disabled={!name.trim() || !keyword.trim()}>
          {item ? "저장하기" : "추가하기"}
        </button>
      </form>
      {item && (
        <div className="-mt-3 flex justify-center gap-2 text-[15px] text-sub">
          <button
            type="button"
            className="h-11 rounded-xl px-4 hover:bg-ground disabled:opacity-40"
            disabled={first}
            onClick={() => submit("rotation:raise", { id: item.id })}
          >
            순서 올리기
          </button>
          <button type="button" className="h-11 rounded-xl px-4 hover:bg-ground" onClick={remove}>
            삭제
          </button>
        </div>
      )}
    </Sheet>
  );
}

function duration(ms?: number): string {
  if (!ms) return "";
  const hours = ms / 3_600_000;
  if (hours < 12) return `약 ${Math.max(1, Math.round(hours))}시간`;

  return `약 ${Math.max(1, Math.round(hours / 24))}일`;
}
