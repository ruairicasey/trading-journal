"use client";

import { AlertTriangle } from "lucide-react";
import {
  A_TIER_CRITERIA,
  A_TIER_LABEL,
  isRetiredCriterion,
  autoTwoR,
  ENTRY_APPROACH_LABEL,
  ENTRY_APPROACHES,
  impliedBreaks,
  ORDER_TYPE_LABEL,
  ORDER_TYPES,
  RULE_BREAK_LABEL,
  RULE_BREAKS,
  rulesConflicts,
  setupTier,
  TRADE_STYLE_LABEL,
  TRADE_STYLES,
  type RuleBreak,
} from "@/lib/criteria";
import type { RulesVerdict } from "@/lib/rules-check";
import { cn } from "@/lib/utils";
import type { SetupOption } from "@/lib/prep";
import type { SystemFields } from "@/server/trades/journal";
import { Field, Segmented } from "./fields";
import { TierBadge } from "@/components/trades/tier-badge";
import { ChipSelect } from "./vocab-picker";

type Change = (p: Partial<SystemFields>) => void;

/** Multi-select chips with labels (A Tier Criteria, which rule broke). */
function MultiChips<K extends string>({
  list,
  labels,
  value,
  onChange,
  "aria-label": ariaLabel,
  testId,
}: {
  list: readonly K[];
  labels: Record<K, string>;
  value: K[];
  onChange: (v: K[]) => void;
  "aria-label": string;
  testId?: string;
}) {
  const set = new Set(value);
  return (
    <div role="group" aria-label={ariaLabel} className="flex flex-wrap gap-1.5" data-testid={testId}>
      {list.map((k) => {
        const on = set.has(k);
        return (
          <button
            key={k}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(list.filter((x) => (x === k ? !on : set.has(x))))}
            className={cn(
              "min-h-8 rounded-md border px-2.5 py-1 text-left text-xs transition-colors",
              on ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {labels[k]}
          </button>
        );
      })}
    </div>
  );
}

const yesNo = (v: boolean | null) => (v === null ? null : v ? "yes" : "no");

/**
 * Yes / No whose unanswered state shows the auto value. Picking an option makes it your answer; clicking your answer
 * again hands it back to auto. Without an auto value, it's a plain yes/no you can clear.
 */
function AutoYesNo({
  label,
  value,
  auto,
  autoHint,
  onChange,
}: {
  label: string;
  value: boolean | null;
  auto: boolean | null;
  autoHint: string;
  onChange: (v: boolean | null) => void;
}) {
  const shown = value ?? auto;
  return (
    <Field
      label={label}
      hint={
        value === null ? (
          auto === null ? (
            autoHint
          ) : (
            `Auto: ${autoHint}`
          )
        ) : auto === null || value === auto ? (
          "Your answer"
        ) : (
          <>
            Your answer.{" "}
            <button type="button" className="text-primary hover:underline" onClick={() => onChange(null)}>
              Use auto ({auto ? "Yes" : "No"})
            </button>
          </>
        )
      }
    >
      <Segmented
        aria-label={label}
        value={yesNo(shown)}
        onChange={(v) => {
          // re-clicking the shown option: your answer goes back to auto; an auto value becomes your answer
          if (v === null) onChange(value !== null ? null : shown);
          else onChange(v === "yes");
        }}
        options={[
          { value: "yes", label: "Yes", className: "text-profit" },
          { value: "no", label: "No", className: "text-loss" },
        ]}
      />
    </Field>
  );
}

/** The Generational thesis gate's warning (src/lib/criteria.ts thesisMissing). */
export function ThesisWarning({ where }: { where: React.ReactNode }) {
  return (
    <p className="text-gold-ink text-13 flex items-start gap-1.5" role="status" data-testid="thesis-warning">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <span>
        Generational trade with no written thesis: it can&apos;t count as following your rules until you write it {where}.
      </span>
    </p>
  );
}

/** A Tier Criteria, trade type, reacting or predicting, order type. */
export function CriteriaFields({
  value: v,
  onChange,
  detectedOrderType,
  entryTime,
  since,
  thesisMissing,
  traders = [],
  triggers = [],
  styles = [],
  fibs = [],
  storedCriteria,
}: {
  value: SystemFields;
  onChange: Change;
  detectedOrderType: "limit" | "market" | null;
  /** for the setup tier of a trade with no criteria ticked (setupTier) */
  entryTime: number | null;
  since: number | null;
  /** Generational with no written thesis: where to write it */
  thesisMissing?: { where: React.ReactNode } | null;
  /** the Traders list (Settings → Journal lists), for Trader Confluence */
  traders?: { id: string; label: string; archived?: boolean }[];
  /** the Entry triggers list: what set off the entry (not a criterion, so not in the tier) */
  triggers?: { id: string; label: string; archived?: boolean }[];
  /** the Trade styles list (mean reversion / momentum): informational, not in the tier */
  styles?: { id: string; label: string; archived?: boolean }[];
  /** the Fib levels list: informational, not in the tier */
  fibs?: { id: string; label: string; archived?: boolean }[];
  /** the criteria as loaded: a retired one shows only if the trade had it (so a mis-tap can be undone) */
  storedCriteria?: readonly string[];
}) {
  const shown = A_TIER_CRITERIA.filter(
    (k) => !isRetiredCriterion(k) || (storedCriteria ?? v.aTierCriteria).includes(k) || v.aTierCriteria.includes(k),
  );
  const shownOrder = v.orderType ?? detectedOrderType;
  const tier = setupTier(v.aTierCriteria.length, entryTime, since);
  return (
    <div className="grid gap-4" data-testid="criteria-fields">
      <Field
        label={`A Tier Criteria met (${v.aTierCriteria.length} of ${shown.length})`}
        hint={
          <span className="flex flex-wrap items-center gap-2" data-testid="setup-tier">
            Setup tier <TierBadge tier={tier} />
            <span>A+ is 3 or more, A is 2; fewer is not an A tier setup.</span>
          </span>
        }
      >
        <MultiChips
          aria-label="A Tier Criteria met"
          testId="a-tier-criteria"
          // retired ones only where the trade already has them (they still count; untick to drop them)
          list={shown}
          labels={A_TIER_LABEL}
          value={v.aTierCriteria}
          onChange={(aTierCriteria) =>
            // taking Trader Confluence off clears the traders
            onChange(aTierCriteria.includes("trader") ? { aTierCriteria } : { aTierCriteria, traderIds: [] })
          }
        />
        {traders.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5" role="group" aria-label="Traders" data-testid="traders">
            <span className="text-muted-foreground text-xs">Trader Confluence:</span>
            {traders.map((tr) => {
              const on = v.traderIds.includes(tr.id);
              return (
                <button
                  key={tr.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    const traderIds = on ? v.traderIds.filter((x) => x !== tr.id) : [...v.traderIds, tr.id];
                    // picking a trader ticks Trader Confluence
                    onChange(
                      traderIds.length && !v.aTierCriteria.includes("trader")
                        ? { traderIds, aTierCriteria: A_TIER_CRITERIA.filter((k) => k === "trader" || v.aTierCriteria.includes(k)) }
                        : { traderIds },
                    );
                  }}
                  className={cn(
                    "min-h-8 rounded-md border px-2.5 py-1 text-xs transition-colors",
                    on ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tr.label}
                </button>
              );
            })}
            {v.aTierCriteria.includes("trader") && v.traderIds.length === 0 && (
              <span className="text-muted-foreground text-xs">traders not recorded</span>
            )}
          </div>
        )}
      </Field>
      {triggers.length > 0 && (
        <Field label="Entry trigger" hint="What set off the entry. Not a criterion: it doesn't change the setup tier.">
          <ChipSelect
            aria-label="Entry trigger"
            options={triggers.map((x) => ({ value: x.id, label: x.label }))}
            value={v.entryTriggerId}
            onChange={(entryTriggerId) => onChange({ entryTriggerId })}
          />
        </Field>
      )}
      {styles.length > 0 && (
        <Field label="Trade style" hint="Mean reversion or momentum. Not a criterion: it doesn't change the setup tier.">
          <ChipSelect
            aria-label="Trade style"
            options={styles.map((x) => ({ value: x.id, label: x.label }))}
            value={v.setupStyleId}
            onChange={(setupStyleId) => onChange({ setupStyleId })}
          />
        </Field>
      )}
      {fibs.length > 0 && (
        <Field label="Fib level" hint="The Fibonacci level traded, if any. Not a criterion: it doesn't change the setup tier.">
          <ChipSelect
            aria-label="Fib level"
            options={fibs.map((x) => ({ value: x.id, label: x.label }))}
            value={v.fibLevelId}
            onChange={(fibLevelId) => onChange({ fibLevelId })}
          />
        </Field>
      )}
      <Field label="Trade type">
        <ChipSelect
          aria-label="Trade type"
          options={TRADE_STYLES.map((k) => ({ value: k, label: TRADE_STYLE_LABEL[k] }))}
          value={v.tradeStyle}
          onChange={(tradeStyle) => onChange({ tradeStyle })}
        />
        {thesisMissing && <ThesisWarning where={thesisMissing.where} />}
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Reacting or predicting">
          <Segmented
            aria-label="Reacting or predicting"
            value={v.entryApproach}
            onChange={(entryApproach) => onChange({ entryApproach })}
            options={ENTRY_APPROACHES.map((k) => ({ value: k, label: ENTRY_APPROACH_LABEL[k] }))}
          />
        </Field>
        <Field
          label="Order type"
          hint={
            v.orderType === null ? (
              detectedOrderType ? (
                "From your fills: the opening fill"
              ) : (
                "Not known from the fills"
              )
            ) : detectedOrderType && detectedOrderType !== v.orderType ? (
              <>
                Your answer.{" "}
                <button
                  type="button"
                  className="text-primary hover:underline"
                  onClick={() => onChange({ orderType: null })}
                >
                  Use fills ({ORDER_TYPE_LABEL[detectedOrderType]})
                </button>
              </>
            ) : (
              "Your answer"
            )
          }
        >
          <Segmented
            aria-label="Order type"
            value={shownOrder}
            onChange={(o) => onChange({ orderType: o === null ? (v.orderType !== null ? null : shownOrder) : o })}
            options={ORDER_TYPES.map((k) => ({ value: k, label: ORDER_TYPE_LABEL[k] }))}
          />
        </Field>
      </div>
    </div>
  );
}

