'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { formatInr } from '@/lib/commerce/money';
import { cn, pluralize } from '@/lib/utils';
import type { CustomerInsights, ConsideringRow, NoteSalesRow } from '@/lib/commerce/customers';

/**
 * The charts in the Customers section of the Sales page. They are plain HTML bars rather than an SVG chart: every row carries its
 * own numbers as text, so nothing depends on hovering (most admins are on a phone), and
 * a long note title wraps instead of being cut.
 *
 * One fill, the brand colour, for what sold; the predicted figure is an upright tick.
 */

const POSITIVE = 'bg-primary';

type Segment = { value: number; className: string; label: string };

/** One horizontal bar made of segments, scaled against `max`. A 2px gap separates segments. */
function StackBar({ segments, max, className }: { segments: Segment[]; max: number; className?: string }) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  const width = max > 0 ? (total / max) * 100 : 0;
  return (
    <div className={cn('h-2.5 w-full overflow-hidden rounded-full bg-muted', className)} aria-hidden>
      <div className="flex h-full gap-[2px]" style={{ width: `${width}%` }}>
        {segments
          .filter((segment) => segment.value > 0)
          .map((segment) => (
            <div
              key={segment.label}
              title={`${segment.label}: ${segment.value}`}
              className={cn('h-full first:rounded-l-full last:rounded-r-full', segment.className)}
              style={{ flexGrow: segment.value, flexBasis: 0 }}
            />
          ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 1. Expected earnings from the new notes on sale
// ---------------------------------------------------------------------------

export function ExpectedSalesCard({
  notes,
  repeatCustomers,
  newNoteDays,
  timezone,
}: {
  /** The paid notes that went on sale within `newNoteDays`. */
  notes: NoteSalesRow[];
  repeatCustomers: number;
  newNoteDays: number;
  timezone: string;
}) {
  const date = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: timezone });
  const rows = notes.map((note) => ({ ...note, expectedMinor: repeatCustomers * note.priceMinor }));
  const expected = rows.reduce((sum, row) => sum + row.expectedMinor, 0);
  const earned = rows.reduce((sum, row) => sum + row.revenueMinor, 0);

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>Expected from your new notes</CardTitle>
        <CardDescription className="mt-1.5">
          Paid notes on sale in the last {newNoteDays} days. Expected = your repeat customers today × the note&rsquo;s price, so it
          rises as more students buy again.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No paid note went on sale in the last {newNoteDays} days. Put one on sale and its expected earnings appear here.
          </p>
        ) : (
          <>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Expected</p>
              <p className="stat-value mt-1">{formatInr(expected)}</p>
              <p className="text-xs text-muted-foreground">
                {pluralize(repeatCustomers, 'repeat customer')} × {pluralize(rows.length, 'new note')} · earned so far {formatInr(earned)}
              </p>
            </div>
            <ol className="space-y-3">
              {rows.map((row) => (
                <li key={row.noteId}>
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span className="min-w-0">
                      {row.title}
                      <span className="block text-xs text-muted-foreground">
                        on sale {date.format(new Date(row.releasedAt))} · {formatInr(row.priceMinor)}
                        {row.viaBundle > 0 && ` · ${row.viaBundle} sold in bundles (not in earned)`}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                      <span className="text-sm font-medium text-foreground">{formatInr(row.revenueMinor)}</span>
                      <span className="block">of {formatInr(row.expectedMinor)} expected</span>
                    </span>
                  </div>
                  <StackBar
                    className="mt-1.5"
                    max={Math.max(row.expectedMinor, row.revenueMinor, 1)}
                    segments={[{ value: row.revenueMinor, className: POSITIVE, label: 'Earned' }]}
                  />
                </li>
              ))}
            </ol>
            {repeatCustomers === 0 && (
              <p className="text-xs text-muted-foreground">
                You have no repeat customers yet, so nothing is expected. This fills in as students buy a second time.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// 2. Considering buying: checkouts that didn't finish
// ---------------------------------------------------------------------------

const STATUS_COPY: Record<ConsideringRow['status'], { label: string; variant: 'secondary' | 'destructive' | 'warning' }> = {
  abandoned: { label: 'Closed checkout', variant: 'secondary' },
  failed: { label: 'Payment failed', variant: 'destructive' },
  pending: { label: 'Pending', variant: 'warning' },
};

export function ConsideringCard({
  considering,
  days,
  timezone,
}: {
  considering: CustomerInsights['considering'];
  days: number;
  timezone: string;
}) {
  const when = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: timezone });
  const parts = [
    { key: 'abandoned', value: considering.abandoned, label: 'closed the checkout' },
    { key: 'failed', value: considering.failed, label: 'payment failed' },
    { key: 'pending', value: considering.pending, label: 'still pending' },
  ].filter((part) => part.value > 0);

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>Considering buying</CardTitle>
        <CardDescription className="mt-1.5">
          Students who started paying in the last {days} days but didn&rsquo;t finish, and still don&rsquo;t own the notes.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {considering.total === 0 ? (
          <p className="text-sm text-muted-foreground">Nobody left a checkout unfinished in the last {days} days.</p>
        ) : (
          <>
            <p className="text-sm">
              <span className="font-medium tabular-nums">{pluralize(considering.total, 'student')}</span>
              <span className="text-muted-foreground"> · {parts.map((part) => `${part.value} ${part.label}`).join(' · ')}</span>
            </p>
            <ul className="divide-y divide-border">
              {considering.rows.map((row) => (
                <li key={row.userId} className="flex items-start justify-between gap-3 py-2.5 text-sm">
                  <div className="min-w-0">
                    <Link href={`/admin/users/${row.userId}`} className="hover:text-primary">
                      {row.name ?? row.email ?? 'Student'}
                    </Link>
                    <p className="truncate text-xs text-muted-foreground">{row.titles.join(', ') || '—'}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <Badge variant={STATUS_COPY[row.status].variant}>{STATUS_COPY[row.status].label}</Badge>
                    <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                      {formatInr(row.amountMinor)} · {when.format(new Date(row.at))}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
            {considering.total > considering.rows.length && (
              <p className="text-xs text-muted-foreground">
                Showing the {considering.rows.length} most recent. Filter Transactions by “Abandoned” or “Needs attention” for the rest.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// 3. Sales per note: predicted (repeat customers at release) vs actually sold
// ---------------------------------------------------------------------------

const NOTES_SHOWN = 10;

/** A bullet bar: the fill is what sold, the upright tick is what was predicted. */
function BulletBar({ sold, predicted, max }: { sold: number; predicted: number; max: number }) {
  const at = (value: number) => `${max > 0 ? Math.min(100, (value / max) * 100) : 0}%`;
  return (
    <div className="relative mt-1.5 h-2.5 w-full rounded-full bg-muted" aria-hidden>
      {sold > 0 && <div className={cn('h-full rounded-full', POSITIVE)} style={{ width: at(sold) }} title={`Sold: ${sold}`} />}
      <div
        className="absolute -top-1 h-[18px] w-[3px] -translate-x-1/2 rounded-full bg-foreground ring-2 ring-card"
        style={{ left: predicted === 0 ? '1.5px' : at(predicted) }}
        title={`Predicted: ${predicted}`}
      />
    </div>
  );
}

const COMPACT_SHOWN = 5;

/**
 * `compact` is the Overview's version: the five newest notes, one line each (title,
 * sold / predicted, the bar), and a link to the Sales page for the full card.
 */
export function NoteSalesCard({
  notes,
  timezone,
  compact = false,
}: {
  notes: NoteSalesRow[];
  timezone: string;
  compact?: boolean;
}) {
  const [all, setAll] = useState(false);
  const date = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: timezone });
  const shown = compact ? notes.slice(0, COMPACT_SHOWN) : all ? notes : notes.slice(0, NOTES_SHOWN);
  const max = Math.max(1, ...notes.map((note) => Math.max(note.sold, note.predicted)));
  const sold = notes.reduce((sum, note) => sum + note.sold, 0);
  const predicted = notes.reduce((sum, note) => sum + note.predicted, 0);

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-baseline justify-between gap-3">
          <CardTitle>Sales per note</CardTitle>
          {compact && (
            <Link href="/admin/sales" className="shrink-0 text-sm text-primary underline-offset-4 hover:underline">
              All notes
            </Link>
          )}
        </div>
        <CardDescription className="mt-1.5">
          {compact ? 'Sold vs predicted, newest first.' : 'Each paid note, newest first.'} Predicted = your repeat customers on the
          day it went on sale.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {notes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No paid notes are on sale yet.</p>
        ) : (
          <>
            <p className="text-sm">
              <span className="font-medium tabular-nums">{sold} sold</span>
              <span className="text-muted-foreground">
                {' '}against {predicted} predicted, across {pluralize(notes.length, 'paid note')}.
              </span>
            </p>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <li className="flex items-center gap-1.5">
                <span className={cn('inline-block h-2.5 w-4 rounded-full', POSITIVE)} aria-hidden />
                Sold
              </li>
              <li className="flex items-center gap-1.5">
                <span className="inline-block h-3.5 w-[3px] rounded-full bg-foreground" aria-hidden />
                Predicted
              </li>
            </ul>
            <ol className={compact ? 'space-y-3' : 'space-y-4'}>
              {shown.map((note) => {
                const gap = note.sold - note.predicted;
                const verdict = note.recent
                  ? 'selling now'
                  : note.sold === 0 && note.predicted === 0
                    ? 'no sales yet'
                    : gap === 0
                      ? 'on target'
                      : gap > 0
                        ? `${gap} above`
                        : `${-gap} below`;
                return (
                  <li key={note.noteId}>
                    <div className="flex items-baseline justify-between gap-3 text-sm">
                      <span className="min-w-0">
                        {note.title}
                        {!compact && (
                          <span className="block text-xs text-muted-foreground">
                            {note.subject} · on sale {date.format(new Date(note.releasedAt))} · {formatInr(note.priceMinor)}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                        <span className="text-sm font-medium text-foreground">
                          {note.sold} <span className="font-normal text-muted-foreground">/ {note.predicted}</span>
                        </span>
                        {!compact && <span className="block">{verdict}</span>}
                      </span>
                    </div>
                    <BulletBar sold={note.sold} predicted={note.predicted} max={max} />
                    {!compact && (
                      <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                        Expected {formatInr(note.predicted * note.priceMinor)} · earned {formatInr(note.revenueMinor)}
                        {note.viaBundle > 0 && ` · ${note.viaBundle} sold in bundles (not in earned)`}
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>
            {compact && notes.length > COMPACT_SHOWN && (
              <p className="text-xs text-muted-foreground">
                Latest {COMPACT_SHOWN} of {notes.length} paid notes.
              </p>
            )}
            {!compact && notes.length > NOTES_SHOWN && (
              <button
                type="button"
                onClick={() => setAll((value) => !value)}
                className="text-sm text-primary underline-offset-4 hover:underline"
              >
                {all ? 'Show the latest 10' : `Show all ${notes.length} notes`}
              </button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
