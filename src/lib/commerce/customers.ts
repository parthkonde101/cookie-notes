import 'server-only';
import { prisma } from '@/lib/prisma';

/**
 * Who buys, who comes back, who is thinking about it, and who stopped — for the
 * "Customers" section of the Sales page. Every figure is computed in the database
 * from recorded orders and purchase grants, over STUDENT accounts only (an admin's
 * test purchase is never a customer).
 *
 *   Customer           a student with at least one order that is still a sale
 *                      (PAID or PARTIALLY_REFUNDED). A fully refunded buyer is not one.
 *   Repeat customer    a customer with two or more such orders. A bundle is one order,
 *                      so buying five notes at once is not "coming back".
 *   Owns every note    a customer who holds an active purchase of every paid note on sale.
 *   Paid note          a note that is for sale (`isPaid`) and published. Its release date
 *                      is when it went on sale: publication, or the switch to paid if later.
 *   Lost customer      a customer who has not bought any paid note released after their
 *                      last purchase, counting only notes out for at least
 *                      LOST_AFTER_DAYS — a note out for two days has not been skipped yet.
 *   Considering        a student who opened a checkout in the last CONSIDERING_DAYS days
 *                      that did not complete (abandoned, cancelled, failed or still
 *                      pending) and who owns none of the notes that were in it. Buying any
 *                      of them afterwards — alone, or in a bundle — takes them off the list.
 *   Sales per note and expected sales: see `noteSales` and `projectNoteSales` below.
 */

export const LOST_AFTER_DAYS = 7;
export const CONSIDERING_DAYS = 30;
const CONSIDERING_LISTED = 8;

const SALE = `('PAID', 'PARTIALLY_REFUNDED')`;

/**
 * When note `n` went on sale: when it was published or, for a note that was made paid
 * later, when an admin last switched it to paid (the NOTE_PRICE_CHANGED audit entry),
 * whichever is later. GREATEST ignores the NULL when there is no such entry.
 */
const RELEASED = `GREATEST(
  COALESCE(n."publishedAt", n."createdAt"),
  (SELECT max(a."createdAt") FROM audit_logs a
    WHERE a.action = 'NOTE_PRICE_CHANGED' AND a."targetId" = n.id
      AND a.metadata->'to'->>'mode' = 'PAID' AND COALESCE(a.metadata->'from'->>'mode', '') <> 'PAID')
)`;
const UNFINISHED = ['CREATED', 'PENDING', 'FAILED', 'CANCELLED'] as const;

export interface ConsideringRow {
  userId: string;
  name: string | null;
  email: string | null;
  titles: string[];
  amountMinor: number;
  status: 'abandoned' | 'failed' | 'pending';
  at: string;
}

export interface CustomerInsights {
  customers: number;
  repeatCustomers: number;
  ownAll: number;
  paidNotes: number;
  lost: number;
  /** Customers who have a newer note they have not bought, but it is still recent. */
  undecided: number;
  considering: { total: number; abandoned: number; failed: number; pending: number; rows: ConsideringRow[] };
}

