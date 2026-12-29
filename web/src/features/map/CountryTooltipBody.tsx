/**
 * The tooltip content for a country marker on the global map.
 *
 * Extracted from MapPage so it can be asserted on directly: react-leaflet's
 * Tooltip renders as a layer, not an element, so its content is not in the DOM
 * until a marker is opened in a real map.
 *
 * A country with no score says "incomplete" and names what is missing. It never
 * shows a number in place of the score.
 */
import {
  BAND_COLOR, INPUT_LABELS, INPUT_ORDER, NEUTRAL_COLOR, describeInput, measuredPhysicalOf, reasonSentence,
  scoreOf, sourceLabelOf, utcDayStartMs, type InputProvenance, type MapCountry,
} from "./countryData";

function RenewableCredit({ credit }: { credit: NonNullable<InputProvenance["attribution"]> }) {
  // The only permitted destinations are this country chart and the IEA terms.
  const chart = /^https:\/\/www\.iea\.org\/data-and-statistics\/data-tools\/energy-statistics-data-browser\?country=[A-Z]+&fuel=Sustainable%20Development%20Goals&indicator=SDG72$/;
  if (!chart.test(credit.url) ||
      credit.licence_url !== "https://www.iea.org/terms/creative-commons-cc-licenses") return null;
  return (
    <div className="tip-credit">
      <a href={credit.url} target="_blank" rel="noopener noreferrer">IEA country chart ↗</a>
      <a href={credit.licence_url} target="_blank" rel="noopener noreferrer">CC BY 4.0 ↗</a>
      <details>
        <summary>Verify this figure and its use</summary>
        <p>
          If the chart is blank, open Sustainable Development Goals in the IEA browser,
          select the country and choose “Renewable share in final energy consumption (SDG 7.2)”.
          The series covers all renewables, including traditional uses of bioenergy.
        </p>
        <p>{credit.notice}</p>
      </details>
    </div>
  );
}

function PhysicalRow({ label, unit, value, input, nowMs, compact }: {
  label: string;
  unit: string;
  value: number | null;
  input?: InputProvenance;
  nowMs?: number;
  compact: boolean;
}) {
  const expiry = utcDayStartMs(input?.expires_at);
  const expired = expiry !== null && nowMs !== undefined && nowMs >= expiry;
  // map_data.score_country rounds the physical summary to one decimal.
  // Never borrow a citation from an input that cannot explain the summary.
  const source = typeof input?.source === "string" ? input.source.trim() : "";
  const matches = value !== null && input && Number.isFinite(input.value) &&
    Math.abs(value - input.value) <= 0.05 + 1e-12 && /^\d{4}$/.test(input.year) && source;
  const origin = matches ? `${input.year} · ${source}` : "Year and source unverified";
  return (
    <div>
      <span>{label}
        {!compact && value !== null && !expired && <small>{origin}</small>}
      </span>
      <b className={expired || value === null ? "tip-nodata" : undefined}>
        {expired ? "expired" : value === null ? "no data" : `${value}${unit}`}
      </b>
    </div>
  );
}

function isCurrentConfirmedInput(input: InputProvenance, nowMs?: number): boolean {
  const expiry = utcDayStartMs(input.expires_at);
  const source = typeof input.source === "string" ? input.source.trim() : "";
  return Number.isFinite(input.value) && /^\d{4}$/.test(input.year) && source.length > 0 &&
    (nowMs === undefined || expiry !== null && nowMs < expiry);
}

