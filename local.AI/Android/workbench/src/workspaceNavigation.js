import {useEffect, useRef} from "react";

function requestDialogClose(dialog) {
  if (typeof dialog.requestClose === "function") dialog.requestClose();
  else if (dialog.dispatchEvent(new Event("cancel", {cancelable: true}))) dialog.close();
}

// Keep the top-layer dialog, its layout, and the background scroll lock alive
// until the fade finishes. Native close() drops [open] immediately.
export function closeSheet(dialog) {
  if (!dialog?.open || dialog.classList.contains("is-closing")) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    dialog.close();
    return;
  }
  dialog.classList.add("is-closing");
  function finish() {
    dialog.removeEventListener("transitionend", ended);
    window.clearTimeout(fallback);
    if (dialog.open) dialog.close();
    dialog.classList.remove("is-closing");
  }
  function ended(event) {
    if (event.target === dialog && !event.pseudoElement && event.propertyName === "opacity") finish();
  }
  const fallback = window.setTimeout(finish, 210);
  dialog.addEventListener("transitionend", ended);
}

export function cancelSheet(event) {
  if (event.currentTarget !== event.target) return;
  event.preventDefault();
  closeSheet(event.currentTarget);
}

export function useDialogLightDismiss(dialog) {
  const backdropPointer = useRef(null);

  function outside(event) {
    if (event.target !== dialog.current) return false;
    const {left, top, right, bottom} = dialog.current.getBoundingClientRect();
    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
  }

  return {
    onPointerDown(event) {
      backdropPointer.current = event.isPrimary && event.button === 0 && outside(event)
        ? {x: event.clientX, y: event.clientY}
        : null;
    },
    onPointerCancel() { backdropPointer.current = null; },
    onClick(event) {
      const pointer = backdropPointer.current;
      backdropPointer.current = null;
      if (!pointer || !event.detail || !outside(event)
        || Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 12) return;
      event.preventDefault();
      requestDialogClose(dialog.current);
    },
  };
}

export function useWorkspaceBack(onBack) {
  const callback = useRef(onBack);
  callback.current = onBack;

  useEffect(() => {
    const stack = [...document.querySelectorAll("dialog[open]")];
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let preview;

    function recordDialogs(records) {
      for (const {target, oldValue} of records) {
        if (target.localName !== "dialog") continue;
        const index = stack.indexOf(target);
        if (index >= 0) stack.splice(index, 1);
        if (oldValue === null) stack.push(target);
      }
    }

    const observer = new MutationObserver(recordDialogs);
    observer.observe(document.body, {
      subtree: true, attributes: true, attributeFilter: ["open"], attributeOldValue: true,
    });

    function topDialog() {
      recordDialogs(observer.takeRecords());
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        if (!stack[index].isConnected || !stack[index].open) stack.splice(index, 1);
      }
      return stack[stack.length - 1] ?? document.activeElement?.closest("dialog[open]")
        ?? [...document.querySelectorAll("dialog[open]")].pop();
    }

    function resetPreview() {
      if (!preview) return;
      delete preview.dataset.androidBackPreview;
      preview.style.removeProperty("--android-back-x");
      preview.style.removeProperty("--android-back-scale");
      preview = undefined;
    }

    function updatePreview(event) {
      if (!event.detail || reducedMotion.matches || document.querySelector("dialog[open]")) {
        resetPreview();
        return;
      }
      const target = document.querySelector("[data-android-back-target]");
      if (preview !== target) resetPreview();
      preview = target;
      if (!preview) return;
      const {progress, rightEdge} = event.detail;
      preview.style.setProperty("--android-back-x", `${(rightEdge ? -20 : 20) * progress}px`);
      preview.style.setProperty("--android-back-scale", 1 - .04 * progress);
      preview.dataset.androidBackPreview = "";
    }

    const desktop = import.meta.env && import.meta.env.VITE_LOCALAI_DESKTOP === "1";
    function dismiss(dialog) {
      if (desktop && dialog.classList.contains("lai-preview")) {
        dialog.dispatchEvent(new Event("localai:preview-back"));
      } else requestDialogClose(dialog);
    }

    function back(event) {
      resetPreview();
      const dialog = topDialog();
      if (dialog) {
        event.preventDefault();
        dismiss(dialog);
      } else if (callback.current()) event.preventDefault();
    }

    // Native Esc cancellation is inconsistent across desktop WebViews. Use
    // the actual top-layer order even if removing a toolbar button lost focus.
    function escape(event) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          event.key !== "Escape" && event.key !== "Esc" && event.code !== "Escape" && event.keyCode !== 27) return;
      const dialog = topDialog();
      if (!dialog || document.fullscreenElement || document.webkitFullscreenElement ||
          event.target.closest?.("select, video, [role=combobox][aria-expanded=true]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || dialog.classList.contains("is-closing")) return;
      dismiss(dialog);
    }
    if (desktop) window.addEventListener("keydown", escape, true);
    window.addEventListener("localai:back", back);
    window.addEventListener("localai:back-progress", updatePreview);
    return () => {
      if (desktop) window.removeEventListener("keydown", escape, true);
      observer.disconnect();
      resetPreview();
      window.removeEventListener("localai:back", back);
      window.removeEventListener("localai:back-progress", updatePreview);
    };
  }, []);
}
