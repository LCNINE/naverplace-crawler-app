import { useEffect, useState } from "react";
import { ErrorText, TextField } from "../components/ui";

const REMEMBER_KEY = "crawler-app:rememberedEmail";

interface Props {
  onSignedIn: (user: { id: string; email: string }) => void;
}

export default function LoginPage({ onSignedIn }: Props) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 마지막 로그인 이메일 복원
  useEffect(() => {
    try {
      const saved = localStorage.getItem(REMEMBER_KEY);
      if (saved) {
        setEmail(saved);
        setRemember(true);
      } else {
        setRemember(false);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.api.invoke<
        | { ok: true; user: { id: string; email: string } }
        | { ok: false; error: string }
      >("auth:signIn", { email: email.trim(), password });
      if (res.ok) {
        try {
          if (remember) {
            localStorage.setItem(REMEMBER_KEY, email.trim());
          } else {
            localStorage.removeItem(REMEMBER_KEY);
          }
        } catch {
          /* ignore */
        }
        onSignedIn(res.user);
      } else {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full items-center justify-center px-5">
      <form onSubmit={onSubmit} className="card flex w-full max-w-[440px] flex-col gap-6 p-6">
        <h1 className="text-[26px] font-bold leading-9">로그인해 주세요</h1>
        <TextField
          label="이메일"
          type="email"
          autoComplete="email"
          autoFocus
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={busy}
        />
        <TextField
          label="비밀번호"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
        <label className="flex items-center gap-2 text-[15px] text-sub">
          <input
            type="checkbox"
            className="h-[18px] w-[18px] accent-brand"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            disabled={busy}
          />
          이메일 기억하기
        </label>
        <ErrorText>{error}</ErrorText>
        <button type="submit" className="cta" disabled={busy || !email || !password}>
          {busy ? "로그인하고 있어요" : "로그인"}
        </button>
      </form>
    </div>
  );
}
