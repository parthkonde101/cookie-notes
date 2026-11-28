import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import {
  Activity,
  Banknote,
  Flame,
  Hourglass,
  Repeat,
  ShoppingBag,
  Target,
  UserCheck,
  Users,
} from 'lucide-react';
import { PageContainer, PageHeader } from '@/components/layout/page-header';
import { StatCard } from '@/components/admin/stat-card';
import { NoteSalesCard } from '@/components/admin/customer-insights';
import {
  ActiveStudentsByMonthCard,
  RegistrationsByMonthCard,
  StudyHoursCard,
  StudySubjectsCard,
} from '@/components/admin/study-charts';
import { env } from '@/lib/env';
import { requireAdmin } from '@/lib/auth/guards';
import { adminOverview } from '@/lib/analytics/queries';
import { formatInr } from '@/lib/commerce/money';
import { salesTotals } from '@/lib/commerce/reporting';
import { CONSIDERING_DAYS, NEW_NOTE_DAYS, customerInsights, expectedFromNewNotes, noteSales } from '@/lib/commerce/customers';
import { activeByMonth, registrationsByMonth, studyHours, studySubjects } from '@/lib/analytics/study';
import { CHART_SETTINGS_COOKIE } from '@/lib/analytics/chart-settings';
import { readChartChoices } from '@/lib/analytics/chart-settings-server';

export const metadata: Metadata = { title: 'Admin overview' };
export const dynamic = 'force-dynamic';