export async function customerInsights(now: Date = new Date()): Promise<CustomerInsights> {
  const lostCutoff = new Date(now.getTime() - LOST_AFTER_DAYS * 86_400_000);
  const consideringSince = new Date(now.getTime() - CONSIDERING_DAYS * 86_400_000);

  const [summary, considering] = await Promise.all([
    // One row: the customer counts.
    prisma.$queryRawUnsafe<
      { customers: bigint; repeat: bigint; own_all: bigint; paid_notes: bigint; lost: bigint; undecided: bigint }[]
    >(
      `
      WITH paid_notes AS (
        SELECT id, ${RELEASED} AS released
        FROM notes n WHERE n."isPaid" = true AND n.status = 'PUBLISHED'
      ),
      customers AS (
        SELECT o."userId" AS id, count(*) AS orders, max(o."paidAt") AS last_paid
        FROM orders o JOIN users u ON u.id = o."userId" AND u.role = 'STUDENT'
        WHERE o.status IN ${SALE} AND o."paidAt" IS NOT NULL
        GROUP BY o."userId"
      ),
      owned AS (
        SELECT DISTINCT g."userId", g."noteId"
        FROM purchase_grants g JOIN paid_notes p ON p.id = g."noteId"
        WHERE g."revokedAt" IS NULL
      ),
      missed AS (
        SELECT c.id,
               bool_or(p.released < $1) AS missed_old,
               bool_or(p.released >= $1) AS missed_recent
        FROM customers c
        JOIN paid_notes p ON p.released > c.last_paid
        WHERE NOT EXISTS (SELECT 1 FROM owned w WHERE w."userId" = c.id AND w."noteId" = p.id)
        GROUP BY c.id
      )
      SELECT
        (SELECT count(*) FROM customers) AS customers,
        (SELECT count(*) FROM customers WHERE orders >= 2) AS repeat,
        (SELECT count(*) FROM paid_notes) AS paid_notes,
        (SELECT count(*) FROM customers c
           WHERE (SELECT count(*) FROM paid_notes) > 0
             AND (SELECT count(*) FROM owned w WHERE w."userId" = c.id) = (SELECT count(*) FROM paid_notes)) AS own_all,
        (SELECT count(*) FROM missed WHERE missed_old) AS lost,
        (SELECT count(*) FROM missed WHERE NOT missed_old AND missed_recent) AS undecided
      `,
      lostCutoff,
    ),

    // Unfinished checkouts in the window, from students who have bought none of what was in them.
    prisma.$queryRawUnsafe<
      { user_id: string; name: string | null; email: string | null; status: string; amount: number; at: Date; titles: string[] }[]
    >(
      `
      WITH attempts AS (
        SELECT o.id, o."userId", o.status, o."amountMinor", o."createdAt"
        FROM orders o JOIN users u ON u.id = o."userId" AND u.role = 'STUDENT'
        WHERE o.status IN (${UNFINISHED.map((s) => `'${s}'`).join(', ')})
          AND o."createdAt" >= $1
      ),
      -- Bought none of it since: owning even one note from the checkout means they bought.
      still_wanted AS (
        SELECT a.*
        FROM attempts a
        WHERE NOT EXISTS (
          SELECT 1
          FROM order_items oi, jsonb_array_elements(COALESCE(oi.contents, '[]'::jsonb)) AS item
          JOIN purchase_grants g ON g."noteId" = item->>'noteId' AND g."revokedAt" IS NULL
          WHERE oi."orderId" = a.id AND g."userId" = a."userId"
        )
      ),
      latest AS (
        SELECT DISTINCT ON (s."userId") s.*
        FROM still_wanted s
        ORDER BY s."userId", s."createdAt" DESC
      )
      SELECT l."userId" AS user_id, u.name, u.email, l.status, l."amountMinor" AS amount, l."createdAt" AS at,
             COALESCE((SELECT array_agg(oi.title ORDER BY oi."createdAt") FROM order_items oi WHERE oi."orderId" = l.id), '{}') AS titles
      FROM latest l JOIN users u ON u.id = l."userId"
      ORDER BY l."createdAt" DESC
      `,
      consideringSince,
    ),

  ]);

  const counts = summary[0];
  const statusOf = (status: string): ConsideringRow['status'] =>
    status === 'FAILED' ? 'failed' : status === 'PENDING' ? 'pending' : 'abandoned';
  const consideringRows: ConsideringRow[] = considering.map((row) => ({
    userId: row.user_id,
    name: row.name,
    email: row.email,
    titles: row.titles ?? [],
    amountMinor: Number(row.amount),
    status: statusOf(row.status),
    at: row.at.toISOString(),
  }));
  const tally = (status: ConsideringRow['status']) => consideringRows.filter((row) => row.status === status).length;

  return {
    customers: Number(counts?.customers ?? 0),
    repeatCustomers: Number(counts?.repeat ?? 0),
    ownAll: Number(counts?.own_all ?? 0),
    paidNotes: Number(counts?.paid_notes ?? 0),
    lost: Number(counts?.lost ?? 0),
    undecided: Number(counts?.undecided ?? 0),
    considering: {
      total: consideringRows.length,
      abandoned: tally('abandoned'),
      failed: tally('failed'),
      pending: tally('pending'),
      rows: consideringRows.slice(0, CONSIDERING_LISTED),
    },
  };
}

export interface NoteSalesRow {
  noteId: string;
  title: string;
  subject: string;
  releasedAt: string;
  priceMinor: number;
  /** Students who own it now through a purchase that was not refunded (alone or in a bundle). */
  sold: number;
  /** …of whom have opened it at least once since buying it. */
  studying: number;
  /** The note's subject has predictions switched off: nothing further is expected from it. */
  paused: boolean;
  /** Customers who do not own it yet. */
  candidates: number;
  /** round(candidates × buy-again rate): further sales expected from existing customers. */
  expectedMore: number;
  /** expectedMore × price. */
  expectedMoreMinor: number;
}

export interface SubjectForecast {
  id: string;
  name: string;
  notes: number;
  paused: boolean;
}

