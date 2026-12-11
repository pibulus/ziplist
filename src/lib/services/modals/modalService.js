import { browser } from "$app/environment";
import { setDialogOpen } from "../infrastructure/toastStore.js";

// ── Chassis note (2026-07-20 ModalShell rollout) ─────────────────────────
// This service + the app.css `dialog.modal` system IS ZipList's equivalent
// of the softstack-charms ModalShell: one central place already owns the
// scroll-lock (position:fixed, scroll-restoring — stronger than an overflow
// lock), the exit animation orchestration (zl-modal-closing), one-modal-at-
// a-time switching, and a force-unlock safety net; Escape + focus containment
// come free from native <dialog>/showModal() top-layer semantics, which the
// div-based shell cannot provide. All five modals ride this one system with
// zero per-modal machinery, so vendoring the shell here would ADD a second
// parallel modal system — the exact drift disease the shell exists to kill.
// Deliberately not migrated. If this system ever grows per-modal copies,
// revisit softstack-charms/src/modal/ before hand-rolling anything.
// ─────────────────────────────────────────────────────────────────────────

// Keep in sync with the zl-modal-pop-out duration in app.css.
// Must match the zl-modal-pop-out duration in app.css (150ms). This is how
// long we wait before dialog.close() removes the element from the top layer.
const MODAL_CLOSE_DURATION = 150;

export class ModalService {
  constructor() {
    this.modalOpen = false;
    this.scrollPosition = 0;
    this.activeModal = null;
    this.isClosing = false;
    this.closeTimer = null;
    this.switchCloseInFlight = false;
    this.vvResizeHandler = null;
    this.vvScrollHandler = null;
    this.lastVvHeight = null;
    this.focusHandler = null;
    this.focusScrollTimer = null;

    // Safety net: if ANY dialog closes and none remain open, restore page.
    // The per-open close listener can be orphaned (e.g. the dialog node is
    // replaced under us). `close` doesn't bubble, so listen in capture.
    if (browser) {
      document.addEventListener(
        "close",
        () => {
          if (this.isClosing) return; // closeModal() restores on its own timer
          if (!document.querySelector("dialog[open]")) {
            this.restorePage();
          } else {
            // A dialog closed while ANOTHER is open: a modal→modal switch.
            this.switchCloseInFlight = true;
            window.setTimeout(() => {
              this.switchCloseInFlight = false;
            }, 0);
          }
        },
        true,
      );
    }
  }

  openModal(modalId) {
    if (!browser) return;

    const modal = document.getElementById(modalId);
    if (!modal) return;

    if (this.modalOpen && this.activeModal === modal && modal.open) {
      if (this.closeTimer) {
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
      }
      this.isClosing = false;
      modal.classList.remove("zl-modal-closing");
      return modal;
    }

    if (this.modalOpen && this.activeModal && this.activeModal !== modal) {
      this.closeModal();
    }

    // Clear any leftover closing state so the pop-in can run cleanly.
    modal.classList.remove("zl-modal-closing");

    this.scrollPosition = window.scrollY;
    this.modalOpen = true;
    this.activeModal = modal;

    // Scrollbar space is reserved permanently via `scrollbar-gutter: stable`
    // in app.css, so hiding overflow here no longer reflows the page or shifts
    // vertical register. No body position:fixed or scrollY resets needed.
    document.documentElement.style.overflow = "hidden";
    document.body?.classList.add("zl-modal-open");
    this.bindVisualViewport();

    // Show the modal
    if (typeof modal.showModal === "function" && !modal.open) {
      modal.showModal();
    }
    setDialogOpen(true);

    return modal;
  }

  scrollFocusedInputIntoView(target = null) {
    if (!browser) return;
    const active = target || document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    if (!active.matches("input, textarea, select")) return;
    const dialog = active.closest("dialog.modal[open]");
    if (!dialog) return;

    const scroller =
      active.closest(".zl-modal-scroll-area") || active.closest(".modal-box");
    if (!scroller) return;

    const anchor = active.closest("form") || active;
    const scrollerRect = scroller.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const inputRect = active.getBoundingClientRect();
    const margin = 12;

    if (
      anchorRect.bottom > scrollerRect.bottom - margin ||
      inputRect.top < scrollerRect.top + margin
    ) {
      const targetTop =
        scroller.scrollTop +
        (anchorRect.top - scrollerRect.top) -
        Math.max(margin, (scrollerRect.height - anchorRect.height) / 2);
      scroller.scrollTo({
        top: Math.max(0, targetTop),
        behavior: "auto",
      });
    }
  }

