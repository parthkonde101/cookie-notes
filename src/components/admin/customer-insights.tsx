'use client';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { formatInr } from '@/lib/commerce/money';
import { cn, pluralize } from '@/lib/utils';
import type { CustomerInsights, ConsideringRow, NoteSales, SubjectForecast } from '@/lib/commerce/customers';
import { setSubjectForecastAction } from '@/app/admin/_actions/forecast';

/**
 * The charts in the Customers section of the Sales page. They are plain HTML bars rather than an SVG chart: every row carries its
 * own numbers as text, so nothing depends on hovering (most admins are on a phone), and
 * a long note title wraps instead of being cut.
 *
 * Sales per note uses two shades of the brand colour on one bar: solid for what sold, light
 * for what is still expected, so the bar's full length is the note's expected total.
 */

const POSITIVE = 'bg-primary';
const EXPECTED = 'bg-primary/35';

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
// 1. Considering buying: checkouts that didn't finish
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
          Students who started paying in the last {days} days, didn&rsquo;t finish, and haven&rsquo;t bought any of those notes since.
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
// 2. Sales per note: sold, studying, and expected from existing customers
// ---------------------------------------------------------------------------

const NOTES_SHOWN = 10;
const COMPACT_SHOWN = 5;

/** "Buy-again rate 43%: …" — or the assumption in use. */
function rateSentence(sales: NoteSales): string {
  if (sales.customers === 0) return 'No customers yet, so no further sales are expected.';
  if (sales.rate === null) {
    return 'No buying history yet, so every customer is expected to buy each note they don’t own. This updates as they buy or pass on notes.';
  }
  return `Buy-again rate ${Math.round(sales.rate * 100)}%: after their first purchase, customers bought ${sales.boughtAgain} of the ${pluralize(sales.chances, 'other note')} open to them for over a week.`;
}

/** One checkbox per subject: predictions on or off (off once its exam is over). */
function SubjectForecastToggles({ subjects }: { subjects: SubjectForecast[] }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  // The tick moves at once; the page's figures follow when the refresh lands. A failed save
  // puts the tick back. Cleared whenever fresh figures arrive from the server.
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setShown({}), [subjects]);

  function toggle(subject: SubjectForecast, enabled: boolean) {
    setBusy(subject.id);
    setShown((current) => ({ ...current, [subject.id]: !enabled }));
    startTransition(async () => {
      const result = await setSubjectForecastAction(subject.id, enabled);
      if (result.ok) {
        toast.success(result.message ?? 'Saved.');
        router.refresh();
      } else {
        toast.error(result.error);
        setShown((current) => {
          const next = { ...current };
          delete next[subject.id];
          return next;
        });
      }
      setBusy(null);
    });
  }

  return (
    <fieldset className="rounded-md border border-border p-3">
      <legend className="px-1 text-xs font-medium text-muted-foreground">Predict sales for</legend>
      <ul className="space-y-2">
        {subjects.map((entry) => {
          const subject = { ...entry, paused: shown[entry.id] ?? entry.paused };
          return (
            <li key={subject.id}>
              <label className="flex cursor-pointer items-start gap-2.5 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-[hsl(var(--primary))]"
                  checked={!subject.paused}
                  disabled={busy === subject.id}
                  onChange={(event) => toggle(subject, event.target.checked)}
                />
                <span className="min-w-0">
                  {subject.name}
                  <span className="block text-xs text-muted-foreground">
                    {subject.paused ? 'Off · nothing more expected from its notes' : pluralize(subject.notes, 'paid note')}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">Untick a subject once its exam is over. Its sales still count.</p>
    </fieldset>
  );
}

/**
 * Each paid note: how many bought it, how many of them are studying it, and how many more existing
 * customers are expected to buy it (customers who don't own it × the buy-again rate). `compact` is the
 * Overview's version: the five newest notes and a link to the Sales page, without the subject toggles.
 */
export function NoteSalesCard({
  sales,
  timezone,
  compact = false,
}: {
  sales: NoteSales;
  timezone: string;
  compact?: boolean;
}) {
  const [all, setAll] = useState(false);
  const date = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: timezone });
  const notes = sales.notes;
  const shown = compact ? notes.slice(0, COMPACT_SHOWN) : all ? notes : notes.slice(0, NOTES_SHOWN);
  const max = Math.max(1, ...notes.map((note) => note.sold + note.expectedMore));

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
          Who bought each note, how many of them are studying it, and how many more customers are expected to buy it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {notes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No paid notes are on sale yet.</p>
        ) : (
          <>
            <p className="text-sm">
              <span className="font-medium tabular-nums">{sales.soldTotal} sold</span>
              <span className="text-muted-foreground">
                {' '}· {sales.studyingTotal} studying · {sales.expectedMoreTotal} more expected ({formatInr(sales.expectedMoreMinor)}) ·{' '}
                {pluralize(sales.customers, 'customer')}
              </span>
            </p>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <li className="flex items-center gap-1.5">
                <span className={cn('inline-block h-2.5 w-4 rounded-full', POSITIVE)} aria-hidden />
                Sold
              </li>
              <li className="flex items-center gap-1.5">
                <span className={cn('inline-block h-2.5 w-4 rounded-full', EXPECTED)} aria-hidden />
                Expected more
              </li>
            </ul>
            <ol className={compact ? 'space-y-3' : 'space-y-4'}>
              {shown.map((note) => (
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
                      <span className="text-sm font-medium text-foreground">{note.sold} sold</span>
                      {note.paused ? ' · predictions off' : note.expectedMore > 0 ? ` · +${note.expectedMore}` : ''}
                      {!compact && !note.paused && note.expectedMore > 0 && (
                        <span className="block">+{formatInr(note.expectedMoreMinor)} expected</span>
                      )}
                    </span>
                  </div>
                  <StackBar
                    className="mt-1.5"
                    max={max}
                    segments={[
                      { value: note.sold, className: POSITIVE, label: 'Sold' },
                      { value: note.expectedMore, className: EXPECTED, label: 'Expected more' },
                    ]}
                  />
                  {note.sold > 0 && (
                    <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                      {note.studying} of {note.sold} {note.sold === 1 ? 'buyer has' : 'buyers have'} opened it since buying (
                      {Math.round((note.studying / note.sold) * 100)}%)
                    </p>
                  )}
                </li>
              ))}
            </ol>
            <p className="text-xs text-muted-foreground">
              {compact && notes.length > COMPACT_SHOWN ? `Latest ${COMPACT_SHOWN} of ${notes.length} paid notes. ` : ''}
              {rateSentence(sales)}
            </p>
            {!compact && notes.length > NOTES_SHOWN && (
              <button
                type="button"
                onClick={() => setAll((value) => !value)}
                className="text-sm text-primary underline-offset-4 hover:underline"
              >
                {all ? 'Show the latest 10' : `Show all ${notes.length} notes`}
              </button>
            )}
            {!compact && sales.subjects.length > 0 && <SubjectForecastToggles subjects={sales.subjects} />}
          </>
        )}
      </CardContent>
    </Card>
  );
}
