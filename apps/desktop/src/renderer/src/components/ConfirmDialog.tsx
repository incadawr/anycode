/**
 * fully controlled presentational confirm dialog built on the kit `Modal`
 * (`sm`), `Button` and tokens. The caller owns the pending request state; this
 * component only renders and reports Confirm/Cancel. Cancel is the initially
 * focused button (fail-closed, the same posture as GitConfirmDialog/
 * PermissionModal), Confirm alone runs the destructive action, and the same
 * intent-not-DOM discipline applies: Modal's Escape and backdrop close report
 * Cancel — visibility stays the caller's state.
 */
import { useEffect, useRef } from "react";
import { Button, Modal } from "../ui/index.js";
import { useOverlayFlag } from "../preview/overlay-flag.js";

export interface ConfirmDialogRequest {
  title: string;
  body: string;
  confirmLabel: string;
  /**
   * The declining button's label — "Cancel" unless the question has a better
   * name for declining (e.g. "Wait" when the action is merely postponed, not
   * abandoned). Optional so existing callers stay byte-identical.
   */
  cancelLabel?: string;
}

export interface ConfirmDialogProps {
  request: ConfirmDialogRequest | null;
  onConfirm(): void;
  onCancel(): void;
}

/**
 * Native "cancel" (Esc) handler: prevent the browser's own close so the
 * caller's request state (not the DOM) stays the single source of truth for
 * visibility, then report Cancel.
 *
 * Kept for hand-rolled overlays outside the kit (ImageViewer); `Modal`
 * provides the same semantics for this dialog.
 */
export function runDialogCancel(event: { preventDefault(): void }, onCancel: () => void): void {
  event.preventDefault();
  onCancel();
}

/**
 * True only when the click's target IS the dialog element itself (the
 * backdrop), never for clicks that bubbled up from dialog children.
 */
export function isBackdropClick(dialog: unknown, target: unknown): boolean {
  return dialog !== null && dialog !== undefined && dialog === target;
}

export function ConfirmDialog({ request, onConfirm, onCancel }: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // D8 overlay wiring: the preview WebContentsView must hide while a
  // confirm dialog is up.
  useOverlayFlag(request !== null);

  // A new pending request arms Cancel, never Confirm. Modal keeps an open
  // dialog's focus where it is, so re-arm explicitly when the request changes.
  useEffect(() => {
    if (request) {
      cancelRef.current?.focus();
    }
  }, [request]);

  if (!request) {
    return null;
  }

  return (
    <Modal
      open
      onClose={onCancel}
      title={request.title}
      size="sm"
      initialFocusRef={cancelRef}
      closeOnScrimClick
      footer={
        <>
          <Button ref={cancelRef} onClick={onCancel}>
            {request.cancelLabel ?? "Cancel"}
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            {request.confirmLabel}
          </Button>
        </>
      }
    >
      {request.body}
    </Modal>
  );
}
