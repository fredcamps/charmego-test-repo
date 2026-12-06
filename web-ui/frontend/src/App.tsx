import type { ReactNode } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { LiveProvider } from "./live/live";
import { DashboardPage } from "./pages/DashboardPage";
import { Layout } from "./pages/Layout";
import { LoginPage } from "./pages/LoginPage";
import { UsersPage } from "./pages/UsersPage";
import { DatabasePage } from "./databases/DatabasePage";
import { DatabasesPage } from "./databases/DatabasesPage";
import { StorePage } from "./stores/StorePage";
import { SessionProvider, useSession } from "./session/session";

/** Renders the child routes when logged in, else goes to /login (remembering the page). */
export function RequireSession() {
  const { session } = useSession();
  const location = useLocation();
  if (!session) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return <Outlet />;
}

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <LiveProvider>{children}</LiveProvider>
    </SessionProvider>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireSession />}>
        <Route element={<Layout />}>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/db/:database/:store/:tab?" element={<StorePage />} />
          <Route path="/databases" element={<DatabasesPage />} />
          <Route path="/databases/:name" element={<DatabasePage />} />
          <Route path="/users" element={<UsersPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppProviders>
        <AppRoutes />
      </AppProviders>
    </BrowserRouter>
  );
}
