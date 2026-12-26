import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MapContainer, TileLayer, CircleMarker, AttributionControl } from "react-leaflet";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { RUSSIA_REGIONS } from "@/data/russia_regions";
import type { MapMode } from "./RussiaMap";
import "leaflet/dist/leaflet.css";
import {
  TILE_URL, TILE_ATTRIBUTION, TILE_MAX_NATIVE_ZOOM, WORLD_BOUNDS,
} from "./tiles";
import { ApiError, apiStream, IncompleteResponseError, ReadTimeoutError, withReadDeadline } from "@/api/client";
import { evaluationCountriesQuery } from "@/api/endpoints/evaluate";
import { session } from "@/lib/session";
import "./map.css";
import { ResizeMap } from "./ResizeMap";
import { useBasemap } from "./useBasemap";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import RussiaMapModal from "./RussiaMapModal";
import CountryTooltipBody from "./CountryTooltipBody";
import { useUtcNow } from "./useUtcNow";
import {
  BAND_COLOR, NEUTRAL_COLOR, aggregateScopeOf, byEsgDesc, expiredRefreshingText, expiredSinceFetch,
  expiredUnavailableText, expiryDatesOf, expiryImpact, expiryNoticeText, meanScore, scoreOf, withClientExpiry,
  isCountryMap, withInputDeadlines, type MapData,
} from "./countryData";

async function readMap(signal: AbortSignal): Promise<MapData> {
  const { res, epoch } = await apiStream("/map/countries", { cache: "no-store", signal });
  const incomplete = new IncompleteResponseError("Map data is incomplete or inconsistent.");
  if (res.status !== 200 || res.headers.has("Content-Range")) {
    void res.body?.cancel().catch(() => undefined);
    throw incomplete;
  }
  const data = await res.json().catch(error => {
    session.assertCurrent(epoch);
    if (error instanceof SyntaxError) throw incomplete;
    throw error;
  });
  session.assertCurrent(epoch);
  if (!isCountryMap(data)) throw incomplete;
  if (data.table_available === false && data.countries.some(c => c.esg !== null)) {
    throw new IncompleteResponseError("No pinned data is loaded. Country scores could not be verified.");
  }
  return withInputDeadlines(data);
}

const MAP_KEY = ["map-countries"];
const rateLimited = (error: unknown) => error instanceof ApiError && error.status === 429;
const manualRetry = (error: unknown) => rateLimited(error) || error instanceof ReadTimeoutError;

/** Radius for a scored country. A country with no score is drawn at the smallest size. */
const radiusByEsg = (esg: number | null) => (esg === null ? 3 : 3 + (esg / 100) * 4);

/** The expiry dates a payload carries, or none when it is not a usable payload. */
function expiryDatesOfPayload(payload: MapData | undefined): string[] {
  return payload && Array.isArray(payload.countries) ? expiryDatesOf(payload.countries, payload.earliest_expiry) : [];
}

