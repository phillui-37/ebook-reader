import { createEffect, type ParentProps } from "solid-js";

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  class?: string;
  id?: string;
  ariaLabel: string;
}

export function ModalDialog(props: ParentProps<ModalDialogProps>) {
  let dialogEl: HTMLDialogElement | undefined;

  createEffect(
    () => props.open,
    (isOpen) => {
      const el = dialogEl;
      if (!el) return;
      if (isOpen) {
        if (!el.open) {
          el.showModal();
        }
      } else if (el.open) {
        el.close();
      }
    },
  );

  return (
    <dialog
      ref={(el) => {
        dialogEl = el;
      }}
      id={props.id}
      class={props.class}
      aria-label={props.ariaLabel}
      onClose={() => {
        if (props.open) {
          props.onClose();
        }
      }}
    >
      {props.children}
    </dialog>
  );
}