export default function CountryTooltipBody({
  country: c,
  compact = false,
  nowMs,
  meanings,
}: {
  country: MapCountry;
  compact?: boolean;
  nowMs?: number;
  /** `esg_source_meanings` from the response, when it sent one. */
  meanings?: Readonly<Record<string, string>> | null;
}) {
  const score = scoreOf(c);
  const physical = measuredPhysicalOf(c);
  const missingKeys = c.missing_inputs ?? [];
  const renew = missingKeys.includes("renewable_share") ? null : physical.renewable_share_pct;
  const co2 = missingKeys.includes("co2_per_capita") ? null : physical.co2_intensity_t_per_capita;
  const color = score === null || !c.band ? NEUTRAL_COLOR : BAND_COLOR[c.band] ?? NEUTRAL_COLOR;
  const missing = (c.missing_inputs ?? []).map((k) => INPUT_LABELS[k] ?? k);
  // Each missing input's reason, in the order the response names them. An input with no reason
  // shows its label. An older backend sends no reasons at all; then the plain list is shown.
  const reasonMap = c.input_reasons ?? null;
  const reasons = (c.missing_inputs ?? []).map((k) => {
    const r = reasonMap?.[k];
    return r ? reasonSentence(k, r) : INPUT_LABELS[k] ?? k;
  });
  const evidenceInputs = compact || c.client_expired ? [] : INPUT_ORDER.filter((k) => {
    const input = c.inputs?.[k];
    return input != null && !missingKeys.includes(k) && isCurrentConfirmedInput(input, nowMs);
  });

  return (
    <div className="tip">
      <div className="tip-name">
        <span className="tip-flag" style={{ background: color }} />
        {c.name}
      </div>

      {score === null ? (
        <>
          <div className="tip-score">
            <div className="tip-score-num">{c.client_expired ? "withheld" : "incomplete"}</div>
            <div className="tip-score-band">no score</div>
          </div>
          {compact ? null : c.client_expired ? (
            <div className="tip-missing">
              Score withheld: an input expired on {c.client_expired_on ?? "an unknown date"} (UTC); waiting for fresh data.
            </div>
          ) : reasonMap !== null ? (
            <ul className="tip-missing tip-reasons">
              {reasons.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : (
            <div className="tip-missing">
              Missing: {missing.length > 0 ? missing.join(", ") : "inputs not stated"}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="tip-score">
            <div className="tip-score-num">{score}</div>
            <div className="tip-score-band">{c.band}</div>
          </div>
          {score > 100 ? (
            <div className="tip-missing">Index above the chart scale (0–100).</div>
          ) : (
            <div className="tip-scale" role="meter" aria-label="Country ESG score"
              aria-valuenow={score} aria-valuemin={0} aria-valuemax={100}>
              <div className="tip-fill" style={{ width: score + "%", background: color }} />
            </div>
          )}
        </>
      )}

      {!c.client_expired && (
        <div className="tip-rows">
          <PhysicalRow label="Renewables" unit="%" value={renew}
            input={c.inputs?.renewable_share} nowMs={nowMs} compact={compact} />
          <PhysicalRow label="CO2 / capita" unit=" t" value={co2}
            input={c.inputs?.co2_per_capita} nowMs={nowMs} compact={compact} />
        </div>
      )}
      {!compact && !c.client_expired && (score !== null || evidenceInputs.length > 0) && (
        <details className="tip-evidence">
          <summary>{score === null ? "Available indicators and sources" : "Inputs and sources"}</summary>
          {evidenceInputs.length > 0 && <ul className="tip-inputs">
            {evidenceInputs.map((k) => {
              const input = c.inputs![k]!;
              const line = describeInput(k, input);
              return (
                <li key={k}>
                  <div className="tip-input-heading">
                    <span>{line.label}</span>
                    <time dateTime={input.year}>{input.year}</time>
                  </div>
                  <div className="tip-measure"><data value={input.value}>{line.value}</data> {input.unit}</div>
                  <div className="tip-citation">{input.source}</div>
                  {input.release?.trim() && <small className="tip-release">Release: {input.release.trim()}</small>}
                  {k === "renewable_share" && input.attribution && (
                    <RenewableCredit credit={input.attribution} />
                  )}
                  {input.expires_at && (
                    <small className="tip-deadline">
                      usable until <time dateTime={input.expires_at + "T00:00:00Z"}>{input.expires_at} · 00:00 UTC</time>
                    </small>
                  )}
                </li>
              );
            })}
          </ul>}
          {score !== null && <div className="tip-source">source: {sourceLabelOf(c.esg_source, meanings)}</div>}
        </details>
      )}
      {compact && <div className="tip-cta">Select for data &amp; sources</div>}
    </div>
  );
}
