import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import RussiaMap, { type MapMode } from "./RussiaMap";
import { useRussiaMap } from "@/hooks/useRussiaMap";
import { FD_COLORS, type RussianRegion } from "@/data/russia_regions";
import { noRegionScore, regionBands } from "./regionScale";
import RegionEsgCard from "./RegionEsgCard";
import { enrichRegions, cardPropsOf } from "./enrichRegions";

type FD = RussianRegion["district"];
const ALL_FD: FD[] = ["ЦФО", "СЗФО", "ЮФО", "СКФО", "ПФО", "УФО", "СФО", "ДФО"];

const searchKey = (label: string) => label.trim().toLowerCase().replaceAll("ё", "е");

function focusCompactCard(card: HTMLElement | null) {
  if (!card || !window.matchMedia?.("(max-width: 850px), (max-height: 570px)").matches) return;
  card.focus({ preventScroll: true });
  card.scrollIntoView?.({ block: "start" });
}

const btnBase = {
  background: "transparent",
  border: "1px solid #2a2e33",
  color: "#cfcfcf",
  borderRadius: 6,
  padding: "4px 10px",
  cursor: "pointer",
  fontSize: 12,
} as const;

export default function RussiaMapModal({
  open,
  onClose,
  initialCode,
  initialMode = "population",
  onSelection,
  returnFocus,
}: {
  open: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
  onClose: () => void;
  initialCode?: string;
  initialMode?: MapMode;
  onSelection?: (code: string | null, mode: MapMode) => void;
}) {
  const [activeFD, setActiveFD] = useState<Set<FD>>(new Set(ALL_FD));
  const modal = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLElement>(null);
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<MapMode>(initialMode);
  const [selectedCode, setSelectedCode] = useState<string | null>(initialCode ?? null);
  const pendingCard = useRef<string | null>(null);
  function select(code: string | null) {
    pendingCard.current = code;
    if (code && card.current?.dataset.region === code) {
      focusCompactCard(card.current);
      pendingCard.current = null;
    }
    setSelectedCode(code);
    onSelection?.(code, mode);
  }

  // Commit focus with the requested card. A deferred frame can steal
  // focus back from a new search, particularly in mobile WebKit.
  useLayoutEffect(() => {
    if (pendingCard.current && card.current?.dataset.region === pendingCard.current) {
      focusCompactCard(card.current);
    }
    pendingCard.current = null;
  }, [selectedCode]);

  const { data: apiRegions, loading, offline, error, timedOut, demo, retry } = useRussiaMap(open);
  const notice = offline ? "Нет связи. Показатели ESG загрузятся после подключения."
    : loading ? "Загрузка показателей ESG…"
    : demo ? "Нет региональных данных ESG. Демонстрационные баллы скрыты."
    : timedOut ? "Время ожидания показателей ESG истекло. Доступна справочная карта."
    : error ? "Не удалось проверить показатели ESG. Доступна справочная карта."
    : null;
  const enrichedRegions = useMemo(() => enrichRegions(apiRegions), [apiRegions]);

  // Match before filtering districts: disabling Siberia must not turn
  // an exact search for Омск into a selection of Костромская область.
  const matches = useMemo(() => {
    const query = searchKey(search);
    const exact = query && enrichedRegions.some(r =>
      searchKey(r.name) === query || searchKey(r.capital) === query);
    return enrichedRegions.filter(r => activeFD.has(r.district) && [r.name, r.capital].some(label =>
      exact ? searchKey(label) === query : searchKey(label).includes(query)));
  }, [activeFD, enrichedRegions, search]);
  const selected = matches.find(r => r.code === selectedCode);

  useEffect(() => {
    if (!open) return;
    // Pointer activation in WebKit need not focus the button that opened us.
    const previous = returnFocus?.current ?? document.activeElement;
    const overflow = document.body.style.overflow;
    searchInput.current?.focus({ preventScroll: true });
    const k = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape" && !e.repeat) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab" || !modal.current) return;
      const stops = Array.from(modal.current.querySelectorAll<HTMLElement>("input,button:not(:disabled),a[href],[tabindex]"))
        .filter(el => el.tabIndex >= 0 && el.getClientRects().length > 0);
      // A closed card or a disappearing retry button can leave focus on body.
      const active = document.activeElement;
      if (!modal.current.contains(active) || active === (e.shiftKey ? stops[0] : stops.at(-1))) {
        e.preventDefault();
        (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
      }
    };
    document.addEventListener("keydown", k);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", k);
      document.body.style.overflow = overflow;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true});
    };
  }, [open, onClose, returnFocus]);

  const toggleFD = (fd: FD) => {
    setActiveFD(prev => {
      const next = new Set(prev);
      if (next.has(fd)) next.delete(fd);
      else next.add(fd);
      return next;
    });
  };

  if (!open) return null;

  return (
    <div
      className="ru-dialog"
      ref={modal}
      role="dialog"
      aria-label="Карта России"
      aria-modal="true"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        background: "rgba(0,0,0,.72)",
        backdropFilter: "blur(4px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div
        className="ru-shell"
        onClick={e => e.stopPropagation()}
        style={{
          width: "min(1400px,96vw)",
          height: "min(860px,92vh)",
          background: "#0b0d0f",
          border: "1px solid #1f2225",
          borderRadius: 12,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <header
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            padding: "12px 20px",
            borderBottom: "1px solid #1f2225",
          }}
        >
          <div>
            <div style={{ fontSize: 16, fontWeight: 600, color: "var(--text)" }}>
              Карта России
            </div>
            <div style={{ fontSize: 12, opacity: 0.6, color: "#cfcfcf" }}>
              <span aria-live="polite">{matches.length ? "Показано " + matches.length + " из " + enrichedRegions.length : "Нет совпадений"}</span>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              ref={searchInput}
              aria-label="Поиск региона или столицы"
              placeholder="Поиск региона или столицы"
              value={search}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && matches.length === 1) select(matches[0].code);
              }}
              onChange={e => setSearch(e.target.value)}
              style={{
                background: "#0f1214",
                border: "1px solid #2a2e33",
                color: "var(--text)",
                borderRadius: 6,
                padding: "6px 10px",
                fontSize: 12,
                width: 240,
              }}
            />
            <div style={{ display: "flex", border: "1px solid #2a2e33", borderRadius: 6, overflow: "hidden" }}>
              {(["population", "esg"] as MapMode[]).map(m => (
                <button
                  key={m}
                  aria-pressed={mode === m}
                  onClick={() => {
                    setMode(m);
                    if (selected) onSelection?.(selected.code, m);
                  }}
                  style={{
                    ...btnBase,
                    border: "none",
                    borderRadius: 0,
                    background: mode === m ? "#1a1d20" : "transparent",
                    color: mode === m ? "var(--text)" : "#8a8f96",
                  }}
                >
                  {m === "population" ? "Население" : "ESG"}
                </button>
              ))}
            </div>
            <button aria-label="Закрыть карту" onClick={onClose} style={btnBase}>Esc</button>
          </div>
        </header>

        <div
          style={{
            display: "flex",
            gap: 10,
            flexWrap: "wrap",
            padding: "8px 20px",
            borderBottom: "1px solid #1f2225",
          }}
        >
          {ALL_FD.map(fd => {
            const active = activeFD.has(fd);
            return (
              <button
                key={fd}
                aria-pressed={active}
                onClick={() => toggleFD(fd)}
                style={{
                  ...btnBase,
                  opacity: active ? 1 : 0.4,
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <span
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: "50%",
                    background: FD_COLORS[fd],
                    border: "1px solid #fff",
                  }}
                />
                {fd}
              </button>
            );
          })}
        </div>

        {matches.length === 0 && (
          <div className="ru-availability">
            <span>{activeFD.size === 0 ? "Все округа отключены." : "Проверьте название и выбранные округа."}</span>
            <button type="button" style={btnBase} onClick={() => {
              setActiveFD(new Set(ALL_FD));
              setSearch("");
              select(null);
              searchInput.current?.focus();
            }}>Сбросить фильтры</button>
          </div>
        )}
        {mode === "esg" && (!notice || loading) && matches.length > 0 && (
          <div className="ru-scale" role="group" aria-label="Шкала ESG">
            {!notice && <span>С баллом {matches.filter(r => r.esgScore != null).length} из {matches.length}</span>}
            <div className="ru-bands">
              {regionBands.map(({ start, color }, i) => (
                <span key={start} style={{
                  width: ((regionBands[i + 1]?.start ?? 100) - start) + "%",
                  borderColor: color,
                }}>{start}</span>
              ))}
              <span>100</span>
            </div>
            <span><i style={{ backgroundColor: noRegionScore }} />Нет балла</span>
          </div>
        )}
        {notice && <div className="ru-availability">
          <span role="status">{notice}</span>
          {!offline && !loading && <button type="button" onClick={retry} style={btnBase}>Повторить загрузку ESG</button>}
        </div>}

        <div className="ru-canvas">
          <div style={{ flex: 1, minWidth: 0 }}>
            <RussiaMap
              height="100%"
              mode={mode}
              onSelect={(r) => select(r.code)}
              visible={matches}
              selectedCode={selected?.code}
            />
          </div>
          {selected && (
            <aside ref={card} data-region={selected.code} aria-label={selected.name} tabIndex={-1}
              style={{
                width: 320,
                borderLeft: "1px solid #1f2225",
                padding: 20,
                color: "var(--text)",
                fontSize: 13,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <div style={{ fontSize: 15, fontWeight: 600 }}>{selected.name}</div>
                <button aria-label="Закрыть карточку региона" onClick={() => {
                  select(null);
                  searchInput.current?.focus();
                }} style={btnBase}>×</button>
              </div>
              <div style={{ opacity: 0.7, marginBottom: 12 }}>Столица: {selected.capital}</div>
              <Row k="Код" v={selected.code} />
              <Row k="Округ" v={selected.district} color={FD_COLORS[selected.district]} />
              <Row k="Население (справочно)" v={selected.population.toLocaleString("ru-RU")} />
              <p className="ru-note">Год и источник численности не указаны.</p>
              <Row k="Широта" v={selected.lat.toFixed(4)} />
              <Row k="Долгота" v={selected.lon.toFixed(4)} />
              {selected.esgScore != null ? (
                <RegionEsgCard {...cardPropsOf(selected)} regionMode={mode} />
              ) : (
                <div>
                  {!notice && <p role="status">Оценка ESG пока недоступна.</p>}
                  <Link style={{ color: "var(--planet)" }} to={`/region/${selected.code}`} state={{ regionMode: mode }}>Проверить исходные данные →</Link>
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ k, v, color }: { k: string; v: string; color?: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid #1a1d20" }}>
      <span style={{ opacity: 0.6 }}>{k}</span>
      <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
        {color && <span style={{ width: 8, height: 8, borderRadius: "50%", background: color }} />}
        {v}
      </span>
    </div>
  );
}