  bindVisualViewport() {
    if (!browser || this.vvResizeHandler) return;
    const vv = window.visualViewport;
    const syncVars = () => {
      if (!vv) return;
      document.documentElement.style.setProperty(
        "--zl-vvh",
        `${Math.round(vv.height)}px`,
      );
      document.documentElement.style.setProperty(
        "--zl-vv-top",
        `${Math.round(vv.offsetTop)}px`,
      );
    };
    const handleResize = () => {
      const prevHeight = this.lastVvHeight;
      syncVars();
      if (vv) {
        this.lastVvHeight = vv.height;
        // Only nudge the active input when the viewport shrank (keyboard opened),
        // never on manual user scrolls inside the modal.
        if (prevHeight !== null && vv.height < prevHeight - 40) {
          this.scrollFocusedInputIntoView();
        }
      }
    };
    this.lastVvHeight = vv ? vv.height : null;
    syncVars();
    this.vvResizeHandler = handleResize;
    this.vvScrollHandler = syncVars;
    if (vv) {
      vv.addEventListener("resize", handleResize);
      vv.addEventListener("scroll", syncVars);
    }
    this.focusHandler = (event) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        !target.matches("input, textarea, select") ||
        !target.closest("dialog.modal[open]")
      ) {
        return;
      }
      this.clearFocusScrollTimers();
      // iOS Safari animates the keyboard over ~250ms; settle once after focus.
      this.focusScrollTimer = window.setTimeout(() => {
        this.focusScrollTimer = null;
        this.scrollFocusedInputIntoView(target);
      }, 260);
    };
    document.addEventListener("focusin", this.focusHandler, true);
  }

  clearFocusScrollTimers() {
    if (this.focusScrollTimer) {
      clearTimeout(this.focusScrollTimer);
      this.focusScrollTimer = null;
    }
  }

  unbindVisualViewport() {
    if (!browser) return;
    this.clearFocusScrollTimers();
    if (window.visualViewport) {
      if (this.vvResizeHandler) {
        window.visualViewport.removeEventListener(
          "resize",
          this.vvResizeHandler,
        );
      }
      if (this.vvScrollHandler) {
        window.visualViewport.removeEventListener(
          "scroll",
          this.vvScrollHandler,
        );
      }
    }
    if (this.focusHandler) {
      document.removeEventListener("focusin", this.focusHandler, true);
    }
    this.vvResizeHandler = null;
    this.vvScrollHandler = null;
    this.lastVvHeight = null;
    this.focusHandler = null;
    document.documentElement.style.removeProperty("--zl-vvh");
    document.documentElement.style.removeProperty("--zl-vv-top");
  }

  closeModal() {
    if (!browser || this.isClosing || this.switchCloseInFlight) return;

    const openDialogs = Array.from(document.querySelectorAll("dialog[open]"));
    if (!this.modalOpen && openDialogs.length === 0) return;

    this.isClosing = true;

    // Add the closing class so the pop-out animation runs, then
    // close (and unlock scroll) after it finishes.
    openDialogs.forEach((dialog) => dialog.classList.add("zl-modal-closing"));

    const reduceMotion = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const closeDelay = reduceMotion ? 0 : MODAL_CLOSE_DURATION;

    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = null;

      openDialogs.forEach((dialog) => {
        if (dialog && typeof dialog.close === "function" && dialog.open) {
          dialog.close();
        }
        // Deliberately KEEP .zl-modal-closing here. DaisyUI's .modal fades
        // out via a ~200ms opacity transition after close(); stripping the
        // class now snaps .modal-box back to full opacity mid-fade.
        // openModal() (and cleanup()) already clear the class before the next showModal().
      });

      // A modal→modal switch may have opened a new dialog while this close
      // was animating — if so, the lock still belongs to it. Only release
      // when nothing is left open.
      if (!document.querySelector("dialog[open]")) {
        this.restorePage();
      }
      this.isClosing = false;
    }, closeDelay);
  }

  cleanup() {
    if (!browser) return;

    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    this.isClosing = false;

    document.querySelectorAll("dialog[open]").forEach((dialog) => {
      dialog.classList.remove("zl-modal-closing");
      if (dialog && typeof dialog.close === "function") {
        dialog.close();
      }
    });

    this.restorePage();
  }

  restorePage() {
    if (!browser) return;

    this.unbindVisualViewport();
    document.documentElement.style.overflow = "";
    document.body?.classList.remove("zl-modal-open");
    this.modalOpen = false;
    this.activeModal = null;
    setDialogOpen(false);
  }

  unlockScroll() {
    this.restorePage();
  }

  isModalOpen() {
    return this.modalOpen;
  }
}

export const modalService = new ModalService();
