/**
 * A modal shown in the browser's top layer, for dialogs that must stay on top
 * of whatever page embeds the viewer.
 *
 * The dialog is a native `<dialog>` opened with `showModal()`: it paints above
 * every z-index of the host page (a host modal at z 1300 included) and ignores
 * its ancestors' overflow and transforms. It is portalled into the viewer's
 * root (see {@link OverlayRootContext}) rather than `<body>`, so a host that
 * shows the viewer inside its own native modal `<dialog>` keeps it in that
 * dialog's subtree; a `<body>` portal would be inert there. Outside a viewer
 * it falls back to `<body>`.
 *
 * The `<dialog>` itself is a transparent, full-window box: callers keep
 * drawing their own backdrop and panel inside it. Escape stays with
 * `useDismiss` (which marks the key handled), so the native `cancel` is
 * suppressed and the open state is owned by React alone; neither `cancel`
 * nor `close` escapes to a host's own dialog. Without
 * `showModal()` (old browsers, jsdom) the dialog is opened in place and the
 * caller's fixed backdrop works as it did before.
 */

import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The element dialogs portal into: the enclosing `MeganeViewer`'s root. */
export const OverlayRootContext = createContext<HTMLElement | null>(null);

const STYLE_ID = "megane-top-layer-dialog-style";
export const TOP_LAYER_DIALOG_CLASS = "megane-top-layer-dialog";

/** The UA dims `::backdrop`; callers draw their own, so it is cleared once. */
function ensureBackdropStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `.${TOP_LAYER_DIALOG_CLASS}::backdrop { background: transparent; }`;
  doc.head.appendChild(style);
}

const dialogStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  width: "100%",
  height: "100%",
  maxWidth: "none",
  maxHeight: "none",
  margin: 0,
  padding: 0,
  border: "none",
  background: "transparent",
  overflow: "visible",
  color: "inherit",
  font: "inherit",
  // Only matters on the in-place fallback, matching the old portal's level.
  zIndex: 1000,
};

export interface TopLayerDialogProps {
  children: ReactNode;
  /** Id of the element naming the dialog (its title). */
  "aria-labelledby"?: string;
}

/**
 * The native `<dialog>` is the dialog for assistive tech (`showModal()` makes
 * it modal), so the panel inside must not carry `role="dialog"` again.
 */
export function TopLayerDialog({ children, "aria-labelledby": labelledBy }: TopLayerDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const root = useContext(OverlayRootContext);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    ensureBackdropStyle(el.ownerDocument);
    if (typeof el.showModal !== "function") {
      el.setAttribute("open", "");
      return;
    }
    // StrictMode runs this twice on one element. There is no cleanup: React
    // removing the element takes it out of the top layer without a `close`
    // event, while calling close() here would dispatch one from an unmounted
    // fiber, and React would bubble it to the host's own <dialog onClose>.
    if (!el.open) el.showModal();
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      className={TOP_LAYER_DIALOG_CLASS}
      aria-labelledby={labelledBy}
      style={dialogStyle}
      // A host rendering the viewer inside its own React <dialog> must never
      // see these: React bubbles them up the component tree, and its
      // onCancel / onClose would close the host's dialog.
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onClose={(e) => e.stopPropagation()}
    >
      {children}
    </dialog>,
    root ?? document.body,
  );
}
