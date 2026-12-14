import { useEffect, useId, useRef, useState } from "react";
import { Button, Field, InputControl, Modal } from "../ui/index.js";
import { useOverlayFlag } from "../preview/overlay-flag.js";
import type { SidebarRow } from "./Sidebar.js";

export function TaskRenameDialog({ row, onSave, onCancel }: { row: SidebarRow; onSave(title: string): Promise<boolean>; onCancel(): void }) {
  const input = useRef<HTMLInputElement>(null);
  const formId = useId();
  const [value, setValue] = useState(row.userTitle ?? row.baseTitle ?? "");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState(false);
  // The opener, captured during the first render — before the kit Modal moves
  // focus into the input. Restored on close unless it has left the document.
  const [opener] = useState(() => (typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null));
  useOverlayFlag(true);
  // The kit Modal opens on mount and focuses `initialFocusRef`; this effect
  // runs after it, so the whole name ends up selected.
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
    return () => {
      if (opener?.isConnected) opener.focus();
      else document.querySelector<HTMLInputElement>(".sidebar-search-input")?.focus();
    };
  }, [opener]);
  async function save(title: string) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(false);
    try { if (!(await onSave(title))) setError(true); } catch { setError(true); }
    finally { busyRef.current = false; setBusy(false); }
  }
  function requestClose() { if (!busyRef.current) onCancel(); }
  return <Modal open onClose={requestClose} title="Rename task" size="sm" initialFocusRef={input}
    footer={<>
      {row.userTitle != null && <Button disabled={busy} onClick={() => void save("")}>Reset to automatic title</Button>}
      <Button disabled={busy} onClick={onCancel}>Cancel</Button>
      <Button type="submit" form={formId} variant="primary" disabled={busy}>Save</Button>
    </>}>
    <form id={formId} onKeyDown={e => { if (e.nativeEvent.isComposing) e.stopPropagation(); }} onSubmit={e => { e.preventDefault(); void save(value); }}>
      <Field label="Task name">{(p) => <InputControl {...p} ref={input} value={value} maxLength={160} onChange={e => setValue(e.target.value)} />}</Field>
      {error && <p role="alert">Could not rename task. Please try again.</p>}
    </form>
  </Modal>;
}