/**
 * Which rule broke, 2R minimum, stop loss set, sizing rules followed, and a warning when "All rules followed" says Yes
 * while one of these says a rule broke. Answering No adds the matching rule to "Which rule broke"; Yes takes it off.
 */
export function RuleFields({
  value: v,
  onChange,
  rr,
  hasStop,
  rulesFollowed,
  thesisMissing = false,
}: {
  value: SystemFields;
  onChange: Change;
  /** planned reward:risk from entry, stop and target (null when one is missing) */
  rr: number | null;
  hasStop: boolean;
  rulesFollowed: RulesVerdict | null;
  /** Generational with no written thesis */
  thesisMissing?: boolean;
}) {
  const autoR = autoTwoR(rr);
  const twoR = v.twoROk ?? autoR;
  const stopSet = v.stopSet ?? hasStop;
  const toggleBreak = (rule: RuleBreak, broke: boolean | null) => {
    const set = new Set(v.rulesBroken);
    if (broke) set.add(rule);
    else if (broke === false) set.delete(rule);
    return RULE_BREAKS.filter((r) => set.has(r));
  };
  const answer = (key: "twoROk" | "stopSet" | "sizingOk", rule: RuleBreak) => (to: boolean | null) =>
    onChange({ [key]: to, ...(to === null ? {} : { rulesBroken: toggleBreak(rule, !to) }) });
  const suggested = impliedBreaks({ twoR, stopSet, sizingOk: v.sizingOk }).filter((r) => !v.rulesBroken.includes(r));
  const conflicts = rulesConflicts({ rulesFollowed, rulesBroken: v.rulesBroken, twoR, stopSet, sizingOk: v.sizingOk });
  const thesisConflict = thesisMissing && rulesFollowed === "yes";

  return (
    <div className="grid gap-4" data-testid="rule-fields">
      <div className="grid gap-4 sm:grid-cols-3">
        <AutoYesNo
          label="2R minimum"
          value={v.twoROk}
          auto={autoR}
          autoHint={rr === null ? "Needs entry, stop and target to work out" : `${rr.toFixed(2)}R planned`}
          onChange={answer("twoROk", "two_r")}
        />
        <AutoYesNo
          label="Stop loss set / clear inval"
          value={v.stopSet}
          auto={hasStop}
          autoHint={hasStop ? "a stop loss is set" : "no stop loss on the trade"}
          onChange={answer("stopSet", "stop_loss")}
        />
        <Field label="Sizing rules followed">
          <Segmented
            aria-label="Sizing rules followed"
            value={yesNo(v.sizingOk)}
            onChange={(s) => answer("sizingOk", "sizing")(s === null ? null : s === "yes")}
            options={[
              { value: "yes", label: "Yes", className: "text-profit" },
              { value: "no", label: "No", className: "text-loss" },
            ]}
          />
        </Field>
      </div>
      <Field
        label="Which rule broke"
        hint={
          suggested.length ? (
            <>
              Answered No above:{" "}
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => onChange({ rulesBroken: RULE_BREAKS.filter((r) => v.rulesBroken.includes(r) || suggested.includes(r)) })}
              >
                add {suggested.map((r) => RULE_BREAK_LABEL[r]).join(", ")}
              </button>
            </>
          ) : undefined
        }
      >
        <MultiChips
          aria-label="Which rule broke"
          testId="rules-broken"
          list={RULE_BREAKS}
          labels={RULE_BREAK_LABEL}
          value={v.rulesBroken}
          onChange={(rulesBroken) => onChange({ rulesBroken })}
        />
      </Field>
      {conflicts.length > 0 && (
        <p className="text-gold-ink text-13 flex items-start gap-1.5" role="status" data-testid="rules-conflict">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          Rules followed says Yes, but {conflicts.join(", ")} {conflicts.length === 1 ? "is" : "are"} marked as broken.
        </p>
      )}
      {thesisConflict && (
        <p className="text-gold-ink text-13 flex items-start gap-1.5" role="status" data-testid="thesis-conflict">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          Rules followed says Yes, but the Generational thesis isn&apos;t written: Analytics counts it as Partial until it
          is.
        </p>
      )}
    </div>
  );
}

