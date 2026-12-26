import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";

type Props = {
  value: string;
  onChange: (v: string) => void;
  options: string[];
  groups?: Record<string, string>;
  placeholder?: string;
  /** id of the trigger button, so a <label htmlFor> can point at it */
  id?: string;
  /** id of the visible caption; the trigger is then named "<caption> <value>" */
  labelledBy?: string;
};

export default function Combobox({ value, onChange, options, groups, placeholder, id, labelledBy }: Props) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const activeOption = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return options.filter(o => !s || o.toLowerCase().includes(s));
  }, [q, options]);

  const close = (restoreFocus = false) => {
    setOpen(false);
    setQ("");
    setHi(0);
    if (restoreFocus) trigger.current?.focus();
  };
  const pick = (v: string) => { onChange(v); close(true); };

  const grouped = useMemo(() => {
    if (!groups) return [{ label: "", items: filtered }];
    const map: Record<string, string[]> = {};
    filtered.forEach(o => {
      const g = groups[o] || "Other";
      (map[g] = map[g] || []).push(o);
    });
    return Object.entries(map).map(([label, items]) => ({ label, items }));
  }, [filtered, groups]);

  const visible = grouped.flatMap(group => group.items);
  const active = Math.max(0, Math.min(hi, visible.length - 1));
  const highlighted = visible[active];
  useLayoutEffect(() => {
    if (open) activeOption.current?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, highlighted]);

  return (
    <div className="cb" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) close();
    }}>
      <button
        type="button"
        className="cb-trigger"
        id={id}
        ref={trigger}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        aria-labelledby={labelledBy && id ? `${labelledBy} ${id}-value` : undefined}
        onMouseDown={event => { if (open) event.preventDefault(); }}
        onClick={() => open ? close(true) : setOpen(true)}
        onKeyDown={event => {
          if (event.key === "Escape" && open) close(true);
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span id={id ? `${id}-value` : undefined}>{value || placeholder || "Select"}</span>
        <span className="cb-caret" aria-hidden="true" />
      </button>
      {open && (
        <div className="cb-pop">
          <input
            className="cb-search"
            role="combobox"
            aria-labelledby={labelledBy}
            aria-label={labelledBy ? undefined : placeholder ?? "Search"}
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={highlighted ? `${listId}-${active}` : undefined}
            autoComplete="off"
            autoFocus
            placeholder="Search"
            value={q}
            onChange={e => { setQ(e.target.value); setHi(0); }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (visible.length) setHi(e.key === "ArrowDown" ? Math.min(active + 1, visible.length - 1) : Math.max(active - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (highlighted) pick(highlighted);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                close(true);
              }
            }}
          />
          <div className="cb-list" id={listId} role="listbox" aria-labelledby={labelledBy}
            aria-label={labelledBy ? undefined : placeholder ?? "Options"}
            onMouseDown={event => event.preventDefault()}>
            {grouped.map(g => (
              <div key={g.label}>
                {g.label && <div className="cb-group">{g.label}</div>}
                {g.items.map(o => {
                  const idx = visible.indexOf(o);
                  return (
                    <div
                      key={o}
                      role="option"
                      aria-selected={o === value}
                      id={`${listId}-${idx}`}
                      ref={idx === active ? activeOption : undefined}
                      className={"cb-item" + (o === value ? " sel" : "") + (idx === active ? " hi" : "")}
                      onMouseMove={() => setHi(idx)}
                      onClick={() => pick(o)}
                    >{o}</div>
                  );
                })}
              </div>
            ))}
          </div>
          {!visible.length && <div className="cb-empty" role="status">No matches</div>}
        </div>
      )}
    </div>
  );
}