export default function MapPage() {
  const { ref: tileRef, eventHandlers: tileEvents, notice } = useBasemap("en");
  const { state, pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const restored = RUSSIA_REGIONS.find(r => r.code === state?.regionCode);
  const [ruOpen, setRuOpen] = useState(Boolean(restored));
  // Restore only the public selection. Scores come from the normal query lifecycle.
  // Replace, so exploring several markers doesn't fill the browser history.
  const remember = useCallback((code: string | null, mode?: MapMode) => {
    navigate({ pathname, search, hash }, {
      replace: true, preventScrollReset: true,
      state: code ? { regionCode: code, regionMode: mode } : null,
    });
  }, [navigate, pathname, search, hash]);
  const closeRussia = useCallback(() => {
    setRuOpen(false);
    remember(null);
  }, [remember]);
  // Keep the code, never a copy of the country. Open cards must expire too.
  const [selectedCode, selectCode] = useState("");
  const picker = useRef<HTMLSelectElement>(null);
  const regionOpener = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLElement>(null);
  const rankTrigger = useRef<HTMLButtonElement | null>(null);
  const catalogue = useQuery({ ...evaluationCountriesQuery, enabled: Boolean(selectedCode) });
  const [hover, setHover] = useState<{code: string; x: number; y: number} | null>(null);
  const queryClient = useQueryClient();
  const { data, isLoading, isPaused, isFetching, refetch, error, errorUpdatedAt, dataUpdatedAt } = useQuery({
    queryKey: MAP_KEY,
    queryFn: ({ signal }) => withReadDeadline(signal, "Map request timed out. Select Retry map to try again.", readMap),
    refetchOnReconnect: q => q.state.status !== "error",
    retryOnMount: q => !manualRetry(q.state.error),
    refetchOnMount: q => !manualRetry(q.state.error),
  });

  // Bind the pause to the cached failure. Revisiting the map must neither
  // repeat a blocked request nor restart the server's waiting period.
  const limited = rateLimited(error);
  const retryAt = limited && error instanceof ApiError && error.retryAfterSeconds
    ? errorUpdatedAt + error.retryAfterSeconds * 1000 : null;
  const [elapsed, setElapsed] = useState<number | null>(null);
  useEffect(() => {
    if (retryAt === null) return;
    const timer = setTimeout(() => setElapsed(retryAt), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);
  const waiting = retryAt !== null && elapsed !== retryAt;

  const expiryDates = useMemo(() => expiryDatesOfPayload(data), [data]);
  const nowMs = useUtcNow(expiryDates, dataUpdatedAt);

  // The clock asks for a refresh; a fetch changing state does not. If the data held was fetched
  // before an expiry that has now passed, and nothing is in flight, fetch again. Keyed on the clock
  // alone, so a failing server is retried on the clock's schedule and not in a loop.
  useEffect(() => {
    const state = queryClient.getQueryState<MapData>(MAP_KEY);
    // A paused request resumes on reconnect. Do not replace it on each clock tick.
    if (!state || state.fetchStatus !== "idle") return;
    if (manualRetry(state.error)) return;
    if (state.error instanceof ApiError && [401, 403, 404].includes(state.error.status)) return;
    if (expiredSinceFetch(expiryDatesOfPayload(state.data), nowMs, state.dataUpdatedAt) === null) return;
    void queryClient.invalidateQueries({ queryKey: MAP_KEY });
  }, [nowMs, queryClient]);

  const regionButton = (
    <button ref={regionOpener} type="button" aria-haspopup="dialog" onClick={() => setRuOpen(true)}>
      🇷🇺 Россия — карта регионов
    </button>
  );
  const regionMap = ruOpen && (
    <RussiaMapModal key="regions" open returnFocus={regionOpener} onClose={closeRussia} onSelection={remember}
      initialCode={restored?.code} initialMode={restored && state?.regionMode === "esg" ? "esg" : "population"} />
  );

  if (isPaused && (!data || error)) {
    return <div className="map-page"><p role="status" className="map-expiry-notice">
      Offline. The country map will load when you reconnect.
    </p></div>;
  }
  if (isLoading) return <div className="map-page"><p className="muted" role="status">Loading map...</p></div>;
  // The data held predates an expiry and the refresh after it failed: say so, and show no score.
  const expiredOn = expiredSinceFetch(expiryDates, nowMs, dataUpdatedAt);
  if (error || !data) {
    const unavailable = expiredOn !== null ? expiredUnavailableText(expiredOn)
      : error instanceof IncompleteResponseError ? error.message
      : "ESG map unavailable: the country scores could not be loaded.";
    const limitNotice = waiting ? "Request limit reached. Wait for the server pause to end, then select Retry map."
      : "Request limit reached. Select Retry map to reload the country scores.";
    const recovery = limited ? limitNotice : error instanceof ReadTimeoutError ? error.message : null;
    const message = !recovery ? unavailable : expiredOn === null ? recovery : unavailable + " " + recovery;
    const denied = error instanceof ApiError && [401, 403, 404].includes(error.status);
    // Regional scores have their own endpoint. Keep access refusals and
    // request limits in force, even when restoring a saved region selection.
    const allowRegions = !denied && !limited;
    return <div className="map-page">
      <section className="map-recovery" aria-labelledby="map-recovery-title">
        <h1 id="map-recovery-title">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.5" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <ellipse cx="12" cy="12" rx="4" ry="10" />
            <path d="M2 12h20M4 6q8 4 16 0M4 18q8-4 16 0" />
          </svg>
          Global ESG Map
        </h1>
        <p id="map-problem" role="alert">{message}</p>
        {!denied && <button className="map-retry" type="button" disabled={isFetching || waiting}
          aria-describedby="map-problem" onClick={() => void refetch({ cancelRefetch: false })}>
          Retry map
        </button>}
        {allowRegions && <div className="map-tools map-regional-access">
          <span>Regional data loads separately.</span>
          {regionButton}
        </div>}
      </section>
      {allowRegions && regionMap}
    </div>;
  }

  // A score whose input has expired by this clock is withheld: never drawn, ranked or averaged.
  const countries = withClientExpiry(data.countries, nowMs);
  // Leaders, top-N and averages are over scored countries only. See countryData.ts.
  const scope = aggregateScopeOf(countries);
  const ranked = byEsgDesc(scope.included);
  const selected = countries.find(c => c.code === selectedCode);
  const preview = hover && countries.find(c => c.code === hover.code);
  const leaders = scope.included.filter(c => c.band === "leader").length;
  const average = meanScore(scope.included);
  const impact = expiryImpact(countries, data.earliest_expiry, nowMs);
  const expiryNotice = expiredOn !== null
    ? expiredRefreshingText(expiredOn)
    : data.table_available === false
      ? null
      : expiryNoticeText(data.earliest_expiry, nowMs, data.expiry_notice_days, impact?.impact);

  function closeCountry() {
    selectCode("");
    setHover(null);
    (rankTrigger.current?.isConnected ? rankTrigger.current : picker.current)?.focus();
    rankTrigger.current = null;
  }

  return (
    <div className="map-page" onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat ||
          event.nativeEvent.isComposing || ruOpen || !selected) return;
      event.preventDefault();
      closeCountry();
    }}>
      <header className="map-header">
        <div>
          <h1>Global ESG Map</h1>
          <details className="map-coverage">
            <summary>N = {scope.included.length} of {scope.total} countries have a score</summary>
            <p className="map-scope">Leaders, top and average: {scope.label}</p>
          </details>
          {data.table_available === false ? (
            <p className="map-scope map-expiry-notice" role="alert">
              No pinned data is loaded.
              Every country is incomplete until the table is restored.
            </p>
          ) : (
            <p className="map-scope">
              Pinned data: snapshot {data.snapshot_date ?? "unknown"}
              {!expiryNotice && ` · the earliest input expires ${data.earliest_expiry ?? "unknown"}`}
            </p>
          )}
          {isPaused ? (
            <p className="map-scope map-expiry-notice" role="status">
              Offline. {expiredOn !== null && `Scores using inputs that expired on ${expiredOn} (UTC) are hidden. `}
              The map will refresh when you reconnect.
            </p>
          ) : expiryNotice !== null && (
            <div className="map-scope map-expiry-notice" role="alert">
              {expiryNotice}
              {expiredOn === null && impact && impact.inputs.length > 0 && (
                <span className="map-expiry-inputs">Affected inputs · {impact.inputs.join(" · ")}</span>
              )}
            </div>
          )}
        </div>
        {ranked.length > 0 && (
          <div className="map-stats">
            <div className="stat"><b>{leaders}</b><em>leaders</em></div>
            <div className="stat"><b>{ranked[0].name}</b><em>top: {ranked[0].esg}</em></div>
            <div className="stat"><b>{average ?? "—"}</b><em>avg ESG</em></div>
          </div>
        )}
        <div className="map-tools">
          <label>Country
            <select ref={picker} value={selected?.code ?? ""} onChange={event => {
              rankTrigger.current = null;
              selectCode(event.target.value);
            }}>
              <option value="">Select a country</option>
              {countries.slice().sort((a,b) => a.name.localeCompare(b.name)).map(c =>
                <option key={c.code} value={c.code}>{c.name}</option>
              )}
            </select>
          </label>
          {regionButton}
        </div>
      </header>

      <div className="map-legend">
        {Object.entries(BAND_COLOR).map(([band, color]) => (
          <div key={band} className="legend-item">
            <span className="dot pulse" style={{ background: color }} />
            <span>{band}</span>
            <em>{data.bands[band] ?? "—"}</em>
          </div>
        ))}
        <div className="legend-item">
          <span className="dot" style={{ background: NEUTRAL_COLOR }} />
          <span>incomplete</span>
          <em>no score: {scope.incomplete}</em>
        </div>
      </div>

      <div className="world-workspace">
      <div className="map-wrap world-stage" onMouseLeave={() => setHover(null)}>
        {hover && preview && (
          <div className="country-preview" role="tooltip" style={{
            left: `clamp(8px, ${hover.x - 102}px, 100% - 212px)`,
            top: hover.y < 186 ? `min(${hover.y + 12}px, 100% - 194px)` : undefined,
            bottom: hover.y < 186 ? undefined : `calc(100% - ${hover.y - 12}px)`,
          }}>
            <CountryTooltipBody country={preview} nowMs={nowMs} compact />
          </div>
        )}
        {/* `worldCopyJump` is gone with the repeating world it was there for:
            it moves the view to the nearest copy, and `noWrap` below leaves
            only one. The default `attributionControl` is left off the
            MapContainer and `<AttributionControl prefix={false}>` is
            rendered instead: OSM's own tile usage policy only requires
            crediting OpenStreetMap (the `TileLayer`'s `attribution` below) —
            "Leaflet"'s own credit is that library's default `prefix`, not
            anything OSM requires, and `prefix={false}` is Leaflet's
            documented way to drop it. */}
        <MapContainer
          center={[28, 10]}
          zoom={2}
          minZoom={2}
          maxZoom={6}
          scrollWheelZoom
          attributionControl={false}
          maxBounds={WORLD_BOUNDS}
          maxBoundsViscosity={1.0}
          style={{ height: "100%", width: "100%", background: "var(--bg-1)" }}
        >
          <AttributionControl prefix={false} />
          <ResizeMap focus={selected} />
          {/* `noWrap` is what stops the world repeating. Without it the tile
              layer keeps painting copies past the bounds, while the markers
              exist once and appear on the first copy only. */}
          <TileLayer
            ref={tileRef}
            eventHandlers={tileEvents}
            url={TILE_URL}
            attribution={TILE_ATTRIBUTION}
            maxNativeZoom={TILE_MAX_NATIVE_ZOOM}
            bounds={WORLD_BOUNDS}
            noWrap
          />

          {/* Main markers. An incomplete country is neutral and dashed: no band, no 0. */}
          {countries.map((c) => {
            const score = scoreOf(c);
            const incomplete = score === null;
            return (
              <CircleMarker
                key={c.code}
                center={[c.lat, c.lon]}
                radius={radiusByEsg(score)}
                pathOptions={{
                  color: "#ffffff",
                  fillColor: incomplete ? NEUTRAL_COLOR : (c.band ? BAND_COLOR[c.band] : undefined) || NEUTRAL_COLOR,
                  fillOpacity: incomplete ? 0.5 : 1,
                  weight: selected?.code === c.code ? 3 : 1,
                  opacity: 0.9,
                  dashArray: incomplete ? "2 3" : undefined,
                }}
                eventHandlers={{
                  mouseover: ({ containerPoint }) => setHover({ code: c.code, x: containerPoint.x, y: containerPoint.y }),
                  mouseout: () => setHover(null),
                  click: () => { rankTrigger.current = null; selectCode(c.code); setHover(null); },
                }}
              />
            );
          })}
        </MapContainer>
        {notice}
      </div>
      {selected && (
        <aside className="country-details" aria-label="Country details" key={selected.code} ref={details} tabIndex={-1}>
          <div className="country-actions">
            <div className="country-availability" aria-live="polite" aria-atomic="true">
              {catalogue.isPaused ? "Reconnect to check project availability."
                : catalogue.isPending || catalogue.isFetching ? "Checking project availability…"
                : catalogue.isError ? <>
                  {catalogue.error instanceof ReadTimeoutError
                    ? "The country list timed out. Project availability is unknown."
                    : "Could not check project availability."}{" "}
                  <button className="map-retry" type="button" onClick={() => void catalogue.refetch()}>Retry countries</button>
                </>
                : catalogue.data && Object.hasOwn(catalogue.data, selected.name)
                  ? <Link to={"/evaluate?country=" + encodeURIComponent(selected.name)}>Evaluate project →</Link>
                  : <>Map only. Project evaluation is not available for {selected.name}.</>}
            </div>
            <button type="button" aria-label="Close country details" onClick={closeCountry}>×</button>
          </div>
          <CountryTooltipBody country={selected} nowMs={nowMs} meanings={data.esg_source_meanings} />
        </aside>
      )}
      </div>

      <section className="top-list">
        <h3>{ranked.length ? "Top 10 by ESG" : "Country ranking"}</h3>
        {!ranked.length && <p className="map-scope">
          No countries can be ranked. {countries.length ? "Select a country to check which inputs are missing." : "No countries were returned."}
        </p>}
        <p className="map-scope">{scope.label}</p>
        <ol>
          {ranked.slice(0, 10).map((c, i) => (
            <li
              key={c.code}
              style={{ borderLeft: `3px solid ${(c.band && BAND_COLOR[c.band]) || NEUTRAL_COLOR}` }}
            >
              <span className="rank">#{i + 1}</span>
              <button type="button" aria-label={`View details for ${c.name}`}
                aria-pressed={selected?.code === c.code}
                onClick={event => {
                  const trigger = event.currentTarget;
                  rankTrigger.current = trigger;
                  selectCode(c.code);
                  requestAnimationFrame(() => {
                    if (rankTrigger.current === trigger) details.current?.focus();
                  });
                }}>
                <b>{c.name}</b> <span aria-hidden="true">↗</span>
              </button>
              <em>{c.esg}</em>
            </li>
          ))}
        </ol>
      </section>
      {regionMap}
    </div>
  );
}
