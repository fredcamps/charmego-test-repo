import type { ReactNode } from "react";
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useLocation, type RouteObject } from "react-router-dom";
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

/** The providers, under the router so they and every page can use it. */
function Root() {
  return (
    <AppProviders>
      <Outlet />
    </AppProviders>
  );
}

export const routes: RouteObject[] = [
  {
    element: <Root />,
    children: [
      { path: "/login", element: <LoginPage /> },
      {
        element: <RequireSession />,
        children: [
          {
            element: <Layout />,
            children: [
              { path: "/", element: <DashboardPage /> },
              { path: "/db/:database/:store/:tab?", element: <StorePage /> },
              { path: "/databases", element: <DatabasesPage /> },
              { path: "/databases/:name", element: <DatabasePage /> },
              { path: "/users", element: <UsersPage /> },
              { path: "*", element: <Navigate to="/" replace /> },
            ],
          },
        ],
      },
    ],
  },
];

// One router for the page, made on first render (a data router, so pages can block leaving).
let router: ReturnType<typeof createBrowserRouter> | null = null;

export default function App() {
  router ??= createBrowserRouter(routes);
  return <RouterProvider router={router} />;
}
