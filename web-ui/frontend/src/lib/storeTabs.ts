import { Engine } from "../gen/charmego/v1/charmego_pb";

export type Tab = { path: string; label: string };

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
