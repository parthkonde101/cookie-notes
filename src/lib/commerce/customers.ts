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
 *                      pending) and who still does not own what was in it.
 *   New note           a paid note that went on sale in the last NEW_NOTE_DAYS days. Its
 *                      expected earnings are today's repeat customers × its price, so the
 *                      estimate grows as repeat customers do.
 */

export const LOST_AFTER_DAYS = 7;
export const CONSIDERING_DAYS = 30;
export const NEW_NOTE_DAYS = 30;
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

    // Unfinished checkouts in the window whose notes the student still does not own.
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
      still_wanted AS (
        SELECT a.*
        FROM attempts a
        WHERE EXISTS (
          SELECT 1
          FROM order_items oi, jsonb_array_elements(COALESCE(oi.contents, '[]'::jsonb)) AS item
          WHERE oi."orderId" = a.id
            AND NOT EXISTS (
              SELECT 1 FROM purchase_grants g
              WHERE g."userId" = a."userId" AND g."noteId" = item->>'noteId' AND g."revokedAt" IS NULL
            )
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
  /** Repeat customers (2+ paid orders) at the moment the note went on sale: the prediction. */
  predicted: number;
  /** Students who own it now through a purchase that was not refunded. */
  sold: number;
  /** …of whom got it inside a bundle. */
  viaBundle: number;
  /** Today's repeat customers who already own it, so they are not expected to buy it again. */
  repeatOwners: number;
  /** Money from this note sold on its own, in orders that are still sales. */
  revenueMinor: number;
  /** On sale for less than LOST_AFTER_DAYS, so it is still selling. */
  recent: boolean;
  /** On sale for less than NEW_NOTE_DAYS: counted in "Expected from your new notes". */
  isNew: boolean;
}

/**
 * Every paid note on sale, newest first, with what it was expected to sell and what it sold.
 *
 *   Predicted   how many repeat customers (two or more paid orders) you had when the note
 *               went on sale. Taken at that moment, so a note's prediction never moves later.
 *   Sold        students holding an active purchase of it, bought alone or in a bundle.
 *   Revenue     what single-note orders of it brought in. A bundle's price is not split
 *               across its notes, so bundle sales count in "sold" but not here.
 */
export async function noteSales(now: Date = new Date()): Promise<NoteSalesRow[]> {
  const recentSince = new Date(now.getTime() - LOST_AFTER_DAYS * 86_400_000);
  const newSince = new Date(now.getTime() - NEW_NOTE_DAYS * 86_400_000);
  const rows = await prisma.$queryRawUnsafe<
    {
      id: string;
      title: string;
      subject: string;
      released: Date;
      price: number;
      predicted: bigint;
      sold: bigint;
      via_bundle: bigint;
      repeat_owners: bigint;
      revenue: bigint;
    }[]
  >(
    `
    WITH paid_notes AS (
      SELECT n.id, n.title, n."priceMinor" AS price, s.name AS subject, ${RELEASED} AS released
      FROM notes n JOIN subjects s ON s.id = n."subjectId"
      WHERE n."isPaid" = true AND n.status = 'PUBLISHED'
    ),
    sales AS (
      SELECT o.id, o."userId", o."paidAt"
      FROM orders o JOIN users u ON u.id = o."userId" AND u.role = 'STUDENT'
      WHERE o.status IN ${SALE} AND o."paidAt" IS NOT NULL
    ),
    owners AS (
      SELECT g."noteId", g."userId", bool_or(oi."productType" = 'BUNDLE') AS bundle
      FROM purchase_grants g
      JOIN order_items oi ON oi.id = g."orderItemId"
      JOIN sales x ON x.id = oi."orderId"
      WHERE g."revokedAt" IS NULL
      GROUP BY g."noteId", g."userId"
    ),
    repeat_now AS (
      SELECT x."userId" FROM sales x GROUP BY x."userId" HAVING count(*) >= 2
    )
    SELECT p.id, p.title, p.subject, p.released, p.price,
           (SELECT count(*) FROM (
              SELECT x."userId" FROM sales x WHERE x."paidAt" < p.released
              GROUP BY x."userId" HAVING count(*) >= 2) r) AS predicted,
           (SELECT count(*) FROM owners w WHERE w."noteId" = p.id) AS sold,
           (SELECT count(*) FROM owners w WHERE w."noteId" = p.id AND w.bundle) AS via_bundle,
           (SELECT count(*) FROM owners w JOIN repeat_now r ON r."userId" = w."userId"
             WHERE w."noteId" = p.id) AS repeat_owners,
           (SELECT COALESCE(sum(oi."amountMinor"), 0) FROM order_items oi JOIN sales x ON x.id = oi."orderId"
             WHERE oi."noteId" = p.id AND oi."productType" = 'NOTE') AS revenue
    FROM paid_notes p
    ORDER BY p.released DESC, p.title ASC
    `,
  );
  return rows.map((row) => ({
    noteId: row.id,
    title: row.title,
    subject: row.subject,
    releasedAt: row.released.toISOString(),
    priceMinor: Number(row.price),
    predicted: Number(row.predicted),
    sold: Number(row.sold),
    viaBundle: Number(row.via_bundle),
    repeatOwners: Number(row.repeat_owners),
    revenueMinor: Number(row.revenue),
    recent: row.released >= recentSince,
    isNew: row.released >= newSince,
  }));
}

/**
 * What the new notes (on sale for under NEW_NOTE_DAYS) should still bring in: for each, its
 * price once for every repeat customer who does not own it yet. Added to total sales, this is
 * the Overview's "Expected total sales". A repeat customer who buys a new note moves money
 * from here into total sales, so the sum does not jump.
 */
export function expectedFromNewNotes(notes: NoteSalesRow[], repeatCustomers: number): { toComeMinor: number; newNotes: number } {
  const fresh = notes.filter((note) => note.isNew);
  return {
    toComeMinor: fresh.reduce((sum, note) => sum + Math.max(0, repeatCustomers - note.repeatOwners) * note.priceMinor, 0),
    newNotes: fresh.length,
  };
}
