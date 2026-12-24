import { Injectable } from '@nestjs/common';
import { ScopedRepository, DbService } from '../../common/data/index.js';
import { requireTenantContext } from '../../common/context/index.js';
import { DomainError } from '../../common/errors/domain-error.js';

/**
 * XT-1 — company ownership check for accounting writes that ANCHOR on a URL company id.
 *
 * `@ScopedParam({ company })` only matches the URL's company id against the caller's company SCOPE (an owner's scope
 * is ALL, which matches any id); it never asks whether the company belongs to the caller's tenant. RLS's WITH CHECK
 * only sees `tenantId`, and a single-column `companyId` foreign key is enforced without RLS. So a write that never
 * reads the company row accepts another tenant's company id: `POST …/accounting/periods` wrote a period (and its
 * audit row) under the caller's tenant pointing at a foreign company.
 *
 * This read runs in the caller's own RLS transaction context AND filters on `tenantId` explicitly. A foreign company
 * and an id that exists nowhere get the same answer as `accounting/setup` already gives (404 `company not found`),
 * so the response never reveals whether the id exists in another tenant. A company's tenant never changes, so the
 * check cannot be invalidated between this read and the caller's write.
 *
 * A separate file on purpose: the frozen accounting primitives (period repository, controller, posting engine …)
 * stay byte-identical (task-3b10-checkpoint-a structural pins).
 */
@Injectable()
export class AccountingCompanyOwnershipRepository extends ScopedRepository {
  constructor(db: DbService) {
    super(db);
  }

  /** throws 404 `NOT_FOUND` unless `companyId` is a company of the current request's tenant */
  async assertOwnedScoped(companyId: string): Promise<void> {
    const { tenantId } = requireTenantContext();
    const owned = await this.scoped(
      (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "company" WHERE "id" = ${companyId}::uuid AND "tenantId" = ${tenantId}::uuid`,
    );
    if (owned.length === 0) throw new DomainError('NOT_FOUND', 'company not found', 404);
  }
}
