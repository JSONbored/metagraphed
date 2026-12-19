import { useEffect, useRef, useState } from "react";
import { RangeControl } from "@jsonbored/ui-kit";
import {
  isAnalyticsConfigured,
  isAnalyticsOptedOut,
  optInAnalytics,
  optOutAnalytics,
} from "@/lib/analytics-identity";

type AnalyticsChoice = "on" | "off";

const ANALYTICS_CHOICES = [
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
] as const;

/**
 * Product-analytics opt-out control (#14206).
 *
 * Reflects posthog-js's own persisted consent state rather than a local
 * mirror, and re-reads it after an opt-in because a browser-level Do Not
 * Track / Global Privacy Control signal keeps consent opted-out regardless of
 * the toggle (posthog-js's `respect_dnt` wins over `opt_in_capturing`).
 * Renders nothing in builds without a PostHog token, where nothing is
 * collected either way.
 */
export function AnalyticsPreference() {
  const configured = isAnalyticsConfigured();
  const [choice, setChoice] = useState<AnalyticsChoice>("on");
  const requestRef = useRef(0);

  useEffect(() => {
    if (!configured) return;
    let cancelled = false;
    const request = ++requestRef.current;
    void isAnalyticsOptedOut().then((optedOut) => {
      if (cancelled || request !== requestRef.current) return;
      setChoice(optedOut ? "off" : "on");
    });
    return () => {
      cancelled = true;
    };
  }, [configured]);

  if (!configured) return null;

  const onChange = (next: AnalyticsChoice) => {
    const request = ++requestRef.current;
    setChoice(next);
    if (next === "off") {
      optOutAnalytics();
      return;
    }
    optInAnalytics();
    void isAnalyticsOptedOut().then((optedOut) => {
      if (request !== requestRef.current) return;
      setChoice(optedOut ? "off" : "on");
    });
  };

  return (
    <div className="flex flex-col gap-1">
      <span className="text-10 text-ink-muted">Product analytics</span>
      <RangeControl
        label="Product analytics"
        options={ANALYTICS_CHOICES}
        value={choice}
        onChange={onChange}
      />
      <span className="text-10 text-ink-muted">
        Turning off clears this browser&apos;s analytics identifier. Do Not Track and Global Privacy
        Control are always respected.
      </span>
    </div>
  );
}
