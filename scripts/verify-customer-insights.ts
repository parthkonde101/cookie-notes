/**
 * Verifies the Customers figures on the Sales page and the Overview: customers, repeat
 * customers, owns-every-note, lost and still-deciding customers, students considering a
 * purchase, sales per note (predicted vs sold), and the expected earnings from new notes.
 *
 *   DATABASE_URL=<local test db> VERIFY_DISPOSABLE_DB=<its name> npm run verify:customers
 *
 * It plants a known shop — paid notes released at known times, students with known orders,
 * a bundle, a refund, abandoned / failed / pending checkouts, an admin's purchase, a draft
 * note — then checks every figure against the answer worked out by hand below. The queries
 * run directly against the approved database; no server is started.
 *
 * It creates and deletes accounts, notes and orders, so it REFUSES TO RUN unless the
 * database is a disposable local one you have named in VERIFY_DISPOSABLE_DB
 * (scripts/lib/disposable-db.ts). Fixtures are prefixed `custtest+` / `[custtest]` and are
 * removed before and after.
 */
import 'dotenv/config';
import { evaluateDatabaseIdentity, evaluateTestTarget } from './lib/disposable-db';

const targetVerdict = evaluateTestTarget(process.env);
if (!targetVerdict.ok) {
  console.error('\nREFUSING TO RUN — this suite only runs against an approved, disposable local database:');
  for (const reason of targetVerdict.reasons) console.error(`  • ${reason}`);
  console.error('\nNothing was connected to and nothing was changed.\n');
  process.exit(3);
}

const serverOnly = require.resolve('server-only');
require.cache[serverOnly] = { id: serverOnly, filename: serverOnly, loaded: true, exports: {} } as NodeJS.Module;

import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const PREFIX = 'custtest';
const TAG = '[custtest]';
const DAY = 24 * 60 * 60 * 1000;
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const equal = (name: string, actual: unknown, expected: unknown) =>
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const section = (title: string) => console.log(`\n\x1b[1m${title}\x1b[0m`);

async function cleanup() {
  // Orders keep the buyer's email after the account goes (userId is SET NULL), so they go first.
  await prisma.order.deleteMany({ where: { customerEmail: { startsWith: `${PREFIX}+` } } });
  await prisma.auditLog.deleteMany({ where: { targetLabel: { startsWith: TAG } } });
  await prisma.bundle.deleteMany({ where: { title: { startsWith: TAG } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: `${PREFIX}+` } } });
  await prisma.subject.deleteMany({ where: { name: { startsWith: TAG } } });
  await prisma.semester.deleteMany({ where: { name: { startsWith: TAG } } });
}

