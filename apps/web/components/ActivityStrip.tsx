"use client";
// The activity strip — the last 90 days as spikes colored by category ink,
// daily root seals as bronze ticks beneath the baseline. Homepage only,
// never chrome.
//
// Spec deviation, documented: the spec asks for a build-time SVG, but the
// site is a static export whose data lives client-side in Firestore, so
// the strip draws once at load. Counts come from /api/figures.json, which
// tallies every entry server-side. It used to count the newest 500 records
// in the browser; when the classifier recovered in December 2026 the newest
// 500 all fell within three days and three months of history drew as empty.
// If the endpoint cannot be read it falls back to that window, and the
// caption says which it is showing — no silent caps.
//
// Height is the square root of the day's count, and the caption says so.
// Daily volume rose roughly twentyfold when classification capacity was
// restored, which is a change in the register's sensitivity rather than in
// the world; on a linear scale every earlier day would draw as a sliver.
//
// Target size (WCAG 2.5.8): day links are narrower than 24px by the
// nature of a 90-column strip; every day they link to is equally
// reachable through the feed's day-address pagination, which satisfies
// the criterion's equivalent-control exception. Only days with content
// are links at all.
import { useEffect, useState } from "react";
import { recentEvents, allRoots } from "@/lib/queries";
import { utcDay } from "@/lib/format";
import { Glyph } from "./Glyph";
import type { Category } from "@agent-civilizations/schema";

const DAYS = 90;
const WINDOW = 500;
const CATS: Category[] = ["coordination", "security", "community", "speculative"];

interface DayBucket {
  day: string;
  counts: Record<Category, number>;
  sealed: boolean;
}

type Daily = Array<{ day: string } & Record<Category, number>>;

async function dailyFromFigures(): Promise<Daily | null> {
  try {
    const r = await fetch("/api/figures.json");
    if (!r.ok) return null;
    const j = (await r.json()) as { daily?: Daily };
    return Array.isArray(j.daily) && j.daily.length ? j.daily : null;
  } catch {
    return null;
  }
}

export function ActivityStrip() {
  const [buckets, setBuckets] = useState<DayBucket[] | null>(null);
  const [complete, setComplete] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [daily, roots] = await Promise.all([dailyFromFigures(), allRoots()]);
        const events = daily ? [] : await recentEvents(WINDOW);
        if (cancelled) return;
        const sealedDays = new Set(roots.map((r) => r.id));
        const today = new Date();
        const out: DayBucket[] = [];
        for (let i = DAYS - 1; i >= 0; i--) {
          const d = new Date(today.getTime() - i * 86400_000);
          const day = d.toISOString().slice(0, 10);
          out.push({
            day,
            counts: { coordination: 0, security: 0, community: 0, speculative: 0 },
            sealed: sealedDays.has(day),
          });
        }
        const index = new Map(out.map((b) => [b.day, b]));
        if (daily) {
          for (const d of daily) {
            const b = index.get(d.day);
            if (b) for (const c of CATS) b.counts[c] = d[c] ?? 0;
          }
        } else {
          for (const e of events) {
            const b = index.get(utcDay(e.recordedAt));
            if (b) b.counts[e.category]++;
          }
        }
        setComplete(Boolean(daily));
        setBuckets(out);
      } catch {
        if (!cancelled) setBuckets([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!buckets || buckets.length === 0) return null;

  const total = (b: DayBucket) => CATS.reduce((s, c) => s + b.counts[c], 0);
  const maxRoot = Math.sqrt(Math.max(1, ...buckets.map(total)));
  const W = 900;
  const H = 96;
  const baseline = 78;
  const slot = W / DAYS;
  const barW = Math.max(2, slot - 2);

  return (
    <figure className="activity-strip">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        aria-label={`Event activity over the last ${DAYS} days; each active day links to its page in the register`}
        preserveAspectRatio="none"
      >
        <line
          x1="0"
          y1={baseline}
          x2={W}
          y2={baseline}
          stroke="var(--rule)"
          strokeWidth="1"
        />
        {buckets.map((b, i) => {
          const dayTotal = total(b);
          const x = i * slot;
          let y = baseline;
          // The bar's height is √total; its segments split that height by
          // each category's share of the day.
          const barH = dayTotal ? (Math.sqrt(dayTotal) / maxRoot) * (baseline - 8) : 0;
          const segments = CATS.filter((c) => b.counts[c] > 0).map((c) => {
            const h = Math.max(2, (b.counts[c] / dayTotal) * barH);
            y -= h;
            return (
              <rect
                key={c}
                x={x}
                y={y}
                width={barW}
                height={h}
                fill={`var(--cat-${c})`}
              />
            );
          });
          const seal = b.sealed ? (
            <rect
              x={x}
              y={baseline + 4}
              width={barW}
              height={5}
              fill="var(--seal)"
            />
          ) : null;
          // Quiet, unsealed days are not links — a focus stop with nothing
          // behind it is a trap, not a control.
          if (dayTotal === 0 && !b.sealed) {
            return <g key={b.day}>{segments}</g>;
          }
          return (
            <a
              key={b.day}
              href={`/?until=${b.day}`}
              aria-label={`${b.day}: ${dayTotal} ${dayTotal === 1 ? "event" : "events"}${b.sealed ? ", sealed" : ""}`}
            >
              {/* full-column hit area so the link has real geometry */}
              <rect x={x} y="0" width={slot} height={H} fill="transparent" />
              {segments}
              {seal}
            </a>
          );
        })}
      </svg>
      <figcaption>
        <span className="mono dim strip-caption">
          LAST {DAYS} DAYS · {complete ? "ALL RECORDS" : `LATEST ${WINDOW} RECORDS ONLY`} · HEIGHT ∝ √ENTRIES ·
          BRONZE TICKS MARK SEALED ROOTS
        </span>
        <span className="strip-legend" aria-hidden="true">
          {CATS.map((c) => (
            <span key={c} className={`cat-label ${c}`}>
              <span className="glyph">
                <Glyph category={c} filled />
              </span>
              {c.toUpperCase()}
            </span>
          ))}
        </span>
      </figcaption>
    </figure>
  );
}
