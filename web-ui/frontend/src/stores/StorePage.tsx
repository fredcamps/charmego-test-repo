import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { errorText, rpc } from "../api/rpc";
import { CatalogKind, DefinitionService, Engine, type DescribeStoreResponse } from "../gen/charmego/v1/charmego_pb";
import { DeletedNotice } from "../databases/DeletedNotice";
import { useLiveEvents, useLiveScope } from "../live/live";
import { useDatabaseFollow } from "../live/useDatabaseFollow";
import { DetailsTab } from "./DetailsTab";
import { RecordsTab } from "./RecordsTab";
import { SearchTab } from "./SearchTab";

// Cytoscape is large: load it only when a graph tab opens.
const GraphTab = lazy(() => import("./GraphTab").then((m) => ({ default: m.GraphTab })));
const GraphPreview = lazy(() => import("./GraphPreview").then((m) => ({ default: m.GraphPreview })));
const AnalyticsTab = lazy(() => import("./AnalyticsTab").then((m) => ({ default: m.AnalyticsTab })));

type Tab = { path: string; label: string };

export function tabsFor(engine: Engine): Tab[] {
  const tabs: Tab[] = [
    { path: "details", label: "Details" },
    { path: "records", label: "Records" },
    { path: "search", label: "Search" },
  ];
  if (engine === Engine.GRAPH || engine === Engine.GRAPH_OLAP) tabs.push({ path: "graph", label: "Graph" });
  if (engine === Engine.GRAPH_OLAP) tabs.push({ path: "analytics", label: "Analytics" });
  return tabs;
}

export function StorePage() {
  const { database = "", store = "", tab = "details" } = useParams();
  useLiveScope({ database, stores: [store] });
  const { deleted } = useDatabaseFollow(
    database,
    (n) => `/db/${encodeURIComponent(n)}/${encodeURIComponent(store)}/${encodeURIComponent(tab)}`,
  );
  const [desc, setDesc] = useState<DescribeStoreResponse | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const seq = useRef(0);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const mine = ++seq.current;
      try {
        const d = await rpc(DefinitionService.method.describeStore, { store: { database, store } }, { signal });
        if (mine !== seq.current) return;
        setDesc(d);
        setVersion((v) => v + 1);
        setError(null);
      } catch (err) {
        if (!signal?.aborted && mine === seq.current) setError(errorText(err));
      }
    },
    [database, store],
  );

  useEffect(() => {
    setDesc(null);
    const ctl = new AbortController();
    void load(ctl.signal);
    return () => {
      seq.current++;
      ctl.abort();
    };
  }, [load]);

  useLiveEvents((batch) => {
    const altered = (ev: (typeof batch)[number]) =>
      ev.type === "catalog" &&
      ev.catalog.kind === CatalogKind.STORE_ALTERED &&
      ev.catalog.database === database &&
      ev.catalog.store === store;
    if (batch.some((ev) => ev.type === "ready" || altered(ev))) void load();
  });

  if (deleted) {
    return (
      <section>
        <h1>
          {database} / {store}
        </h1>
        <DeletedNotice />
      </section>
    );
  }
  const info = desc?.store;
  const base = `/db/${encodeURIComponent(database)}/${encodeURIComponent(store)}`;
  return (
    <section>
      <h1>
        {database} / {store}
      </h1>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {info && desc && (
        <>
          <nav className="tab-links" aria-label="Store tabs">
            {tabsFor(info.engine).map((t, i) => (
              <Fragment key={t.path}>
                {i > 0 && " | "}
                {t.path === tab ? (
                  <span aria-current="page">{t.label}</span>
                ) : (
                  <Link to={`${base}/${t.path}`}>{t.label}</Link>
                )}
              </Fragment>
            ))}
          </nav>
          {tab === "details" && (info.engine === Engine.GRAPH || info.engine === Engine.GRAPH_OLAP) && (
            <Suspense fallback={<p className="muted">Loading graph preview</p>}>
              <GraphPreview key={`${database}/${store}`} database={database} store={store} />
            </Suspense>
          )}
          {tab === "details" && <DetailsTab key={version} database={database} store={store} desc={desc} onAltered={() => void load()} />}
          {tab === "records" && <RecordsTab database={database} store={store} info={info} />}
          {tab === "graph" && (
            <Suspense fallback={<p className="muted">Loading graph</p>}>
              <GraphTab database={database} store={store} info={info} />
            </Suspense>
          )}
          {tab === "search" && <SearchTab key={`${database}/${store}`} database={database} store={store} info={info} />}
          {tab === "analytics" && info.engine === Engine.GRAPH_OLAP && (
            <Suspense fallback={<p className="muted">Loading analytics</p>}>
              <AnalyticsTab database={database} store={store} info={info} />
            </Suspense>
          )}
          {!["details", "records", "graph", "search"].includes(tab) && tab !== "analytics" && <p className="muted">The {tab} view is not available yet.</p>}
        </>
      )}
    </section>
  );
}
