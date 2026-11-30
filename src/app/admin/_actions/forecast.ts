'use server';

import { revalidatePath } from 'next/cache';
import { prisma } from '@/lib/prisma';
import { Errors, toActionError } from '@/lib/errors';
import { requireApiAdmin } from '@/lib/auth/guards';
import { requestContext } from '@/lib/request';
import { writeAudit } from '@/lib/audit';
import { PAUSED_SUBJECTS_SETTING, pausedForecastSubjects } from '@/lib/commerce/customers';
import type { ActionResult } from '@/app/admin/_actions/users';

/**
 * Switches predicted sales on or off for one subject — off once its exam is over, when
 * students will not buy its notes any more. Kept in the `settings` table as the list of
 * subjects that are off; nothing about the notes or their sales changes.
 */
export async function setSubjectForecastAction(subjectId: string, enabled: boolean): Promise<ActionResult> {
  try {
    const { user: admin } = await requireApiAdmin();
    const ctx = await requestContext();

    const subject = await prisma.subject.findUnique({ where: { id: subjectId }, select: { id: true, name: true } });
    if (!subject) throw Errors.notFound('That subject no longer exists.');

    const current = await pausedForecastSubjects();
    const next = enabled ? current.filter((id) => id !== subjectId) : [...new Set([...current, subjectId])];

    await prisma.setting.upsert({
      where: { key: PAUSED_SUBJECTS_SETTING },
      create: { key: PAUSED_SUBJECTS_SETTING, value: next, updatedBy: admin.email },
      update: { value: next, updatedBy: admin.email },
    });

    await writeAudit({
      action: 'CONFIG_CHANGED',
      actorId: admin.id,
      actorEmail: admin.email,
      targetType: 'subject',
      targetId: subject.id,
      targetLabel: subject.name,
      metadata: { setting: PAUSED_SUBJECTS_SETTING, predictions: enabled ? 'on' : 'off' },
      ctx,
    });

    revalidatePath('/admin');
    revalidatePath('/admin/sales');
    return {
      ok: true,
      message: enabled ? `Predictions back on for ${subject.name}.` : `Predictions off for ${subject.name}.`,
    };
  } catch (error) {
    return toActionError(error);
  }
}
