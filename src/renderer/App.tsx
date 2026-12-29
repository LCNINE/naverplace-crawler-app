import { useEffect, useState } from "react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import HomePage from "./pages/HomePage";
import SinglePage from "./pages/SinglePage";
import HistoryPage from "./pages/HistoryPage";
import SettingsPage from "./pages/SettingsPage";
import LoginPage from "./pages/LoginPage";
import UpdateBadge from "./components/UpdateBadge";
import { useCrawl } from "./lib/api";
import type { SecretsLoadResponse } from "../main/types";

interface AuthUser {
  id: string;
  email: string;
}

const MENU = [
  ["/", "자동 수집"],
  ["/single", "한 동네만"],
  ["/history", "기록"],
  ["/settings", "설정"],
];

export default function App() {
  const [bootChecked, setBootChecked] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [connected, setConnected] = useState<boolean | null>(null);
  const view = useCrawl();

  useEffect(() => {
    window.api
      .invoke<{ user: AuthUser | null }>("auth:restore")
      .then((res) => setUser(res.user))
      .catch(() => undefined)
      .finally(() => setBootChecked(true));
    window.api
      .invoke<SecretsLoadResponse>("secrets:load")
      .then((res) => setConnected(!!(res.url && res.anonKey)))
      .catch(() => setConnected(false));
  }, []);

  if (!bootChecked || !view || connected === null) return null;

  if (!user) return <LoginPage onSignedIn={setUser} />;

  const signOut = async () => {
    await window.api.invoke("auth:signOut");
    setUser(null);
  };

  return (
    <div className="h-full overflow-y-auto">
      <nav className="flex items-center gap-6 px-7 py-5 text-[15px] text-sub">
        {MENU.map(([to, label]) => (
          <NavLink
            key={to}
            to={to}
            end
            className={({ isActive }) => (isActive ? "font-semibold text-ink" : "hover:text-ink")}
          >
            {label}
          </NavLink>
        ))}
        <UpdateBadge />
      </nav>
      <Routes>
        <Route
          path="/"
          element={connected ? <HomePage rotation={view.rotation} /> : <Navigate to="/settings" replace />}
        />
        <Route path="/single" element={<SinglePage view={view} />} />
        <Route path="/history" element={<HistoryPage rotation={view.rotation} />} />
        <Route
          path="/settings"
          element={
            <SettingsPage
              email={user.email}
              connected={connected}
              onConnected={() => setConnected(true)}
              onSignOut={signOut}
            />
          }
        />
      </Routes>
    </div>
  );
}
