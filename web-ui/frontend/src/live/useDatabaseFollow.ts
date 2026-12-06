import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { CatalogKind } from "../gen/charmego/v1/charmego_pb";
import { useLiveEvents } from "./live";

/**
 * Follows a database's rename (navigates to pathFor(newName), replacing the entry)
 * and reports its deletion. Needs a live scope that includes the database.
 */
export function useDatabaseFollow(database: string, pathFor: (newName: string) => string): { deleted: boolean } {
  const navigate = useNavigate();
  // Remember which database was deleted, so a change of `database` resets the flag.
  const [deletedName, setDeletedName] = useState<string | null>(null);
  useLiveEvents((batch) => {
    for (const e of batch) {
      if (e.type !== "catalog" || e.catalog.database !== database) continue;
      if (e.catalog.kind === CatalogKind.DATABASE_RENAMED) navigate(pathFor(e.catalog.newName), { replace: true });
      else if (e.catalog.kind === CatalogKind.DATABASE_DROPPED) setDeletedName(database);
    }
  });
  return { deleted: deletedName === database };
}
