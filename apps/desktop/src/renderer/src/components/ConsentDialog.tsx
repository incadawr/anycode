/**
 * Weak-storage consent dialog (ruling reviews/slice-2.2-forks-ruling.md §1,
 * design/slice-2.2-cut.md §4): shown when a `secret-set` is refused with
 * `weak_storage_needs_consent` — no OS-encrypted vault is available on this
 * machine (Linux without a real secret-service/keyring backend, or a
 * headless box where `isEncryptionAvailable()===false`). Honest about what
 * accepting means (the key is written obfuscated or plain-text to
 * `~/.anycode/secrets.json` at 0600 — design §1.1) and about the
 * alternative (the `ANYCODE_API_KEY` env var, which always wins over the
 * vault).
 *
 * Fully controlled, rendered with the kit `Modal` (`md`): visibility is
 * driven entirely by `open`, Esc and the header close are treated as an
 * explicit decline (fail-closed — an unconfirmed Esc must never leave a
 * secret half-written), a backdrop click does nothing, and the caller
 * (SettingsScreen, backed by settings-store's `pendingConsent`) owns the
 * actual accept/decline logic — persisting
 * `security.allowWeakSecretStorage` and retrying the `secret-set` happen in
 * settings-store.ts's `acceptWeakStorageConsent`, not here.
 */
import { useRef } from "react";
import { Button, Modal } from "../ui/index.js";
import { useOverlayFlag } from "../preview/overlay-flag.js";

export interface ConsentDialogProps {
  /** Show the dialog — mirrors settings-store's `pendingConsent !== null`. */
  open: boolean;
  busy?: boolean;
  /** "Store anyway" — the caller persists the consent flag and retries the parked secret-set. */
  onAccept(): void;
  /** Cancel / Esc / close — the caller discards the parked secret without ever retrying the write. */
  onDecline(): void;
}

export function ConsentDialog({ open, busy = false, onAccept, onDecline }: ConsentDialogProps) {
  const declineRef = useRef<HTMLButtonElement>(null);
  // D8 overlay wiring: the preview WebContentsView must hide while this
  // secret-storage consent modal is up.
  useOverlayFlag(open);

  // R17 a11y: Modal captures the pre-open focus and restores it on close
  // (the old hand-rolled capture/restore existed because the <dialog> was
  // unmounted before its own close() could run; the kit owns that lifetime).
  // While a retry is in flight, Esc/close must not answer the question either.
  function requestDecline(): void {
    if (!busy) onDecline();
  }

  if (!open) {
    return null;
  }

  return (
    <Modal
      open
      onClose={requestDecline}
      title="Store your API key without a keychain?"
      size="md"
      className="consent-dialog"
      initialFocusRef={declineRef}
      closeOnScrimClick={false}
      footer={
        <>
          <Button ref={declineRef} className="consent-decline-button" disabled={busy} onClick={onDecline}>
            Cancel
          </Button>
          <Button className="consent-accept-button" variant="primary" disabled={busy} onClick={onAccept}>
            {busy ? "Saving…" : "Store anyway"}
          </Button>
        </>
      }
    >
      <p>
        This system has no OS-encrypted secret storage available right now — common on Linux
        without a running secret-service/keyring, or in a headless environment.
      </p>
      <p>
        If you continue, your API key will be written to <code>~/.anycode/secrets.json</code>{" "}
        <strong>obfuscated or in plain text</strong> (file permissions restricted to your user,
        0600) — not protected by an OS keychain.
      </p>
      <p>
        Alternative: set the <code>ANYCODE_API_KEY</code> environment variable instead. It
        always takes priority over the vault, and this app never writes it to disk.
      </p>
    </Modal>
  );
}
