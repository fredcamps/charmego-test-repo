import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  currentSession,
  errorText,
  login as apiLogin,
  logout as apiLogout,
  onUnauthorized,
  type SessionInfo,
} from "../api/rpc";

export const SESSION_EXPIRED = "Session expired, please log in again.";

type SessionValue = {
  session: SessionInfo | null;
  notice: string | null;
  login(username: string, password: string): Promise<void>;
  logout(): Promise<void>;
};

const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const v = useContext(SessionContext);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}

type Boot = { state: "loading" } | { state: "failed"; error: string } | { state: "ready" };

/**
 * Holds the logged-in user. Checks GET /api/v1/session on start and renders its
 * children once that answered. Any 401 (or SSE UNAUTHENTICATED) ends the
 * session with the "Session expired" notice.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [boot, setBoot] = useState<Boot>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    currentSession().then(
      (s) => {
        if (!live) return;
        setSession(s);
        setBoot({ state: "ready" });
      },
      (err) => {
        if (live) setBoot({ state: "failed", error: errorText(err) });
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  useEffect(
    () =>
      onUnauthorized(() => {
        setSession(null);
        setNotice(SESSION_EXPIRED);
      }),
    [],
  );

  const login = useCallback(async (username: string, password: string) => {
    const s = await apiLogin(username, password);
    setSession(s);
    setNotice(null);
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiLogout();
    } catch {
      // The cookie may outlive a failed call, but the user asked to leave: drop the session here anyway.
    }
    setSession(null);
    setNotice(null);
  }, []);

  const value = useMemo(() => ({ session, notice, login, logout }), [session, notice, login, logout]);

  if (boot.state === "loading") return <p className="boot">Loading…</p>;
  if (boot.state === "failed") {
    return (
      <div className="boot">
        <p role="alert">{boot.error}</p>
        <button
          onClick={() => {
            setBoot({ state: "loading" });
            setAttempt((a) => a + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  }
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
