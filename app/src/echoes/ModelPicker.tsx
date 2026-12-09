// Model + version (+ effort) picker for echoes: the same choices the real tools offer.
import { useMemo, useState } from "react";
import type { ModelFamily } from "../lib/echoTypes";

const DATE_RE = /[-@](\d{4}-?\d{2}-?\d{2}|latest|preview)$/i;

/**
 * Groups an API's flat model list into families and versions, e.g. ``gpt-4o``, ``gpt-4o-mini`` and
 * ``gpt-5`` -> family "gpt" with versions "4o", "4o-mini", "5"; ``claude-sonnet-4-6`` -> family
 * "claude-sonnet", version "4-6". Names with no version part are a family of one.
 */
export function groupModels(ids: string[]): ModelFamily[] {
  const map = new Map<string, { id: string; label: string }[]>();
  for (const id of ids) {
    const [prefix, name] = id.includes("/") ? [id.slice(0, id.lastIndexOf("/") + 1), id.slice(id.lastIndexOf("/") + 1)] : ["", id];
    const base = name.replace(DATE_RE, "");
    const parts = base.split(/[-:]/);
    const at = parts.findIndex((p, i) => i > 0 && /^\d/.test(p));
    const family = prefix + (at > 0 ? parts.slice(0, at).join("-") : base);
    const tag = name === base ? "" : name.slice(base.length + 1);
    const core = at > 0 ? base.slice(parts.slice(0, at).join("-").length + 1) : "";
    const version = core ? (tag ? `${core} (${tag})` : core) : tag;
    const list = map.get(family) ?? [];
    list.push({ id, label: version || name });
    map.set(family, list);
  }
  const num = (s: string) => s.replace(/[^\d.]+/g, " ").trim();
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([family, versions]) => ({
      family,
      // Newest first: higher version numbers on top, then alphabetical.
      versions: versions.sort((x, y) => num(y.label).localeCompare(num(x.label), undefined, { numeric: true }) || x.label.localeCompare(y.label)),
    }));
}

/** Two dropdowns: the model family, then its version. ``custom`` adds "Other…" to type an id. */
export function ModelPicker({ families, value, onChange, custom, id }: {
  families: ModelFamily[];
  value: string;
  onChange: (model: string) => void;
  custom?: boolean;
  id?: string;
}) {
  const owner = useMemo(() => families.find((f) => f.versions.some((v) => v.id === value)) ?? null, [families, value]);
  const [typing, setTyping] = useState(!owner && !!value && !!custom);
  const family = typing ? "__other" : owner?.family ?? (value ? "__unknown" : "");
  const pickFamily = (name: string) => {
    if (name === "__other") {
      setTyping(true);
      return onChange("");
    }
    setTyping(false);
    const f = families.find((x) => x.family === name);
    if (f?.versions[0]) onChange(f.versions[0].id);
  };
  return (
    <div className="row model-picker">
      <select id={id} className="select" value={family} onChange={(e) => pickFamily(e.target.value)} aria-label="Model">
        {family === "__unknown" && <option value="__unknown">{value}</option>}
        {families.map((f) => <option key={f.family} value={f.family}>{f.family}</option>)}
        {custom && <option value="__other">Other…</option>}
      </select>
      {typing ? (
        <input className="input" autoFocus placeholder="Exact model ID" value={value} onChange={(e) => onChange(e.target.value)} />
      ) : owner && owner.versions.length > 1 ? (
        <select className="select" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Version">
          {owner.versions.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
        </select>
      ) : null}
    </div>
  );
}

const EFFORT_LABEL: Record<string, string> = { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra" };

/** Thinking / reasoning effort, when the tool has one. Empty = the tool's default. */
export function EffortPicker({ efforts, value, onChange, id }: { efforts: string[]; value: string | null | undefined; onChange: (e: string | null) => void; id?: string }) {
  if (!efforts.length) return null;
  return (
    <select id={id} className="select effort-select" value={value ?? ""} onChange={(e) => onChange(e.target.value || null)} aria-label="Effort">
      <option value="">Default effort</option>
      {efforts.map((e) => <option key={e} value={e}>{EFFORT_LABEL[e] ?? e}</option>)}
    </select>
  );
}
