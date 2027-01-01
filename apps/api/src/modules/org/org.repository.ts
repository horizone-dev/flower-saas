import { Injectable } from '@nestjs/common';
import { runScoped, type ScopedTx } from '@flower/db';
import { DbService } from '../../common/data/index.js';
import { requireTenantContext } from '../../common/context/index.js';
import { NotFoundError, DomainError } from '../../common/errors/domain-error.js';
import { AuditWriter } from '../../common/audit/audit.writer.js';
import { isPgError } from '../../common/errors/pg-error.js';

/** RLS scopes reads to the tenant, but a foreign-key still resolves across
 *  tenants — so a write keyed by a branch id must first confirm the branch is
 *  visible in this tenant (else a caller could attach rows to another tenant's
 *  branch). Cross-tenant probe suite, task 1.13. */
async function assertBranchInTenant(tx: ScopedTx, branchId: string): Promise<void> {
  const branch = await tx.branch.findUnique({ where: { id: branchId }, select: { id: true } });
  if (!branch) throw new NotFoundError('branch');
}

/** The fields `PATCH /org/companies/:companyId/profile` may change (MVP Task 2b). */
export const COMPANY_PROFILE_FIELDS = [
  'legalNameEn',
  'legalNameAr',
  'trn',
  'crNumber',
  'registeredAddress',
] as const;

/**
 * A TRN in its canonical form: ASCII letters in upper case (an Oman VAT number starts with `OM`, so `om…` and `OM…` are
 * the same TRN). Digits, spaces and punctuation are kept as entered, and the length never changes (ASCII only).
 */
export function canonicalTrn(v: string): string {
  return v.replace(/[a-z]+/g, (s) => s.toUpperCase());
}

/** a stored profile value in the PATCH route's normal form: LF line breaks, trimmed, blank → null */
function normaliseProfileValue(v: string | null): string | null {
  if (v === null) return null;
  const t = v.replace(/\r\n?/g, '\n').trim();
  return t === '' ? null : t;
}

/** a profile value as the route compares it: the normal form, and for the TRN its canonical letter case */
function comparableProfileValue(key: keyof CompanyProfilePatch, v: string | null): string | null {
  const n = normaliseProfileValue(v);
  return key === 'trn' && n !== null ? canonicalTrn(n) : n;
}

/** The seller identity printed on a VAT receipt — frozen once the company has financial history. */
const SELLER_IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  'legalNameEn',
  'legalNameAr',
  'trn',
  'registeredAddress',
]);

export interface CompanyProfilePatch {
  legalNameEn?: string;
  legalNameAr?: string | null;
  trn?: string | null;
  crNumber?: string | null;
  registeredAddress?: string | null;
}

export interface CompanyProfile {
  id: string;
  legalNameEn: string;
  legalNameAr: string | null;
  trn: string | null;
  crNumber: string | null;
  registeredAddress: string | null;
  countryCode: string | null;
  defaultCurrency: string | null;
}

/** Org data — companies, trade licenses, branches, branch settings, POS
 *  terminals. Tenant-scoped through RLS. */
