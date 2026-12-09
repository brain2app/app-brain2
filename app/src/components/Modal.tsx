import { type ReactNode, useEffect, useRef } from "react";
import { Icon } from "./Icon";

/** Open modals, innermost last: Escape closes only the top one (e.g. a dialog opened from Settings). */
const stack: object[] = [];

export function Modal({ title, onClose, children, className, footer }: {
  title?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  footer?: ReactNode;
}) {
  const self = useRef({});
  useEffect(() => {
    const me = self.current;
    stack.push(me);
    return () => {
      const i = stack.lastIndexOf(me);
      if (i >= 0) stack.splice(i, 1);
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Floating pickers/menus above the modal handle Escape themselves.
      // defaultPrevented: the dialog above already took this Escape (React may unmount it before our listener runs).
      if (e.key === "Escape" && !e.defaultPrevented && stack[stack.length - 1] === self.current && !document.querySelector(".icon-picker-pop, .menu")) {
        e.stopPropagation();
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true">
        {title !== undefined && (
          <div className="modal-header">
            <div className="modal-title">{title}</div>
            <button className="icon-button" onClick={onClose} aria-label="Close">
              <Icon name="close" size={20} />
            </button>
          </div>
        )}
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
