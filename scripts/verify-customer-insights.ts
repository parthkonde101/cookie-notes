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
  await prisma.setting.deleteMany({ where: { key: 'sales.forecast.pausedSubjects' } });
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
  const bundle2 = await prisma.bundle.create({
    data: { title: `${TAG} Bundle 2`, priceMinor: 7000, isActive: true, items: { create: [{ noteId: n3.id }, { noteId: n4.id }] } },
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
  // B also closed a checkout for Bundle 2 (N3 + N4). B already owns N3, so B has bought from
  // it and is not "considering" — under the old rule (owns all of it?) B would have been listed.
  await order(B, 'CANCELLED', ago(5), { bundle: bundle2, notes: [n3.id, n4.id] });
  // H is an admin; a test purchase never counts.
  await order(H, 'PAID', ago(50), { note: n1 });
  await order(H, 'PAID', ago(40), { note: n2 });

  // Reading: A opened N1 and N2 after buying them; C opened N1 after buying it; B opened N1 only
  // BEFORE buying it (does not count); D opened N2, which was refunded (does not count).
  await prisma.noteView.createMany({
    data: [
      { userId: A.id, noteId: n1.id, startedAt: ago(50) },
      { userId: A.id, noteId: n2.id, startedAt: ago(30) },
      { userId: C.id, noteId: n1.id, startedAt: ago(40) },
      { userId: B.id, noteId: n1.id, startedAt: ago(52) },
      { userId: D.id, noteId: n2.id, startedAt: ago(15) },
    ],
  });

  const { customerInsights, noteSales, projectNoteSales, PAUSED_SUBJECTS_SETTING } = await import('../src/lib/commerce/customers');

  // ---------------------------------------------------------------------------
  section('1. Customer counts');
  const insights = await customerInsights(now);
  equal('customers: A, B, C and F (refunded D and the admin are not)', insights.customers, 4);
  equal('repeat customers: A and B', insights.repeatCustomers, 2);
  equal('paid notes on sale: four (the draft and the free note are not)', insights.paidNotes, 4);
  equal('own every paid note: only A', insights.ownAll, 1);
  equal('lost: only C (skipped notes out for over a week)', insights.lost, 1);
  equal('still deciding: only B (N4 is under a week old)', insights.undecided, 1);

  section('2. Considering buying: only students who bought none of it');
  equal('three students: D, E and G', insights.considering.total, 3);
  equal('one closed checkout (D)', insights.considering.abandoned, 1);
  equal('one failed payment (E)', insights.considering.failed, 1);
  equal('one pending payment (G)', insights.considering.pending, 1);
  const consideringIds = new Set(insights.considering.rows.map((row) => row.userId));
  check('F, who paid after closing a checkout, is not listed', !consideringIds.has(F.id));
  check('B, who owns a note from the bundle they abandoned, is not listed', !consideringIds.has(B.id));
  check('D is listed: the refunded N2 was a different note, and D owns nothing', consideringIds.has(D.id));
  check('the admin is never listed', !consideringIds.has(H.id));
  equal('newest first: E (yesterday)', insights.considering.rows[0]?.userId, E.id);
  equal('E is listed with what they tried to buy', insights.considering.rows[0]?.titles.join(','), n4.title);

  section('3. Sales per note');
  // Worked by hand. Customers A, B, C, F (first orders all N1). Chances to buy again, counted
  // once a note has been open to the customer for 7 days, or at once if they bought it:
  //   A: N2, N3, N4 all bought            → 3 bought / 3 chances
  //   B: N2, N3 bought (bundle); N4 open 3 days, not yet a chance → 2 / 2
  //   C: N2 (open 40 days), N3 (10 days) not bought; N4 (3 days) not yet → 0 / 2
  //   F: first bought yesterday, nothing open a week yet           → 0 / 0
  //   buy-again rate = 5 / 7
  // Expected more = round(customers who don't own it × 5/7):
  //   N1: 4 own it → 0 · N2: C, F → round(1.43) = 1 · N3: C, F → 1 · N4: B, C, F → round(2.14) = 2
  const sales = await noteSales(now);
  const row = (n: { id: string }) => sales.notes.find((r) => r.noteId === n.id)!;
  equal('four paid notes listed', sales.notes.length, 4);
  equal('newest on sale first: N4 (switched to paid 3 days ago)', sales.notes.map((r) => r.title.replace(`${TAG} `, '')).join(','), 'N4,N3,N2,N1');
  check('N1 keeps its publish date (a paid-to-paid price change is not a release)', Math.abs(new Date(row(n1).releasedAt).getTime() - ago(60).getTime()) < 1000);
  equal('customers: 4 (the admin and refunded D are not)', sales.customers, 4);
  equal('same customer count as the Customers card', sales.customers, insights.customers);
  equal('bought again: 5 times', sales.boughtAgain, 5);
  equal('chances: 7', sales.chances, 7);
  check('buy-again rate 5/7', sales.rate !== null && Math.abs(sales.rate - 5 / 7) < 1e-9, String(sales.rate));
  equal('N1 sold 4: A, B, C, F', row(n1).sold, 4);
  equal('N2 sold 2: A, and B in the bundle (refunded D does not count)', row(n2).sold, 2);
  equal('N3 sold 2', row(n3).sold, 2);
  equal('N4 sold 1: A', row(n4).sold, 1);
  equal('N1: nobody left to buy it, 0 more', row(n1).expectedMore, 0);
  equal('N2: 2 candidates → 1 more', row(n2).expectedMore, 1);
  equal('N3: 2 candidates → 1 more', row(n3).expectedMore, 1);
  equal('N4: 3 candidates → 2 more', row(n4).expectedMore, 2);
  equal('N4 candidates: B, C, F', row(n4).candidates, 3);
  equal('N2 expected money: 1 × ₹29', row(n2).expectedMoreMinor, 2900);
  equal('N4 expected money: 2 × ₹49', row(n4).expectedMoreMinor, 9800);
  equal('sold in total: 4 + 2 + 2 + 1 = 9', sales.soldTotal, 9);
  equal('more expected in total: 0 + 1 + 1 + 2 = 4', sales.expectedMoreTotal, 4);
  equal('expected money in total: ₹29 + ₹39 + ₹98 = ₹166', sales.expectedMoreMinor, 16600);
  equal('the total is exactly the sum of the rows', sales.expectedMoreMinor, sales.notes.reduce((sum, r) => sum + r.expectedMoreMinor, 0));
  check('sold + candidates = customers on every row', sales.notes.every((r) => r.sold + r.candidates === sales.customers));
  equal('N1 studying: A and C (B only opened it before buying)', row(n1).studying, 2);
  equal('N2 studying: A (refunded D does not count)', row(n2).studying, 1);
  equal('N3 studying: nobody', row(n3).studying, 0);
  equal('studying in total: 3', sales.studyingTotal, 3);
  check('studying never exceeds sold', sales.notes.every((r) => r.studying <= r.sold));
  equal('one subject listed, predictions on', JSON.stringify(sales.subjects.map((x) => [x.notes, x.paused])), '[[4,false]]');

  // Switch the subject's predictions off: nothing more is expected, sales still count.
  await prisma.setting.upsert({
    where: { key: PAUSED_SUBJECTS_SETTING },
    create: { key: PAUSED_SUBJECTS_SETTING, value: [subject.id] },
    update: { value: [subject.id] },
  });
  const paused = await noteSales(now);
  equal('paused: nothing more expected', paused.expectedMoreMinor, 0);
  check('paused: every note marked', paused.notes.every((r) => r.paused && r.expectedMore === 0));
  equal('paused: sold unchanged', paused.soldTotal, 9);
  equal('paused: subject shown as off', paused.subjects[0]?.paused, true);
  await prisma.setting.delete({ where: { key: PAUSED_SUBJECTS_SETTING } });
  equal('switched back on: ₹166 expected again', (await noteSales(now)).expectedMoreMinor, 16600);

  section('4. The projection on its own');
  const day = (d: number) => ago(d);
  const p = (id: string, price: number, released: number, subjectId = 's') => ({ id, title: id, subjectId, subject: subjectId, priceMinor: price, released: day(released) });
  const own = (userId: string, noteId: string, orderId: string, paid: number) => ({ userId, noteId, orderId, paidAt: day(paid) });

  // Your data today: one customer bought Unit 1 24 days ago; Units 2, 4, 5 were on sale before that.
  const today = projectNoteSales([p('U1', 1900, 29), p('U2', 1900, 28), p('U4', 1900, 28), p('U5', 1900, 28)], [own('s2', 'U1', 'o1', 24)], now);
  equal('one customer skipped 3 notes for 24 days: rate 0%', today.rate, 0);
  equal('…so no further sales are expected', today.expectedMoreTotal, 0);

  const fresh = projectNoteSales([p('X', 1900, 60), p('Y', 2900, 2)], [own('u', 'X', 'o1', 30)], now);
  equal('a note out 2 days is not a chance yet: no history', fresh.chances, 0);
  equal('no history: rate unknown', fresh.rate, null);
  equal('no history: every customer assumed to buy (100%)', fresh.rateUsed, 1);
  equal('…so Y expects its one candidate: ₹29', fresh.expectedMoreMinor, 2900);

  const bundleFirst = projectNoteSales([p('X', 1900, 60), p('Y', 2900, 60), p('Z', 3900, 60)], [own('u', 'X', 'b', 40), own('u', 'Y', 'b', 40)], now);
  equal('notes from the first order (a bundle) are not "bought again"', bundleFirst.boughtAgain, 0);
  equal('only Z was a chance', bundleFirst.chances, 1);

  const sameDay = projectNoteSales([p('X', 1900, 60), p('Y', 1900, 60)], [own('u', 'X', 'o1', 30), own('u', 'Y', 'o2', 10)], now);
  equal('a second order later counts as buying again: 1 of 1', sameDay.rate, 1);

  // Two subjects. u1 and u2 arrived through X (subject s1), u1 later bought Y (s2); u3 arrived through Y.
  const twoSubjects = [p('X', 1900, 60, 's1'), p('Y', 2900, 60, 's2')];
  const twoOwners = [own('u1', 'X', 'o1', 40), own('u1', 'Y', 'o2', 20), own('u2', 'X', 'o3', 40), own('u3', 'Y', 'o4', 40)];
  const both = projectNoteSales(twoSubjects, twoOwners, now);
  // u1: Y bought (1/1) · u2: Y not (0/1) · u3: X not (0/1) → 1/3. Y: u2 → round(0.33) = 0
  check('both on: rate 1/3', both.rate !== null && Math.abs(both.rate - 1 / 3) < 1e-9, String(both.rate));
  const s1Off = projectNoteSales(twoSubjects, twoOwners, now, { pausedSubjects: ['s1'] });
  // s1's note X is left out of the rate: u1 1/1, u2 0/1 → 1/2. Y: u2 → round(0.5) = 1
  check('s1 off: X leaves the rate, which becomes 1/2', s1Off.rate === 0.5, String(s1Off.rate));
  equal('s1 off: X expects nothing', s1Off.notes.find((r) => r.noteId === 'X')!.expectedMore, 0);
  equal('s1 off: Y expects 1 (u2)', s1Off.notes.find((r) => r.noteId === 'Y')!.expectedMore, 1);
  equal('s1 off: X still shows its 2 sales', s1Off.notes.find((r) => r.noteId === 'X')!.sold, 2);
  const studied = projectNoteSales(twoSubjects, twoOwners, now, { readers: [{ userId: 'u1', noteId: 'X' }, { userId: 'u9', noteId: 'X' }] });
  equal('a reader who does not own the note is not counted as studying', studied.notes.find((r) => r.noteId === 'X')!.studying, 1);

  const none = projectNoteSales([p('X', 1900, 60)], [], now);
  equal('no customers: nothing expected', none.expectedMoreTotal, 0);
  equal('no customers: rate unknown', none.rate, null);

  // Rounding never breaks the total: each row is rounded, and the total is the sum of the rounded rows.
  const half = projectNoteSales(
    [p('A1', 1000, 60), p('A2', 1000, 60), p('A3', 1000, 60), p('A4', 1000, 60), p('A5', 1000, 60)],
    [own('u1', 'A1', 'o1', 50), own('u1', 'A2', 'o2', 40), own('u1', 'A3', 'o3', 40), own('u2', 'A1', 'o4', 50)],
    now,
  );
  // u1: A2, A3 bought, A4, A5 not → 2/4; u2: A2..A5 not → 0/4; rate 2/8 = 0.25
  check('rate 2/8', half.rate === 0.25, String(half.rate));
  equal('A4: 2 candidates × 0.25 = 0.5 → 1', half.notes.find((r) => r.noteId === 'A4')!.expectedMore, 1);
  equal('rows add up to the total', half.expectedMoreMinor, half.notes.reduce((sum, r) => sum + r.expectedMoreMinor, 0));

  section('5. An empty shop');
  await cleanup();
  const empty = await customerInsights(now);
  equal('no customers', empty.customers, 0);
  equal('nobody lost', empty.lost, 0);
  equal('nobody considering', empty.considering.total, 0);
  const emptySales = await noteSales(now);
  equal('no notes listed', emptySales.notes.length, 0);
  equal('nothing expected', emptySales.expectedMoreMinor, 0);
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
