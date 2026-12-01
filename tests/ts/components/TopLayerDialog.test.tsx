/** The top-layer modal the viewer's dialogs (Share, Render, remote files) use. */

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { StrictMode, useState } from "react";
import {
  OverlayRootContext,
  TopLayerDialog,
  TOP_LAYER_DIALOG_CLASS,
} from "@/components/TopLayerDialog";

type DialogProto = HTMLDialogElement & { showModal?: () => void; close?: () => void };
const proto = HTMLDialogElement.prototype as DialogProto;
const originalShowModal = Object.getOwnPropertyDescriptor(proto, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(proto, "close");

function restore(name: "showModal" | "close", desc: PropertyDescriptor | undefined) {
  if (desc) Object.defineProperty(proto, name, desc);
  else delete proto[name];
}

afterEach(() => {
  cleanup();
  restore("showModal", originalShowModal);
  restore("close", originalClose);
});

/** Stub the modal API and record which dialogs are open. */
function stubModal(): Set<Element> {
  const open = new Set<Element>();
  proto.showModal = function (this: HTMLDialogElement) {
    open.add(this);
  };
  proto.close = function (this: HTMLDialogElement) {
    open.delete(this);
  };
  return open;
}

function dialogEl(): HTMLDialogElement {
  return document.querySelector(`dialog.${TOP_LAYER_DIALOG_CLASS}`) as HTMLDialogElement;
}

describe("TopLayerDialog", () => {
  it("opens with showModal() once, and leaves the top layer by removal", () => {
    const open = stubModal();
    const { unmount } = render(
      <TopLayerDialog aria-labelledby="t">
        <span id="t">Title</span>
      </TopLayerDialog>,
    );
    const el = dialogEl();
    expect([...open]).toEqual([el]);
    // It is the dialog for assistive tech, named by the caller's title.
    // (The stub never sets `open`, so jsdom's name lookup cannot see inside.)
    expect(screen.getByRole("dialog", { hidden: true })).toBe(el);
    expect(el.getAttribute("aria-labelledby")).toBe("t");
    unmount();
    // Removed, not close()d: a close event from an unmounted fiber would
    // bubble to a host's own <dialog onClose>.
    expect(open.has(el)).toBe(true);
    expect(el.isConnected).toBe(false);
  });

  it("does not show an already-open dialog again", () => {
    const open = stubModal();
    const shown = vi.fn();
    proto.showModal = function (this: HTMLDialogElement) {
      shown();
      open.add(this);
    };
    const openDesc = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "open");
    Object.defineProperty(HTMLDialogElement.prototype, "open", {
      configurable: true,
      get() {
        return open.has(this);
      },
    });
    try {
      render(
        <StrictMode>
          <TopLayerDialog>x</TopLayerDialog>
        </StrictMode>,
      );
      expect(shown).toHaveBeenCalledTimes(1);
    } finally {
      if (openDesc) Object.defineProperty(HTMLDialogElement.prototype, "open", openDesc);
      else delete (HTMLDialogElement.prototype as { open?: boolean }).open;
    }
  });

  it("keeps cancel and close from reaching a host's own dialog", () => {
    stubModal();
    const hostCancel = vi.fn();
    const hostClose = vi.fn();
    render(
      <dialog open onCancel={hostCancel} onClose={hostClose}>
        <TopLayerDialog>inner</TopLayerDialog>
      </dialog>,
    );
    const inner = dialogEl();
    fireEvent(inner, new Event("cancel", { cancelable: true }));
    fireEvent(inner, new Event("close"));
    expect(hostCancel).not.toHaveBeenCalled();
    expect(hostClose).not.toHaveBeenCalled();
  });

  it("falls back to an in-place open dialog without showModal()", () => {
    delete proto.showModal;
    render(<TopLayerDialog>body</TopLayerDialog>);
    expect(dialogEl().hasAttribute("open")).toBe(true);
    expect(dialogEl().style.zIndex).toBe("1000");
  });

  it("portals into the overlay root when inside a viewer, else into <body>", () => {
    stubModal();
    function Host() {
      const [root, setRoot] = useState<HTMLDivElement | null>(null);
      return (
        <div ref={setRoot} data-testid="root">
          <OverlayRootContext.Provider value={root}>
            {root && <TopLayerDialog>inside</TopLayerDialog>}
          </OverlayRootContext.Provider>
        </div>
      );
    }
    render(<Host />);
    expect(dialogEl().parentElement).toBe(screen.getByTestId("root"));
    cleanup();
    render(<TopLayerDialog>outside</TopLayerDialog>);
    expect(dialogEl().parentElement).toBe(document.body);
  });

  it("clears the UA ::backdrop once and leaves Escape to its owner", () => {
    stubModal();
    render(
      <>
        <TopLayerDialog>a</TopLayerDialog>
        <TopLayerDialog>b</TopLayerDialog>
      </>,
    );
    const styles = document.querySelectorAll("#megane-top-layer-dialog-style");
    expect(styles).toHaveLength(1);
    expect(styles[0].textContent).toContain("::backdrop");
    const cancel = new Event("cancel", { cancelable: true });
    fireEvent(document.querySelectorAll("dialog")[0], cancel);
    expect(cancel.defaultPrevented).toBe(true);
  });
});