@Injectable()
export class OrgRepository {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditWriter,
  ) {}

  private run<T>(fn: (tx: ScopedTx) => Promise<T>): Promise<T> {
    const { tenantId } = requireTenantContext();
    return runScoped(this.db.appClient(), { tenantId }, fn);
  }

  // ── companies ──────────────────────────────────────────────────────────
  listCompanies() {
    return this.run((tx) =>
      tx.company.findMany({
        orderBy: { legalNameEn: 'asc' },
        select: {
          id: true,
          legalNameEn: true,
          legalNameAr: true,
          crNumber: true,
          trn: true,
          // MVP Task 2b — the setup wizard shows (and edits) the registered address
          registeredAddress: true,
          status: true,
        },
      }),
    );
  }

  async createCompany(input: {
    legalNameEn: string;
    legalNameAr?: string | null | undefined;
    crNumber?: string | null | undefined;
    trn?: string | null | undefined;
    registeredAddress?: string | null | undefined;
    /** ISO 3166-1 alpha-2 — the fiscal source of truth (correction 4).
     *  `defaultCurrency`/`fiscalConfig` are resolved atomically from this in
     *  the SAME transaction, never accepted as independent client-supplied
     *  fields (task 2.7 — closes the "second company left with a null/
     *  inconsistent profile" gap; a tenant with companies in different GCC
     *  countries resolves each independently, per its own resolved row). */
    countryCode: string;
  }): Promise<{ id: string }> {
    return this.run(async (tx) => {
      const country = await tx.country.findUnique({
        where: { code: input.countryCode },
        select: { code: true, defaultCurrencyCode: true, active: true },
      });
      if (!country || !country.active) {
        throw new DomainError(
          'UNKNOWN_COUNTRY',
          `"${input.countryCode}" is not a known, active country`,
          422,
        );
      }
      const c = await tx.company.create({
        data: {
          tenantId: requireTenantContext().tenantId,
          legalNameEn: input.legalNameEn,
          legalNameAr: input.legalNameAr ?? null,
          crNumber: input.crNumber ?? null,
          trn: input.trn ?? null,
          registeredAddress: input.registeredAddress ?? null,
          countryCode: country.code,
          defaultCurrency: country.defaultCurrencyCode,
          fiscalConfig: {},
        },
        select: { id: true },
      });
      await this.audit.record(tx, {
        action: 'company.created',
        resourceType: 'company',
        resourceId: c.id,
        companyId: c.id,
      });
      return c;
    });
  }

  /**
   * MVP Task 2b — update a company's profile (legal names, TRN, CR number, registered address). Country, currency,
   * accounting timezone, status and fiscal config are not part of `patch` (the route's strict schema refuses them),
   * so they cannot change here.
   *
   * - **Tenant check:** the row is read `FOR UPDATE` inside the caller's RLS transaction AND filtered on `tenantId`
   *   explicitly (XT-1: a company id from another tenant, or one that exists nowhere, is the same 404). The lock also
   *   serialises concurrent edits, so the audited `before` is exactly what was replaced.
   * - **Stale writes (atomic):** `expected` holds the previous value of every field in `patch`, as the caller last read
   *   it. Each is compared with the LOCKED row, in the same transaction as the write; if any differs, someone else saved
   *   that field meanwhile and nothing is written (`409 COMPANY_PROFILE_CONFLICT`, naming only the field keys — never
   *   the other editor's value). Two saves of the same field therefore cannot both succeed: the second one waits for the
   *   first one's lock, then sees the changed value. A field not in `patch` is never compared, so a concurrent change to
   *   another field is neither a conflict nor overwritten.
   * - **Historical documents:** an `invoice` stores no seller snapshot, and the VAT receipt reads the seller identity
   *   (legal names, TRN, registered address) from this row live. So once the company has financial history (any
   *   invoice or journal entry) a change to those fields is refused (`409 COMPANY_PROFILE_LOCKED`) — an issued
   *   document can never be re-identified retroactively. The CR number is printed on no VAT document and stays
   *   correctable. Same "history exists" test as `assertCurrencyChangeAllowed`.
   * - **Audit:** one `company.profile_updated` row with exactly the changed fields' old and new values; a request
   *   that changes nothing writes nothing.
   */
  async updateCompanyProfile(
    companyId: string,
    patch: CompanyProfilePatch,
    expected: CompanyProfilePatch,
  ): Promise<CompanyProfile> {
    return this.run(async (tx) => {
      const { tenantId } = requireTenantContext();
      const rows = await tx.$queryRaw<CompanyProfile[]>`
        SELECT "id", "legalNameEn", "legalNameAr", "trn", "crNumber", "registeredAddress", "countryCode",
               "defaultCurrency"
          FROM "company"
         WHERE "id" = ${companyId}::uuid AND "tenantId" = ${tenantId}::uuid
           FOR UPDATE`;
      const current = rows[0];
      if (!current) throw new NotFoundError('company');

      // the precondition, checked against the row this transaction has locked — before anything else is decided
      const stale = COMPANY_PROFILE_FIELDS.filter(
        (key) =>
          key in patch &&
          comparableProfileValue(key, expected[key] ?? null) !==
            comparableProfileValue(key, current[key]),
      );
      if (stale.length > 0) {
        throw new DomainError(
          'COMPANY_PROFILE_CONFLICT',
          'the company profile was changed by someone else after it was read; reload it and try again',
          409,
          stale.map((field) => ({ field, issue: 'changed since it was read' })),
        );
      }

      // compared in the route's normal form (LF, trimmed, blank → null; TRN letter case): a row written before Task 2b may
      // hold stray spaces, '' or CRLF, and re-sending the same identity must not count as a change (it would wrongly hit
      // the lock below)
      const changed: CompanyProfilePatch = {};
      for (const key of COMPANY_PROFILE_FIELDS) {
        if (key in patch && patch[key] !== comparableProfileValue(key, current[key])) {
          (changed as Record<string, unknown>)[key] = patch[key];
        }
      }
      const changedKeys = Object.keys(changed) as (keyof CompanyProfilePatch)[];
      if (changedKeys.length === 0) return current;

      if (changedKeys.some((k) => SELLER_IDENTITY_FIELDS.has(k))) {
        const history = await tx.$queryRaw<{ exists: boolean }[]>`
          SELECT (EXISTS (SELECT 1 FROM "invoice" WHERE "companyId" = ${companyId}::uuid)
               OR EXISTS (SELECT 1 FROM "journal_entry" WHERE "companyId" = ${companyId}::uuid)) AS "exists"`;
        if (history[0]?.exists) {
          throw new DomainError(
            'COMPANY_PROFILE_LOCKED',
            'the legal names, TRN and registered address cannot change once the company has issued documents or posted entries',
            409,
          );
        }
      }

      const updated = await tx.company.updateMany({
        where: { id: companyId, tenantId },
        data: changed,
      });
      if (updated.count !== 1) throw new NotFoundError('company');

      const before: Record<string, unknown> = {};
      for (const k of changedKeys) before[k] = current[k];
      await this.audit.record(tx, {
        action: 'company.profile_updated',
        resourceType: 'company',
        resourceId: companyId,
        companyId,
        before,
        after: changed,
      });
      return { ...current, ...changed };
    });
  }

  // ── branches ───────────────────────────────────────────────────────────
  listBranches() {
    return this.run((tx) =>
      tx.branch.findMany({
        orderBy: { name: 'asc' },
        select: {
          id: true,
          companyId: true,
          name: true,
          timezone: true,
          weekendModel: true,
          status: true,
        },
      }),
    );
  }

  async createBranch(input: {
    companyId: string;
    name: string;
    timezone?: string | undefined;
    weekendModel?: string | undefined;
  }): Promise<{ id: string }> {
    return this.run(async (tx) => {
      const tenantId = requireTenantContext().tenantId;
      const company = await tx.company.findUnique({
        where: { id: input.companyId },
        select: { id: true },
      });
      if (!company) throw new NotFoundError('company');
      const b = await tx.branch.create({
        data: {
          tenantId,
          companyId: input.companyId,
          name: input.name,
          timezone: input.timezone ?? 'Asia/Dubai',
          weekendModel: input.weekendModel ?? 'FRI_SAT',
        },
        select: { id: true },
      });
      await this.audit.record(tx, {
        action: 'branch.created',
        resourceType: 'branch',
        resourceId: b.id,
        companyId: input.companyId,
        branchId: b.id,
      });
      return b;
    });
  }

  countBranches(): Promise<number> {
    return this.run((tx) => tx.branch.count());
  }
  countCompanies(): Promise<number> {
    return this.run((tx) => tx.company.count());
  }
  countPosTerminals(): Promise<number> {
    return this.run((tx) => tx.posTerminal.count());
  }

  // ── branch settings (registered_device_required is NOT writable — amendment 1) ──
  branchSettings(branchId: string): Promise<{ key: string; value: unknown }[]> {
    return this.run(async (tx) => {
      await assertBranchInTenant(tx, branchId);
      return tx.branchSetting.findMany({ where: { branchId }, select: { key: true, value: true } });
    });
  }

  async setBranchSetting(branchId: string, key: string, value: unknown): Promise<void> {
    await this.run(async (tx) => {
      const tenantId = requireTenantContext().tenantId;
      await assertBranchInTenant(tx, branchId);
      await tx.branchSetting.upsert({
        where: { branchId_key: { branchId, key } },
        create: { tenantId, branchId, key, value: value as object },
        update: { value: value as object },
      });
      await this.audit.record(tx, {
        action: 'branch_setting.changed',
        resourceType: 'branch_setting',
        resourceId: `${branchId}/${key}`,
        branchId,
      });
    });
  }

  // ── POS terminals ──────────────────────────────────────────────────────
  listPosTerminals() {
    return this.run((tx) =>
      tx.posTerminal.findMany({
        orderBy: { code: 'asc' },
        select: { id: true, companyId: true, branchId: true, code: true, name: true, status: true },
      }),
    );
  }

  async createPosTerminal(input: {
    branchId: string;
    code: string;
    name: string;
  }): Promise<{ id: string }> {
    return this.run(async (tx) => {
      const tenantId = requireTenantContext().tenantId;
      const branch = await tx.branch.findUnique({
        where: { id: input.branchId },
        select: { companyId: true },
      });
      if (!branch) throw new NotFoundError('branch');
      let p: { id: string };
      try {
        p = await tx.posTerminal.create({
          data: {
            tenantId,
            companyId: branch.companyId,
            branchId: input.branchId,
            code: input.code,
            name: input.name,
          },
          select: { id: true },
        });
      } catch (err) {
        // DUP-TILL (MVP Task 2b): the unique (tenantId, code) index is THE guard — also against a concurrent burst,
        // where every loser hits it. The only other unique key on pos_terminal contains the freshly generated id, so
        // a unique violation here is always the till code. Mapped to a fixed 409 that names no constraint, column or
        // SQLSTATE and does not echo the caller's code; the failed insert aborts this transaction, so no audit row is
        // written. Any other database error is rethrown unchanged.
        if (isPgError(err, '23505')) {
          throw new DomainError(
            'POS_TERMINAL_CODE_EXISTS',
            'a till with this code already exists in this workspace',
            409,
          );
        }
        throw err;
      }
      await this.audit.record(tx, {
        action: 'pos_terminal.created',
        resourceType: 'pos_terminal',
        resourceId: p.id,
        branchId: input.branchId,
      });
      return p;
    });
  }

  // ── trade licenses ─────────────────────────────────────────────────────
  async createTradeLicense(input: {
    companyId: string;
    number: string;
    issuedAt?: Date | null;
    expiresAt?: Date | null;
  }): Promise<{ id: string }> {
    return this.run(async (tx) => {
      const tenantId = requireTenantContext().tenantId;
      const company = await tx.company.findUnique({
        where: { id: input.companyId },
        select: { id: true },
      });
      if (!company) throw new NotFoundError('company');
      const l = await tx.tradeLicense.create({
        data: {
          tenantId,
          companyId: input.companyId,
          number: input.number,
          issuedAt: input.issuedAt ?? null,
          expiresAt: input.expiresAt ?? null,
        },
        select: { id: true },
      });
      await this.audit.record(tx, {
        action: 'trade_license.created',
        resourceType: 'trade_license',
        resourceId: l.id,
        companyId: input.companyId,
      });
      return l;
    });
  }

  licensesExpiringBefore(when: Date) {
    return this.run((tx) =>
      tx.tradeLicense.findMany({
        where: { status: 'ACTIVE', expiresAt: { not: null, lte: when } },
        orderBy: { expiresAt: 'asc' },
        select: { id: true, companyId: true, number: true, expiresAt: true },
      }),
    );
  }
}
