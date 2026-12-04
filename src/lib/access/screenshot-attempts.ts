import 'server-only';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '@/generated/prisma/client';

/**
 * Screenshot attempts, as the note reader reports them.
 *
 * The reader raises its screenshot shield — and reports one of these signals —
 * when Cmd/Win+Shift is held, an Xbox Game Bar shortcut (Win+G, Win+Alt+R,
 * Win+Alt+G) is used on Windows, or PrintScreen is pressed (see
 * `note-viewer.tsx`).
 * They are stored as ordinary `SUSPICIOUS_ACTIVITY` events, so nothing here
 * needs a migration.
 *
 * Only the shield signals count. The reader may also report
 * `screenshot_shortcut` when the final 3/4/5/S key reaches the page, but the
 * shield was already raised for that same attempt, so counting both would
 * count it twice.
 *
 * These are attempts, not proof: a browser cannot see a screenshot being
 * taken, and Cmd+Shift is also part of ordinary shortcuts such as Cmd+Shift+T.
 */
export const SCREENSHOT_SIGNALS = ['screenshot_keys', 'game_bar', 'print_screen'] as const;

export type ScreenshotSignal = (typeof SCREENSHOT_SIGNALS)[number];

const SIGNAL_LABELS: Record<ScreenshotSignal, string> = {
  screenshot_keys: 'Cmd/Win + Shift',
  game_bar: 'Xbox Game Bar',
  print_screen: 'PrintScreen',
};

/** Matches every screenshot-attempt event, optionally for some users only. */
export function screenshotAttemptWhere(userIds?: string[]): Prisma.ActivityEventWhereInput {
  return {
    type: 'SUSPICIOUS_ACTIVITY',
    OR: SCREENSHOT_SIGNALS.map((signal) => ({ metadata: { path: ['signal'], equals: signal } })),
    ...(userIds ? { userId: { in: userIds } } : {}),
  };
}

export interface ScreenshotSummary {
  count: number;
  lastAt: Date;
}

/** Attempt counts for a page of users, in one query. */
export async function screenshotSummaries(
  userIds: string[],
): Promise<Map<string, ScreenshotSummary>> {
  if (userIds.length === 0) return new Map();

  const rows = await prisma.activityEvent.groupBy({
    by: ['userId'],
    where: screenshotAttemptWhere(userIds),
    _count: { _all: true },
    _max: { createdAt: true },
  });

  const summaries = new Map<string, ScreenshotSummary>();
  for (const row of rows) {
    if (!row.userId || !row._max.createdAt) continue;
    summaries.set(row.userId, { count: row._count._all, lastAt: row._max.createdAt });
  }
  return summaries;
}

/** Every user with at least one attempt — for the "Screenshot attempts" filter. */
export async function usersWithScreenshotAttempts(): Promise<string[]> {
  const rows = await prisma.activityEvent.findMany({
    where: screenshotAttemptWhere(),
    distinct: ['userId'],
    select: { userId: true },
  });
  return rows.flatMap((row) => (row.userId ? [row.userId] : []));
}

export interface ScreenshotAttempt {
  id: string;
  createdAt: Date;
  keys: string;
  noteId: string | null;
  noteTitle: string | null;
  platform: string;
}

/** Just enough of the user agent to tell a Mac from a Windows PC. */
function platformFromUserAgent(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device';
  if (/iPhone|iPad/i.test(userAgent)) return 'iPhone / iPad';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Mac OS X|Macintosh/i.test(userAgent)) return 'Mac';
  if (/Windows/i.test(userAgent)) return 'Windows';
  if (/Linux|CrOS/i.test(userAgent)) return 'Linux / Chromebook';
  return 'Unknown device';
}

/** One user's most recent attempts, newest first, with the note each was on. */
export async function recentScreenshotAttempts(
  userId: string,
  take = 20,
): Promise<{ attempts: ScreenshotAttempt[]; total: number }> {
  const where = screenshotAttemptWhere([userId]);
  const [rows, total] = await Promise.all([
    prisma.activityEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        createdAt: true,
        metadata: true,
        noteId: true,
        userAgent: true,
        note: { select: { title: true } },
      },
    }),
    prisma.activityEvent.count({ where }),
  ]);

  const attempts = rows.map((row) => {
    const signal = (row.metadata as { signal?: string } | null)?.signal as ScreenshotSignal | undefined;
    return {
      id: row.id,
      createdAt: row.createdAt,
      keys: (signal && SIGNAL_LABELS[signal]) ?? 'Unknown',
      noteId: row.noteId,
      noteTitle: row.note?.title ?? null,
      platform: platformFromUserAgent(row.userAgent),
    };
  });
  return { attempts, total };
}
