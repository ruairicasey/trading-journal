"use client";

import { AlertTriangle } from "lucide-react";
import {
  A_TIER_CRITERIA,
  A_TIER_LABEL,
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

/** A Tier Criteria, trade type, reacting or predicting, order type. */
export function CriteriaFields({
  value: v,
  onChange,
  detectedOrderType,
  entryTime,
  since,
}: {
  value: SystemFields;
  onChange: Change;
  detectedOrderType: "limit" | "market" | null;
  /** for the setup tier of a trade with no criteria ticked (setupTier) */
  entryTime: number | null;
  since: number | null;
}) {
  const shownOrder = v.orderType ?? detectedOrderType;
  const tier = setupTier(v.aTierCriteria.length, entryTime, since);
  return (
    <div className="grid gap-4" data-testid="criteria-fields">
      <Field
        label={`A Tier Criteria met (${v.aTierCriteria.length} of ${A_TIER_CRITERIA.length})`}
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
          list={A_TIER_CRITERIA}
          labels={A_TIER_LABEL}
          value={v.aTierCriteria}
          onChange={(aTierCriteria) => onChange({ aTierCriteria })}
        />
      </Field>
      <Field label="Trade type">
        <ChipSelect
          aria-label="Trade type"
          options={TRADE_STYLES.map((k) => ({ value: k, label: TRADE_STYLE_LABEL[k] }))}
          value={v.tradeStyle}
          onChange={(tradeStyle) => onChange({ tradeStyle })}
        />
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
}: {
  value: SystemFields;
  onChange: Change;
  /** planned reward:risk from entry, stop and target (null when one is missing) */
  rr: number | null;
  hasStop: boolean;
  rulesFollowed: RulesVerdict | null;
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
    </div>
  );
}
