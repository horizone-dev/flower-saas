'use server';

import { redirect } from 'next/navigation';
import { setSelectedCompany } from '@/lib/org';
import { safeInternalPath } from '@/lib/safe-redirect';

export async function selectCompanyAction(form: FormData): Promise<void> {
  const id = String(form.get('companyId') ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) redirect('/company');
  await setSelectedCompany(id);
  redirect(safeInternalPath(form.get('next')));
}