async function main() {
  console.log(`\nVerifying the customer figures\n${'─'.repeat(56)}`);
  const [identity] = await prisma.$queryRaw<{ db: string; addr: string | null; foreign_users: bigint }[]>`
    SELECT current_database() AS db, host(inet_server_addr()) AS addr,
           (SELECT count(*) FROM users WHERE email NOT LIKE ${`${PREFIX}+%`}) AS foreign_users`;
  const problems = evaluateDatabaseIdentity(
    { database: identity.db, serverAddress: identity.addr, foreignUsers: Number(identity.foreign_users) },
    targetVerdict.database!,
  );
  if (problems.length > 0) {
    console.error('\nREFUSING TO RUN — the connected database does not look disposable:');
    for (const problem of problems) console.error(`  • ${problem}`);
    process.exit(3);
  }

  await cleanup();
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);

  // ---------------------------------------------------------------------------
  // The shop
  // ---------------------------------------------------------------------------
  const semester = await prisma.semester.create({ data: { name: `${TAG} Sem`, slug: `${PREFIX}-sem` } });
  const subject = await prisma.subject.create({ data: { name: `${TAG} Subject`, slug: `${PREFIX}-subject`, semesterId: semester.id } });

  const note = (key: string, price: number, released: Date, extra: Record<string, unknown> = {}) =>
    prisma.note.create({
      data: {
        title: `${TAG} ${key}`,
        subjectId: subject.id,
        storageKey: `${PREFIX}/${key}.pdf`,
        fileName: `${key}.pdf`,
        fileSize: 1,
        isPaid: true,
        visibility: 'RESTRICTED',
        priceMinor: price,
        status: 'PUBLISHED',
        createdAt: released,
        publishedAt: released,
        ...extra,
      },
    });
  const n1 = await note('N1', 1900, ago(60));
  const n2 = await note('N2', 2900, ago(40));
  const n3 = await note('N3', 3900, ago(10));
  // Published long ago as a free note; switched to paid 3 days ago, so it went on sale then.
  const n4 = await note('N4', 4900, ago(90));
  await prisma.note.create({
    data: {
      title: `${TAG} Free`, subjectId: subject.id, storageKey: `${PREFIX}/free.pdf`, fileName: 'free.pdf', fileSize: 1,
      visibility: 'FREE', status: 'PUBLISHED', publishedAt: ago(70),
    },
  });
  await note('Draft', 5900, ago(5), { status: 'DRAFT', publishedAt: null });

  await prisma.auditLog.createMany({
    data: [
      { action: 'NOTE_PRICE_CHANGED', targetType: 'note', targetId: n4.id, targetLabel: n4.title, createdAt: ago(3),
        metadata: { from: { mode: 'FREE', priceMinor: 0 }, to: { mode: 'PAID', priceMinor: 4900 } } },
      // A price change on a note already paid does not put it on sale again.
      { action: 'NOTE_PRICE_CHANGED', targetType: 'note', targetId: n1.id, targetLabel: n1.title, createdAt: ago(1),
        metadata: { from: { mode: 'PAID', priceMinor: 1500 }, to: { mode: 'PAID', priceMinor: 1900 } } },
    ],
  });

  const bundle = await prisma.bundle.create({
    data: { title: `${TAG} Bundle`, priceMinor: 5000, isActive: true, items: { create: [{ noteId: n2.id }, { noteId: n3.id }] } },
  });

  const student = (key: string, role: 'STUDENT' | 'ADMIN' = 'STUDENT') =>
    prisma.user.create({ data: { email: `${PREFIX}+${key}@example.test`, name: `Student ${key}`, passwordHash: 'x', role } });
  const [A, B, C, D, E, F, G, H] = await Promise.all(
    ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((k) => student(k)).concat(student('h-admin', 'ADMIN')),
  );

  type Status = 'PAID' | 'REFUNDED' | 'CANCELLED' | 'FAILED' | 'PENDING' | 'CREATED';
  let receipt = 0;
  async function order(
    user: { id: string; email: string },
    status: Status,
    at: Date,
    item: { note?: { id: string; title: string; priceMinor: number }; bundle?: { id: string; title: string; priceMinor: number }; notes?: string[] },
  ) {
    const paid = status === 'PAID' || status === 'REFUNDED';
    const product = item.note ?? item.bundle!;
    const noteIds = item.note ? [item.note.id] : item.notes!;
    const created = await prisma.order.create({
      data: {
        userId: user.id,
        status,
        amountMinor: product.priceMinor,
        refundedMinor: status === 'REFUNDED' ? product.priceMinor : 0,
        createdAt: at,
        paidAt: paid ? at : null,
        receipt: `${PREFIX}-${++receipt}`,
        customerEmail: user.email,
        items: {
          create: {
            productType: item.note ? 'NOTE' : 'BUNDLE',
            noteId: item.note?.id ?? null,
            bundleId: item.bundle?.id ?? null,
            title: product.title,
            unitPriceMinor: product.priceMinor,
            amountMinor: product.priceMinor,
            contents: noteIds.map((noteId) => ({ noteId })),
          },
        },
      },
      include: { items: true },
    });
    if (paid) {
      await prisma.purchaseGrant.createMany({
        data: noteIds.map((noteId) => ({
          userId: user.id,
          noteId,
          orderItemId: created.items[0].id,
          grantedAt: at,
          revokedAt: status === 'REFUNDED' ? now : null,
        })),
      });
    }
  }

  // A: comes back for every note, owns all four.
  await order(A, 'PAID', ago(55), { note: n1 });
  await order(A, 'PAID', ago(35), { note: n2 });
  await order(A, 'PAID', ago(8), { note: n3 });
  await order(A, 'PAID', ago(2), { note: n4 });
  // B: one note, then the bundle (N2 + N3). Has not bought N4, which is only 3 days on sale.
  await order(B, 'PAID', ago(50), { note: n1 });
  await order(B, 'PAID', ago(30), { bundle, notes: [n2.id, n3.id] });
  // C: bought N1 once and skipped N2 and N3, both out for more than a week: lost.
  await order(C, 'PAID', ago(45), { note: n1 });
  // D: bought N2, refunded in full — not a customer. Then closed a checkout for N3: considering.
  await order(D, 'REFUNDED', ago(20), { note: n2 });
  await order(D, 'CANCELLED', ago(5), { note: n3 });
  // E: never bought. A checkout 40 days ago (too old), then a failed payment yesterday.
  await order(E, 'CANCELLED', ago(40), { note: n1 });
  await order(E, 'FAILED', ago(1), { note: n4 });
  // F: closed a checkout, then came back and paid for the same note: not considering any more.
  await order(F, 'CANCELLED', ago(2), { note: n1 });
  await order(F, 'PAID', ago(1), { note: n1 });
  // G: payment still pending.
  await order(G, 'PENDING', ago(3), { note: n3 });
  // H is an admin; a test purchase never counts.
  await order(H, 'PAID', ago(50), { note: n1 });
  await order(H, 'PAID', ago(40), { note: n2 });

  const { customerInsights, noteSales, expectedFromNewNotes } = await import('../src/lib/commerce/customers');

  // ---------------------------------------------------------------------------
  section('1. Customer counts');
  const insights = await customerInsights(now);
  equal('customers: A, B, C and F (refunded D and the admin are not)', insights.customers, 4);
  equal('repeat customers: A and B', insights.repeatCustomers, 2);
  equal('paid notes on sale: four (the draft and the free note are not)', insights.paidNotes, 4);
  equal('own every paid note: only A', insights.ownAll, 1);
  equal('lost: only C (skipped notes out for over a week)', insights.lost, 1);
  equal('still deciding: only B (N4 is under a week old)', insights.undecided, 1);

  section('2. Considering buying');
  equal('three students: D, E and G', insights.considering.total, 3);
  equal('one closed checkout (D)', insights.considering.abandoned, 1);
  equal('one failed payment (E)', insights.considering.failed, 1);
  equal('one pending payment (G)', insights.considering.pending, 1);
  const consideringIds = new Set(insights.considering.rows.map((row) => row.userId));
  check('F, who paid after closing a checkout, is not listed', !consideringIds.has(F.id));
  check('the admin is never listed', !consideringIds.has(H.id));
  equal('newest first: E (yesterday)', insights.considering.rows[0]?.userId, E.id);
  equal('E is listed with what they tried to buy', insights.considering.rows[0]?.titles.join(','), n4.title);

  section('3. Sales per note');
  const perNote = await noteSales(now);
  equal('four paid notes listed', perNote.length, 4);
  equal('newest on sale first: N4 (switched to paid 3 days ago)', perNote.map((row) => row.title.replace(`${TAG} `, '')).join(','), 'N4,N3,N2,N1');
  const row = (n: { id: string }) => perNote.find((r) => r.noteId === n.id)!;
  check('N1 keeps its publish date (a paid-to-paid price change is not a release)', Math.abs(new Date(row(n1).releasedAt).getTime() - ago(60).getTime()) < 1000);
  equal('N1 predicted 0 (nobody had bought twice 60 days ago)', row(n1).predicted, 0);
  equal('N2 predicted 0 (A and B had one order each)', row(n2).predicted, 0);
  equal('N3 predicted 2 (A and B had two orders each)', row(n3).predicted, 2);
  equal('N4 predicted 2', row(n4).predicted, 2);
  equal('N1 sold 4: A, B, C, F (not the admin)', row(n1).sold, 4);
  equal('N2 sold 2: A, and B in the bundle (refunded D does not count)', row(n2).sold, 2);
  equal('N2: 1 sold in a bundle', row(n2).viaBundle, 1);
  equal('N3 sold 2', row(n3).sold, 2);
  equal('N4 sold 1: A', row(n4).sold, 1);
  equal('N1 earned ₹76 from single sales', row(n1).revenueMinor, 7600);
  equal('N2 earned ₹29 (the refunded order is not earnings, the bundle is not split)', row(n2).revenueMinor, 2900);
  equal('N4 earned ₹49', row(n4).revenueMinor, 4900);
  equal('N3: both repeat customers already own it', row(n3).repeatOwners, 2);
  equal('N4: one repeat customer owns it', row(n4).repeatOwners, 1);
  check('new notes (under 30 days): N3 and N4 only', row(n3).isNew && row(n4).isNew && !row(n2).isNew && !row(n1).isNew);
  check('still selling (under 7 days): N4 only', row(n4).recent && !row(n3).recent);

  section('4. Expected total sales');
  const expected = expectedFromNewNotes(perNote, insights.repeatCustomers);
  equal('two new notes counted', expected.newNotes, 2);
  equal('still to come: B buying N4 = ₹49', expected.toComeMinor, 4900);
  const afterB = expectedFromNewNotes(
    perNote.map((r) => (r.noteId === n4.id ? { ...r, repeatOwners: 2 } : r)),
    insights.repeatCustomers,
  );
  equal('once B buys N4, nothing more is expected', afterB.toComeMinor, 0);
  equal('a third repeat customer adds every new note again: ₹39 + ₹49 + ₹49', expectedFromNewNotes(perNote, 3).toComeMinor, 3900 + 4900 + 4900);
  equal('no new notes, nothing expected', expectedFromNewNotes(perNote.filter((r) => !r.isNew), 5).toComeMinor, 0);

  section('5. An empty shop');
  await cleanup();
  const empty = await customerInsights(now);
  equal('no customers', empty.customers, 0);
  equal('nobody lost', empty.lost, 0);
  equal('nobody considering', empty.considering.total, 0);
  equal('no notes listed', (await noteSales(now)).length, 0);
}

main()
  .catch((error) => {
    failed += 1;
    failures.push(`crashed: ${error instanceof Error ? error.message : String(error)}`);
    console.error(error);
  })
  .finally(async () => {
    await cleanup().catch(() => undefined);
    await prisma.$disconnect();
    console.log(`\n${'─'.repeat(56)}\n${passed} passed, ${failed} failed`);
    if (failed > 0) {
      for (const name of failures) console.log(`  ✗ ${name}`);
      process.exit(1);
    }
  });