export default async function AdminDashboard() {
  await requireAdmin('/admin');

  // The charts come back as they were left: the choices are kept in a cookie, so
  // the first view is already drawn with them.
  const choices = readChartChoices((await cookies()).get(CHART_SETTINGS_COOKIE)?.value);

  // The customer figures are newer than the rest. If either cannot be computed the page still
  // loads: those cards read "—" with a note, rather than the whole overview failing.
  const unavailable = (name: string) => (error: unknown) => {
    console.error(`[admin] ${name} unavailable`, error);
    return null;
  };

  const [stats, hours, subjects, activeMonthly, registrationsMonthly, today, salesAll, customers, perNote] = await Promise.all([
    adminOverview(),
    studyHours(choices.hours.range, choices.hours.offset, choices.hours.custom),
    studySubjects(choices.subjects.range, choices.subjects.offset, choices.subjects.custom),
    activeByMonth(choices.activeMonths),
    registrationsByMonth(choices.registrationMonths),
    // Students who used notes today — the "Active today" figure.
    studyHours('day', 0),
    // Sales headline: every sale to date, after refunds.
    salesTotals(),
    // Customers and per-note sales: the same figures as the Sales page's Customers section.
    customerInsights().catch(unavailable('customer insights')),
    noteSales().catch(unavailable('sales per note')),
  ]);

  // Expected total sales: total sales so far, plus what the new notes (paid, on sale for under
  // NEW_NOTE_DAYS) bring in once every repeat customer who hasn't bought one yet buys it.
  const { toComeMinor, newNotes } = expectedFromNewNotes(perNote ?? [], customers?.repeatCustomers ?? 0);
  const expectedTotalMinor = salesAll.netMinor + toComeMinor;
  const notLoaded = 'Could not be loaded just now · try a refresh';

  // Nothing to show until selling has been switched on or the first sale or refund has happened.
  const showSales = env.payments.enabled || salesAll.orders > 0 || salesAll.refundCount > 0;

  return (
    <PageContainer className="max-w-7xl">
      <PageHeader
        title="Overview"
        description="Live numbers from the database. Only “Expected total sales” is an estimate."
      />

      {/* Sales — money in, after refunds. Same definitions as the Sales page. */}
      {showSales && (
        <section className="mt-6 space-y-3">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-sm font-medium text-muted-foreground">Sales</h2>
            <Link href="/admin/sales" className="text-sm text-primary underline-offset-4 hover:underline">
              Open Sales
            </Link>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <StatCard
              label="Total sales"
              value={formatInr(salesAll.netMinor)}
              icon={Banknote}
              tone="primary"
              hint={`${formatInr(salesAll.grossMinor)} paid, less ${formatInr(salesAll.refundsMinor)} refunded`}
            />
            <StatCard
              label="Expected total sales"
              value={customers && perNote ? formatInr(expectedTotalMinor) : '—'}
              icon={Target}
              tone="primary"
              hint={
                !customers || !perNote
                  ? notLoaded
                  : newNotes === 0
                  ? `Estimate · no paid note went on sale in the last ${NEW_NOTE_DAYS} days`
                  : `Estimate · ${formatInr(salesAll.netMinor)} now + ${formatInr(toComeMinor)} when your ${customers.repeatCustomers} repeat ${customers.repeatCustomers === 1 ? 'customer buys' : 'customers buy'} the ${newNotes} new ${newNotes === 1 ? 'note' : 'notes'}`
              }
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <StatCard
              label="Paid orders"
              value={salesAll.orders}
              icon={ShoppingBag}
              hint="all time"
            />
            <StatCard
              label="Repeat customers"
              value={customers ? customers.repeatCustomers : '—'}
              icon={Repeat}
              tone="success"
              hint={
                customers
                  ? `of ${customers.customers} ${customers.customers === 1 ? 'customer' : 'customers'} · bought more than once`
                  : notLoaded
              }
            />
            <StatCard
              label="Considering buying"
              value={customers ? customers.considering.total : '—'}
              icon={Hourglass}
              tone={customers && customers.considering.total > 0 ? 'warning' : 'default'}
              hint={customers ? `Unfinished checkouts, last ${CONSIDERING_DAYS} days` : notLoaded}
            />
          </div>
          {perNote ? (
            <NoteSalesCard notes={perNote} timezone={env.analytics.timezone} compact />
          ) : (
            <p className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
              Sales per note could not be loaded just now. Try a refresh.
            </p>
          )}
        </section>
      )}

      {/* Reach — who is here, and how many of them are real students. */}
      <section className="mt-6 space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">Reach</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <StatCard
            label="Total students"
            value={stats.totalUsers}
            icon={Users}
            hint={`${stats.activeUsers} active · ${stats.disabledUsers} disabled`}
          />
          {/* About verified college emails, so it only means something while
              verification is on. Off, the number would just read as a low score
              for a check nobody is being asked to pass. */}
          {env.verification.required && (
            <StatCard
              label="Verified students"
              value={stats.verifiedStudents}
              icon={UserCheck}
              tone="success"
              hint={`${percent(stats.verifiedStudents, stats.totalUsers)} of students have a verified college email`}
            />
          )}
          <StatCard
            label="Active today"
            value={today.students}
            icon={Activity}
            tone="primary"
            hint={`students who used notes today · ${percent(today.students, stats.totalUsers)} of all students`}
          />
          <StatCard
            label="Studying now"
            value={stats.liveSessions}
            icon={Flame}
            tone="success"
            hint={`Active in the last ${stats.liveWindowMinutes} minutes`}
          />
        </div>

        <div className="grid gap-6 pt-3 lg:grid-cols-2 [&>*]:min-w-0">
          <StudyHoursCard initial={hours} />
          <StudySubjectsCard initial={subjects} />
        </div>

        <div className="grid gap-6 pt-3 lg:grid-cols-2 [&>*]:min-w-0">
          <ActiveStudentsByMonthCard initial={activeMonthly} />
          <RegistrationsByMonthCard initial={registrationsMonthly} />
        </div>
      </section>
    </PageContainer>
  );
}

/** "42%" — or a dash while there is no one to divide by. */
function percent(part: number, whole: number): string {
  if (whole <= 0) return '—';
  return `${Math.round((part / whole) * 100)}%`;
}
