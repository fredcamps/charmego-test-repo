import { useState } from "react";

/** Type-to-confirm: the action button is enabled only when the typed text equals name exactly. */
export function ConfirmByName({ name, action, onConfirm, onCancel }: { name: string; action: string; onConfirm: () => void; onCancel: () => void }) {
  const [typed, setTyped] = useState("");
  return (
    <div className="confirm">
      <label>
        Type {name} to confirm
        <input value={typed} onChange={(e) => setTyped(e.target.value)} />
      </label>
      <button type="button" disabled={typed !== name} onClick={onConfirm}>
        {action}
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
