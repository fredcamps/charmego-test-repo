import { useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { ServingStatus, type HealthResponse } from "../gen/charmego/v1/charmego_pb";
import { useHealth, useLiveEvents } from "../live/live";
import { useSession } from "../session/session";

function HealthBadge({ health }: { health: HealthResponse | null }) {
  if (!health) return <span className="badge unknown">Health: unknown</span>;
  const serving = health.status === ServingStatus.SERVING;
  return (
    <span className={`badge ${serving ? "ok" : "down"}`} title={`version ${health.version}`}>
      {serving ? "Serving" : "Not serving"}
    </span>
  );
}

/** Shows a stream `error` (other than UNAUTHENTICATED) until the stream is ready again. */
function LiveError() {
  const [error, setError] = useState<string | null>(null);
  useLiveEvents((batch) => {
    for (const ev of batch) {
      if (ev.type === "error") setError(`Live updates stopped: ${ev.code}: ${ev.message}`);
      else if (ev.type === "ready") setError(null);
    }
  });
  return error ? (
    <p className="error banner" role="alert">
      {error}
    </p>
  ) : null;
}

export function Layout() {
  const { session, logout } = useSession();
  const health = useHealth();
  return (
    <div className="layout">
      <header className="topbar">
        <span className="brand">CharmeGo</span>
        <HealthBadge health={health} />
        <span className="spacer" />
        <span data-testid="username">{session?.username}</span>
        <button onClick={() => void logout()}>Logout</button>
      </header>
      <nav className="sidebar">
        <NavLink to="/" end>
          Dashboard
        </NavLink>
        <section className="databases">
          <h2>Databases</h2>
          <p className="muted">Loading databases…</p>
        </section>
        {session?.superuser && <NavLink to="/users">Users</NavLink>}
      </nav>
      <main className="content">
        <LiveError />
        <Outlet />
      </main>
    </div>
  );
}