export interface NoteSales {
  notes: NoteSalesRow[];
  /** Subjects that have paid notes on sale, with whether their predictions are switched off. */
  subjects: SubjectForecast[];
  /** Students who own at least one note through a purchase that was not refunded. */
  customers: number;
  /** Times a customer bought another paid note after their first order… */
  boughtAgain: number;
  /** …out of the chances they had: other paid notes open to them for at least LOST_AFTER_DAYS. */
  chances: number;
  /** boughtAgain ÷ chances, or null with no chances yet. */
  rate: number | null;
  /** The rate the estimate used: `rate`, or 1 (every customer buys) while there is no history. */
  rateUsed: number;
  soldTotal: number;
  studyingTotal: number;
  expectedMoreTotal: number;
  expectedMoreMinor: number;
}

export interface PaidNoteInput {
  id: string;
  title: string;
  subjectId: string;
  subject: string;
  priceMinor: number;
  released: Date;
}

export interface OwnershipInput {
  userId: string;
  noteId: string;
  orderId: string;
  paidAt: Date;
}

export interface ProjectionOptions {
  /** Subjects whose notes expect no further sales (the exam is over). */
  pausedSubjects?: Iterable<string>;
  /** Owners who opened the note since buying it: (userId, noteId) pairs. */
  readers?: { userId: string; noteId: string }[];
}

/**
 * The sales projection, as plain arithmetic so it can be checked by hand.
 *
 *   Customer      a student who owns at least one note through a purchase that was not refunded.
 *   First order   a customer's earliest such order (by payment time). Its notes are how they
 *                 arrived; every other paid note is a chance to buy again.
 *   Chance        a (customer, other paid note) pair. It counts once the note has been open to
 *                 them for LOST_AFTER_DAYS — from the later of their first purchase and the
 *                 note going on sale — or as soon as they buy it. A note out for two days has
 *                 not been passed over yet.
 *   Buy-again rate  chances taken ÷ chances. With no chances yet it is not known, and every
 *                 customer is assumed to buy each note they do not own (rate 100%).
 *   Expected more  for each paid note: round(customers who do not own it × rate). Its money is
 *                 that × the note's price. Totals are the sums of the rows, so they add up.
 *   Paused subject  an admin switched its predictions off (its exam is over). Its notes expect
 *                 nothing more, and they are left out of the buy-again rate too — students not
 *                 buying a note whose exam has passed says nothing about the notes still selling.
 *                 Their sales still count in "sold".
 *   Studying      buyers who have opened the note at least once since buying it.
 */
export function projectNoteSales(
  paidNotes: PaidNoteInput[],
  ownership: OwnershipInput[],
  now: Date = new Date(),
  options: ProjectionOptions = {},
): NoteSales {
  const settledBefore = now.getTime() - LOST_AFTER_DAYS * 86_400_000;
  const paused = new Set(options.pausedSubjects ?? []);
  const reading = new Set((options.readers ?? []).map((pair) => `${pair.userId}|${pair.noteId}`));

  // Each customer's first order and every note they own.
  const byCustomer = new Map<string, { firstOrder: string; firstPaid: number; owned: Set<string>; firstNotes: Set<string> }>();
  for (const row of ownership) {
    const paid = row.paidAt.getTime();
    let entry = byCustomer.get(row.userId);
    if (!entry) {
      entry = { firstOrder: row.orderId, firstPaid: paid, owned: new Set(), firstNotes: new Set() };
      byCustomer.set(row.userId, entry);
    }
    if (paid < entry.firstPaid || (paid === entry.firstPaid && row.orderId < entry.firstOrder)) {
      entry.firstOrder = row.orderId;
      entry.firstPaid = paid;
    }
    entry.owned.add(row.noteId);
  }
  for (const row of ownership) {
    const entry = byCustomer.get(row.userId)!;
    if (row.orderId === entry.firstOrder) entry.firstNotes.add(row.noteId);
  }

  let boughtAgain = 0;
  let chances = 0;
  for (const entry of byCustomer.values()) {
    for (const note of paidNotes) {
      if (paused.has(note.subjectId)) continue;
      if (entry.firstNotes.has(note.id)) continue;
      if (entry.owned.has(note.id)) {
        boughtAgain += 1;
        chances += 1;
      } else if (Math.max(entry.firstPaid, note.released.getTime()) <= settledBefore) {
        chances += 1;
      }
    }
  }
  const rate = chances > 0 ? boughtAgain / chances : null;
  const rateUsed = rate ?? 1;
  const customers = byCustomer.size;

  const notes: NoteSalesRow[] = paidNotes
    .slice()
    .sort((x, y) => y.released.getTime() - x.released.getTime() || x.title.localeCompare(y.title))
    .map((note) => {
      let sold = 0;
      let studying = 0;
      for (const [userId, entry] of byCustomer) {
        if (!entry.owned.has(note.id)) continue;
        sold += 1;
        if (reading.has(`${userId}|${note.id}`)) studying += 1;
      }
      const candidates = customers - sold;
      const isPaused = paused.has(note.subjectId);
      const expectedMore = isPaused ? 0 : Math.round(candidates * rateUsed);
      return {
        noteId: note.id,
        title: note.title,
        subject: note.subject,
        releasedAt: note.released.toISOString(),
        priceMinor: note.priceMinor,
        sold,
        studying,
        paused: isPaused,
        candidates,
        expectedMore,
        expectedMoreMinor: expectedMore * note.priceMinor,
      };
    });

  const subjects = new Map<string, SubjectForecast>();
  for (const note of paidNotes) {
    const subject = subjects.get(note.subjectId) ?? { id: note.subjectId, name: note.subject, notes: 0, paused: paused.has(note.subjectId) };
    subject.notes += 1;
    subjects.set(note.subjectId, subject);
  }

  return {
    notes,
    subjects: [...subjects.values()].sort((x, y) => x.name.localeCompare(y.name)),
    customers,
    boughtAgain,
    chances,
    rate,
    rateUsed,
    soldTotal: notes.reduce((sum, row) => sum + row.sold, 0),
    studyingTotal: notes.reduce((sum, row) => sum + row.studying, 0),
    expectedMoreTotal: notes.reduce((sum, row) => sum + row.expectedMore, 0),
    expectedMoreMinor: notes.reduce((sum, row) => sum + row.expectedMoreMinor, 0),
  };
}