type PrepInfo = { date: string; exists: boolean; status: string | null; setups: SetupOption[] } | null;
const dayLabel = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/**
 * Was this trade one of the A Tier Setups in the prep for the day you opened it? Pick the line, or "Not in prep" (an
 * unplanned trade). Click your pick again to unmark. The day's prep is linked so you can check or write it.
 */
export function InPrepField({
  value: v,
  onChange,
  prep,
  stale,
}: {
  value: SystemFields;
  onChange: Change;
  prep: PrepInfo;
  /** the entry time was edited (manual trade): the day's prep is only known after a save */
  stale?: boolean;
}) {
  if (!prep) return null;
  if (stale)
    return (
      <Field label="In the prep?">
        <p className="text-muted-foreground text-13">You changed the entry time: save and reload to link this trade to that day&apos;s prep.</p>
      </Field>
    );
  // a row is matched by its id (rewording it keeps the pick), a line of the older text by its wording
  const isPick = (o: SetupOption) =>
    v.inPrep === true && (o.id ? v.prepSetupId === o.id : !v.prepSetupId && v.prepSetup === o.label);
  const lines = [...prep.setups];
  // picked earlier and no longer in that prep: still shown, as it was worded then
  if (v.inPrep && v.prepSetup && !lines.some(isPick)) lines.push({ id: v.prepSetupId, label: v.prepSetup });
  const none = { prepSetup: null, prepSetupId: null };
  const chip = (label: string, on: boolean, click: () => void, flag = false, key = label) => (
    <button
      key={key}
      type="button"
      aria-pressed={on}
      onClick={click}
      className={cn(
        "min-h-8 rounded-md border px-2.5 py-1 text-left text-xs transition-colors",
        on
          ? flag
            ? "border-gold-ink bg-gold-tint text-gold-ink"
            : "border-primary bg-primary text-primary-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
  const href = `/prep?date=${prep.date}`;
  return (
    <Field
      label={`In the prep for ${dayLabel(prep.date)}?`}
      hint={
        !prep.exists ? (
          <>
            No prep that day.{" "}
            <a href={href} className="text-primary hover:underline">
              Write it
            </a>
          </>
        ) : (
          <>
            {prep.setups.length ? "Pick the A Tier Setup it was. " : "That day's prep lists no A Tier Setups. "}
            <a href={href} className="text-primary hover:underline">
              Open the prep
            </a>
          </>
        )
      }
    >
      <div role="group" aria-label="In the prep" className="flex flex-wrap gap-1.5" data-testid="in-prep">
        {lines.map((l, i) => {
          const on = isPick(l);
          return chip(
            l.label,
            on,
            () => onChange(on ? { inPrep: null, ...none } : { inPrep: true, prepSetup: l.label, prepSetupId: l.id }),
            false,
            l.id ?? `${i}-${l.label}`,
          );
        })}
        {/* no lines to pick, or marked in the prep without one (e.g. before that day's prep listed setups) */}
        {(lines.length === 0 || (v.inPrep === true && !v.prepSetup)) &&
          chip("In the prep", v.inPrep === true && !v.prepSetup, () =>
            onChange({ inPrep: v.inPrep === true && !v.prepSetup ? null : true, ...none }),
          )}
        {chip("Not in prep", v.inPrep === false, () => onChange({ inPrep: v.inPrep === false ? null : false, ...none }), true)}
      </div>
    </Field>
  );
}
