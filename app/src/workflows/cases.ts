// CASE operator (op.case): several labelled groups of IF conditions in one node. The rules live in
// backend/brain2/workflows/cases.py; this file reads and edits the node data.
//
// Node data: { match: "first" | "any", cases: [{ label, mode: "all" | "any", conditions: Condition[] }] }.
// The node leaves by TRUE when a case matched (the matched label is {{node.<id>.case}}), FALSE otherwise.
import { type Condition, type MatchMode, conditionsOf, describeCondition, newCondition, nodeRef } from "./conditions";

export type CaseMatch = "first" | "any";

export interface Case {
  label: string;
  mode: MatchMode;
  conditions: Condition[];
}

export const MAX_CASES = 20;
export const MAX_LABEL = 80;

export const defaultLabel = (i: number) => `Case ${i + 1}`;

/** The label a case goes by: its own, or "Case N" when left empty (the backend stores the same). */
export const labelOf = (c: Pick<Case, "label">, i: number): string => c.label.trim().slice(0, MAX_LABEL) || defaultLabel(i);

/** A new case; its label is the first "Case N" not taken yet. */
export function newCase(existing: Case[] = []): Case {
  const taken = new Set(existing.map((c, j) => labelOf(c, j).toLowerCase()));
  let i = existing.length;
  while (taken.has(defaultLabel(i).toLowerCase())) i++;
  return { label: defaultLabel(i), mode: "all", conditions: [newCondition()] };
}

/** Data of a new CASE node: two cases to start from (the editor copies it with structuredClone). */
export const CASE_DEFAULTS: { match: CaseMatch; cases: Case[] } = (() => {
  const first = newCase();
  return { match: "first", cases: [first, newCase([first])] };
})();

function readCase(c: Record<string, unknown>, i: number): Case {
  // Kept as typed (an empty label is allowed while editing); labelOf gives the label it goes by.
  const label = typeof c.label === "string" ? c.label.slice(0, MAX_LABEL) : typeof c.label === "number" ? String(c.label) : defaultLabel(i);
  const m = c.mode ?? c.match;
  return { label, mode: m === "any" ? "any" : "all", conditions: conditionsOf({ conditions: Array.isArray(c.conditions) ? c.conditions : [] }) };
}

/** The cases of a CASE node's data. */
export function casesOf(data: Record<string, unknown>): Case[] {
  const raw = data.cases;
  if (!Array.isArray(raw)) return [];
  return raw.filter((c) => c && typeof c === "object").map((c, i) => readCase(c as Record<string, unknown>, i));
}

export const caseMatchOf = (data: Record<string, unknown>): CaseMatch => (data.match === "any" ? "any" : "first");

/** Moves the case at ``from`` to ``to`` (clamped); returns a new list. */
export function moveCase<T>(list: T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return list;
  const t = Math.max(0, Math.min(list.length - 1, to));
  if (t === from) return list;
  const next = [...list];
  const [it] = next.splice(from, 1);
  next.splice(t, 0, it);
  return next;
}

/** Labels used by more than one case (case ignored): the editor flags them, the label would be ambiguous. */
export function duplicateLabels(cases: Case[]): Set<string> {
  const seen = new Map<string, number>();
  cases.forEach((c, i) => {
    const k = labelOf(c, i).toLowerCase();
    seen.set(k, (seen.get(k) ?? 0) + 1);
  });
  return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
}

/** One case in words: "Urgent: input contains “x”", "Urgent: all of 2 conditions". */
export function describeCase(c: Case, i = 0): string {
  return `${labelOf(c, i)}: ${caseConditionsText(c)}`;
}

/** A case's conditions in words, without its label (shown on a collapsed case card). With several
 * conditions they are joined by "and" / "or" ("input contains “x” or input is empty"). */
export function caseConditionsText(c: Pick<Case, "mode" | "conditions">, detailed = false): string {
  if (!c.conditions.length) return "no condition";
  if (c.conditions.length === 1) return describeCondition(c.conditions[0]);
  if (detailed) return c.conditions.map(describeCondition).join(c.mode === "any" ? " or " : " and ");
  return `${c.mode} of ${c.conditions.length} conditions`;
}

/** The CASE node's one-line summary on the canvas. */
export function caseSummary(data: Record<string, unknown>): string {
  const cs = casesOf(data);
  if (!cs.length) return "Add a case";
  if (cs.length === 1) return describeCase(cs[0]);
  const labels = cs.map((c, i) => labelOf(c, i)).join(" · ");
  return `${caseMatchOf(data) === "any" ? "Every matching" : "First"} of ${cs.length}: ${labels}`;
}

/** The template that reads a CASE node's matched label: {{node."Name".case}} or {{node.<id>.case}}. */
export function caseRef(n: { id: string }, title: string | undefined): string {
  return nodeRef(n, title).replace(/\}\}$/, ".case}}");
}