/** Where the subjects with predictions switched off are kept (the `settings` table). */
export const PAUSED_SUBJECTS_SETTING = 'sales.forecast.pausedSubjects';

export async function pausedForecastSubjects(): Promise<string[]> {
  const row = await prisma.setting.findUnique({ where: { key: PAUSED_SUBJECTS_SETTING } });
  return Array.isArray(row?.value) ? row.value.filter((id): id is string => typeof id === 'string') : [];
}

/** Every paid note on sale, newest first, with what it sold, who is studying it, and what it is still expected to sell. */
export async function noteSales(now: Date = new Date()): Promise<NoteSales> {
  const [notes, ownership, readers, pausedSubjects] = await Promise.all([
    prisma.$queryRawUnsafe<{ id: string; title: string; subject_id: string; subject: string; price: number; released: Date }[]>(
      `
      SELECT n.id, n.title, s.id AS subject_id, s.name AS subject, n."priceMinor" AS price, ${RELEASED} AS released
      FROM notes n JOIN subjects s ON s.id = n."subjectId"
      WHERE n."isPaid" = true AND n.status = 'PUBLISHED'
      `,
    ),
    // Notes owned by students through purchases that still stand.
    prisma.$queryRawUnsafe<{ user_id: string; note_id: string; order_id: string; paid_at: Date }[]>(
      `
      SELECT DISTINCT g."userId" AS user_id, g."noteId" AS note_id, o.id AS order_id, o."paidAt" AS paid_at
      FROM purchase_grants g
      JOIN order_items oi ON oi.id = g."orderItemId"
      JOIN orders o ON o.id = oi."orderId"
      JOIN users u ON u.id = g."userId" AND u.role = 'STUDENT'
      WHERE g."revokedAt" IS NULL AND o.status IN ${SALE} AND o."paidAt" IS NOT NULL
      `,
    ),
    // Owners who have opened the note since they bought it.
    prisma.$queryRawUnsafe<{ user_id: string; note_id: string }[]>(
      `
      SELECT DISTINCT g."userId" AS user_id, g."noteId" AS note_id
      FROM purchase_grants g
      JOIN note_views v ON v."userId" = g."userId" AND v."noteId" = g."noteId" AND v."startedAt" >= g."grantedAt"
      WHERE g."revokedAt" IS NULL
      `,
    ),
    pausedForecastSubjects(),
  ]);
  return projectNoteSales(
    notes.map((note) => ({
      id: note.id,
      title: note.title,
      subjectId: note.subject_id,
      subject: note.subject,
      priceMinor: Number(note.price),
      released: note.released,
    })),
    ownership.map((row) => ({ userId: row.user_id, noteId: row.note_id, orderId: row.order_id, paidAt: row.paid_at })),
    now,
    { pausedSubjects, readers: readers.map((row) => ({ userId: row.user_id, noteId: row.note_id })) },
  );
}
