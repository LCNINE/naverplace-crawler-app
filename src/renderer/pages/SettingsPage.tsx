import { useEffect, useState } from "react";
import type { CrawlOptions, SecretsLoadResponse } from "../../main/types";
import { ErrorText, LinkRow, Page, Section, Sheet, SwitchRow, TextField } from "../components/ui";
import { errorText } from "../lib/api";

interface Props {
  email: string;
  connected: boolean;
  onConnected: () => void;
  onSignOut: () => void;
}

interface Defaults {
  url: string;
  anonKey: string;
  chatWebhookUrl?: string;
}

type Result = { ok: boolean; error?: string };

export default function SettingsPage({ email, connected, onConnected, onSignOut }: Props) {
  const [sheet, setSheet] = useState<"store" | "chat" | null>(connected ? null : "store");
  const [options, setOptions] = useState<CrawlOptions | null>(null);
  const [secrets, setSecrets] = useState<SecretsLoadResponse | null>(null);
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [version, setVersion] = useState("");

  const loadSecrets = () => window.api.invoke<SecretsLoadResponse>("secrets:load").then(setSecrets);

  useEffect(() => {
    window.api.invoke<CrawlOptions>("prefs:get").then(setOptions);
    window.api.invoke<string>("updater:appVersion").then(setVersion);
    window.api
      .invoke<{ defaults: Defaults | null }>("auth:defaultSettings", { email })
      .then((res) => setDefaults(res.defaults))
      .catch(() => undefined)
      .finally(loadSecrets);
  }, [email]);

  if (!options || !secrets) return null;

  const change = async (patch: Partial<CrawlOptions>) => {
    await window.api.invoke("prefs:setOptions", patch);
    setOptions({ ...options, ...patch });
  };
  const saved = async () => {
    await loadSecrets();
    setSheet(null);
  };

  if (sheet === "store")
    return (
      <Page>
        <StoreForm
          initialUrl={secrets.url || defaults?.url || ""}
          initialKey={secrets.anonKey ? "" : (defaults?.anonKey ?? "")}
          hasKey={!!secrets.anonKey}
          onBack={() => setSheet(null)}
          onSaved={() => {
            onConnected();
            void saved();
          }}
        />
      </Page>
    );

  if (sheet === "chat")
    return (
      <Page>
        <ChatForm
          initialUrl={secrets.hasChatWebhook ? "" : (defaults?.chatWebhookUrl ?? "")}
          hasUrl={secrets.hasChatWebhook}
          onBack={() => setSheet(null)}
          onSaved={saved}
        />
      </Page>
    );

  return (
    <Page>
      <Section title="수집">
        <SwitchRow label="브라우저 창 보기" on={options.headful} onChange={(headful) => change({ headful })} />
        <SwitchRow
          label="대표메뉴도 모으기"
          hint="가게마다 5~10초 더 걸려요"
          on={options.collectMenu}
          onChange={(collectMenu) => change({ collectMenu })}
        />
      </Section>
      <Section title="연결">
        <LinkRow label="저장소" value={connected ? "연결됨" : "연결 안 됨"} onClick={() => setSheet("store")} />
        <LinkRow
          label="구글챗 알림"
          value={secrets.hasChatWebhook ? "켜짐" : "꺼짐"}
          onClick={() => setSheet("chat")}
        />
      </Section>
      <Section title="앱">
        <InfoRow label="버전" value={version} />
        <InfoRow label="계정" value={email} />
        <button type="button" className="row font-semibold text-sub" onClick={onSignOut}>
          로그아웃
        </button>
      </Section>
    </Page>
  );
}

function StoreForm({ initialUrl, initialKey, hasKey, onBack, onSaved }: {
  initialUrl: string;
  initialKey: string;
  hasKey: boolean;
  onBack: () => void;
  onSaved: () => void;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [anonKey, setAnonKey] = useState(initialKey);
  const { busy, error, submit } = useSubmit(async () => {
    const typed = { url: url.trim(), ...(anonKey.trim() ? { anonKey: anonKey.trim() } : {}) };
    const res = await window.api.invoke<Result>("crawler:test-connection", typed);
    if (!res.ok) throw new Error(`연결이 안 돼요. ${res.error ?? ""}`);

    await window.api.invoke("secrets:save", typed);
    onSaved();
  });

  return (
    <Sheet title="저장소 연결" lead="모은 매장이 여기에 저장돼요" onBack={onBack}>
      <TextField
        label="Supabase 주소"
        placeholder="https://xxxxx.supabase.co"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <TextField
        label="Supabase 키"
        type="password"
        placeholder={hasKey ? "저장됨, 바꿀 때만 입력" : "eyJ..."}
        value={anonKey}
        onChange={(e) => setAnonKey(e.target.value)}
      />
      <ErrorText>{error}</ErrorText>
      <button
        type="button"
        className="cta"
        disabled={busy || !isHttps(url) || (!hasKey && anonKey.trim().length < 10)}
        onClick={submit}
      >
        {busy ? "확인하고 있어요" : "연결 확인하고 저장"}
      </button>
    </Sheet>
  );
}

function ChatForm({ initialUrl, hasUrl, onBack, onSaved }: {
  initialUrl: string;
  hasUrl: boolean;
  onBack: () => void;
  onSaved: () => void;
}) {
  const [url, setUrl] = useState(initialUrl);
  const { busy, error, submit } = useSubmit(async () => {
    const res = await window.api.invoke<Result>("notifier:test", { webhookUrl: url.trim() });
    if (!res.ok) throw new Error(`알림을 못 보냈어요. ${res.error ?? "주소를 확인해 주세요"}`);

    await window.api.invoke("secrets:save", { chatWebhookUrl: url.trim() });
    onSaved();
  });

  return (
    <Sheet title="구글챗 알림" lead="다 모았거나 문제가 생기면 알려 드려요" onBack={onBack}>
      <TextField
        label="구글챗 웹훅 주소"
        type="password"
        placeholder={hasUrl ? "저장됨, 바꿀 때만 입력" : "https://chat.googleapis.com/..."}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <ErrorText>{error}</ErrorText>
      <button
        type="button"
        className="cta"
        disabled={busy || !url.trim().startsWith("https://chat.googleapis.com/")}
        onClick={submit}
      >
        {busy ? "보내고 있어요" : "테스트 보내고 저장"}
      </button>
    </Sheet>
  );
}

function useSubmit(work: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return { busy, error, submit };
}

const isHttps = (url: string) => /^https:\/\/\S+\.\S+$/.test(url.trim());

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="row">
      <span className="flex-1 font-semibold">{label}</span>
      <span className="text-[15px] text-sub">{value}</span>
    </div>
  );
}
