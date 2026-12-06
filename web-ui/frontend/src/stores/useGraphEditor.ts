import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, errorText, rpc } from "../api/rpc";
import { type Change, ChangeKind, QueryService, type Record as Rec, type Schema } from "../gen/charmego/v1/charmego_pb";
import {
  addEdge,
  addNode,
  currentRecords,
  deleteNode,
  edgeIdFor,
  type Edits,
  editView,
  markOnServer,
  noEdits,
  pendingCount,
  removeEdge,
  revert,
  rewire,
  type ServerMark,
  weightProblems,
} from "../lib/graphEdit";
import { conflicts, fetchRecords, SaveError, saveEdits, type StoreRef } from "../lib/graphSave";
import { draftOf, schemaProblems } from "../lib/record";
import type { Selection } from "./GraphInspector";

export type Mode = "select" | "connect" | "add";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Graph tab editor state: pending edits, the mode, the selection, and what canvas taps, Save and
 * Discard do. records are the loaded records; setRecords updates them after a save; onError shows
 * a failure that is not the save's own.
 */
export function useGraphEditor({
  ref,
  schema,
  records,
  setRecords,
  onError,
}: {
  ref: StoreRef;
  schema: Schema | undefined;
  records: Map<string, Rec>;
  setRecords: (f: (m: Map<string, Rec>) => Map<string, Rec>) => void;
  onError: (message: string) => void;
}) {
  // Canvas edits, kept until Save or Discard.
  const [edits, setEdits] = useState<Edits>(noEdits);
  const [mode, setMode] = useState<Mode>("select");
  const [selection, setSelection] = useState<Selection>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Add node: where the user clicked, while the key prompt is open.
  const [prompt, setPrompt] = useState<{ x: number; y: number } | null>(null);
  const [newKey, setNewKey] = useState("");
  // Connect: the source picked first. Pick target: the edge being rewired by a click.
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [picking, setPicking] = useState<string | null>(null);
  // Canvas positions of nodes added by a click.
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(new Map());
  // The latest edits, for actions that finish after a Get; and whether a save is running.
  const editsRef = useRef(edits);
  editsRef.current = edits;
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const savingRef = useRef(false);
  // Bumped by Discard and by a store change: work started before (a save, a target Get) is dropped.
  const gen = useRef(0);

  const graph = useMemo(() => editView(edits, records), [edits, records]);
  const count = pendingCount(edits);
  // Schema problems of every new or changed record; Save waits until there are none.
  const problems = useMemo(
    () =>
      [...edits.pending].flatMap(([id, p]) =>
        p.kind === "deleted"
          ? []
          : [...schemaProblems(draftOf(p.record), schema), ...weightProblems(p.record, schema?.edges)].map((m) => `${id}: ${m}`),
      ),
    [edits, schema],
  );
  const minWeight = Math.max(1, schema?.edges?.minWeight ?? 1);

  // Esc cancels a connect or a target pick in progress.
  useEffect(() => {
    if (connectFrom === null && picking === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setConnectFrom(null);
      setPicking(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [connectFrom, picking]);

  const changeMode = (m: Mode) => {
    setMode(m);
    setConnectFrom(null);
    setPicking(null);
    setPrompt(null);
    setEditError(null);
  };

  // While a save runs the canvas does not take edits: Save clears pending when it succeeds.
  const edit = (next: Edits, select?: Selection) => {
    if (savingRef.current) return;
    editsRef.current = next;
    setEdits(next);
    if (select !== undefined) setSelection(select);
    setEditError(null);
    setSaveError(null);
  };
  // Applies fn to the latest edits and records (an edit that finishes after a Get); a refusal shows inline.
  const update = (fn: (e: Edits, loaded: Map<string, Rec>) => Edits | { edits: Edits; select: Selection }) => {
    if (savingRef.current) return;
    try {
      const r = fn(editsRef.current, recordsRef.current);
      if ("pending" in r) edit(r);
      else edit(r.edits, r.select);
    } catch (err) {
      setEditError(message(err));
    }
  };
  // Runs a graphEdit action; its refusal ("Record x not found") shows inline.
  const tryEdit = (fn: () => Edits, select?: Selection) => {
    try {
      edit(fn(), select);
    } catch (err) {
      setEditError(message(err));
    }
  };

  // A node on the canvas that exists: loaded or new, and not pending deletion.
  const onCanvas = (id: string) => {
    const kind = edits.pending.get(id)?.kind;
    return kind === "new" || (kind !== "deleted" && records.has(id));
  };
  // Edge targets are on the canvas or confirmed by Get.
  const checkTarget = (id: string): string | null | Promise<string | null> => {
    if (onCanvas(id)) return null;
    if (edits.pending.get(id)?.kind === "deleted") return `Record ${id} not found`;
    return rpc(QueryService.method.get, { store: ref, id }).then(
      (res) => (res.record ? null : `No record ${id}`),
      (err) => (err instanceof ApiError && err.code === "NOT_FOUND" ? `No record ${id}` : errorText(err)),
    );
  };
  // Runs then once the target is confirmed, unless a Discard or a store change came first; fail shows a refusal.
  const withTarget = (id: string, then: () => void, fail: (m: string) => void = setEditError) => {
    const mine = gen.current;
    const r = checkTarget(id);
    const done = (err: string | null) => {
      if (mine !== gen.current) return;
      if (err === null) then();
      else fail(err);
    };
    if (r instanceof Promise) void r.then(done);
    else done(r);
  };

  const tapNode = (id: string) => {
    // While a save runs a tap only inspects.
    if (savingRef.current) {
      setSelection({ kind: "node", id });
      return;
    }
    if (picking !== null) {
      const edgeId = picking;
      withTarget(id, () => {
        setPicking(null);
        update((e, loaded) => {
          const r = rewire(e, loaded, edgeId, id);
          return { edits: r.edits, select: { kind: "edge", id: r.edgeId } };
        });
      });
      return;
    }
    if (mode !== "connect") {
      setSelection({ kind: "node", id });
      return;
    }
    if (connectFrom === null) {
      if (onCanvas(id)) {
        setConnectFrom(id);
        setEditError(null);
      } else setEditError(`Record ${id} not found`);
      return;
    }
    if (id === connectFrom) return;
    const from = connectFrom;
    withTarget(id, () => {
      setConnectFrom(null);
      update((e, loaded) => {
        const next = addEdge(e, loaded, from, id, minWeight);
        return { edits: next, select: { kind: "edge", id: edgeIdFor(currentRecords(next, loaded), from, id) } };
      });
    });
  };

  const tapBackground = (pos: { x: number; y: number }) => {
    if (mode === "add" && !savingRef.current) {
      setPrompt(pos);
      setNewKey("");
      setEditError(null);
    } else if (mode === "select") setSelection(null);
  };

  const submitNewNode = (e: FormEvent) => {
    e.preventDefault();
    if (!prompt) return;
    const id = newKey.trim();
    const at = prompt;
    try {
      edit(addNode(edits, records, id, schema?.edges?.directed ?? false, {}), { kind: "node", id });
      setPositions((m) => new Map(m).set(id, at));
      setPrompt(null);
    } catch (err) {
      setEditError(message(err));
    }
  };

  const deleteSelection = () => {
    if (selection === null || savingRef.current) return;
    if (selection.kind === "node") tryEdit(() => deleteNode(edits, records, selection.id));
    else tryEdit(() => removeEdge(edits, records, selection.id), null);
  };

  const discard = () => {
    gen.current++;
    editsRef.current = noEdits;
    setEdits(noEdits);
    setPositions(new Map());
    setConfirmDiscard(false);
    setSaveError(null);
    setEditError(null);
    setConnectFrom(null);
    setPicking(null);
  };

  const save = async () => {
    const mine = gen.current;
    savingRef.current = true;
    setSaving(true);
    setConnectFrom(null);
    setPicking(null);
    setPrompt(null);
    setSaveError(null);
    try {
      const sent = edits;
      const { saved, deleted } = await saveEdits(ref, sent);
      // Another store is shown now: its canvas and save state are not this save's.
      if (mine !== gen.current) return;
      // Show what was saved at once, then re-read it: the server normalizes metadata.
      setRecords((m) => {
        const n = new Map(m);
        for (const id of saved) n.set(id, sent.pending.get(id)!.record);
        for (const id of deleted) n.delete(id);
        return n;
      });
      editsRef.current = noEdits;
      setEdits(noEdits);
      setPositions(new Map());
      setConfirmDiscard(false);
      try {
        const got = await fetchRecords(ref, saved);
        if (mine !== gen.current) return;
        setRecords((m) => {
          const n = new Map(m);
          for (const [id, r] of got) {
            if (r) n.set(id, r);
            else n.delete(id);
          }
          return n;
        });
      } catch (err) {
        if (mine === gen.current) onError(errorText(err));
      }
    } catch (err) {
      if (mine === gen.current) setSaveError(err instanceof SaveError ? err.message : errorText(err));
    } finally {
      if (mine === gen.current) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  };

  const setMarks = (marks: [string, ServerMark | null][]) => {
    const next = markOnServer(editsRef.current, marks);
    if (next === editsRef.current) return;
    editsRef.current = next;
    setEdits(next);
  };

  // Live changes to records with a pending change mark them; the caller holds the changes until nothing is pending.
  // While a save runs they are its own writes (or its check fails and names the record).
  const markChanges = (changes: Change[]) => {
    if (savingRef.current) return;
    const e = editsRef.current;
    const marks: [string, ServerMark][] = [];
    for (const c of changes) {
      if (c.kind === ChangeKind.DELETE) {
        if (e.base.has(c.id)) marks.push([c.id, "deleted on server"]);
      } else if (c.record && e.pending.has(c.record.id)) marks.push([c.record.id, "changed on server"]);
    }
    setMarks(marks);
  };

  // After a reload: re-reads every touched loaded record, puts the server's state in the loaded
  // records (pending still shows over it) and marks those that differ from their base.
  const recheck = async () => {
    const mine = gen.current;
    const e = editsRef.current;
    const ids = [...e.pending].flatMap(([id, p]) => (p.kind === "new" ? [] : [id]));
    if (ids.length === 0) return;
    let got: Map<string, Rec | null>;
    try {
      got = await fetchRecords(ref, ids);
    } catch (err) {
      if (mine === gen.current) onError(errorText(err));
      return;
    }
    if (mine !== gen.current) return;
    setRecords((m) => {
      const n = new Map(m);
      for (const [id, r] of got) {
        if (r) n.set(id, r);
        else n.delete(id);
      }
      return n;
    });
    const differ = new Set(conflicts(e, got));
    // Only records still touched from the same base; a reverted or saved one is left alone.
    const now = editsRef.current;
    setMarks(
      ids
        .filter((id) => now.base.get(id) === e.base.get(id) && now.pending.has(id))
        .map((id) => [id, !differ.has(id) ? null : got.get(id) ? "changed on server" : "deleted on server"]),
    );
  };

  // The inspected element, while it is still on the canvas.
  const shown: Selection =
    selection === null
      ? null
      : selection.kind === "node"
        ? graph.nodes.some((n) => n.id === selection.id)
          ? selection
          : null
        : graph.edges.some((x) => x.id === selection.id)
          ? selection
          : null;
  const inspected = shown?.kind === "node" ? (edits.pending.get(shown.id)?.record ?? records.get(shown.id)) : undefined;

  // Another store starts with no edits, and nothing started on the previous one lands here.
  useEffect(() => {
    gen.current++;
    savingRef.current = false;
    setSaving(false);
    editsRef.current = noEdits;
    setEdits(noEdits);
    setPositions(new Map());
    setSelection(null);
    setMode("select");
    setConnectFrom(null);
    setPicking(null);
    setPrompt(null);
    setSaveError(null);
    setEditError(null);
    setConfirmDiscard(false);
  }, [ref]);

  return {
    graph,
    edits,
    mode,
    changeMode,
    selection: shown,
    inspected,
    count,
    problems,
    saving,
    saveError,
    editError,
    confirmDiscard,
    setConfirmDiscard,
    discard,
    save,
    prompt,
    setPrompt,
    newKey,
    setNewKey,
    submitNewNode,
    connectFrom,
    picking,
    setPicking,
    positions,
    tapNode,
    tapBackground,
    tapEdge: (id: string) => setSelection({ kind: "edge", id }),
    deleteSelection,
    edit,
    update,
    revert: (id: string) => edit(revert(edits, id)),
    withTarget,
    markChanges,
    recheck,
  };
}
