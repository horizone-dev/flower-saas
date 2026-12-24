import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/require-permission.decorator.js';
import { ScopedParam } from '../../common/auth/pipeline.decorators.js';
import { ZodBody } from '../../common/validation/zod-body.js';
import { requireUuidParam } from '../../common/validation/uuid-param.js';
import {
  canonicalTrn,
  COMPANY_PROFILE_FIELDS,
  OrgRepository,
  type CompanyProfilePatch,
} from './org.repository.js';
import { OrgService } from './org.service.js';

const companySchema = z.object({
  legalNameEn: z.string().min(1).max(200),
  legalNameAr: z.string().max(200).optional(),
  crNumber: z.string().max(60).optional(),
  // the same canonical letter case as the profile route (an Oman TRN is stored as OM…, never om…)
  trn: z.string().max(60).overwrite(canonicalTrn).optional(),
  registeredAddress: z.string().max(500).optional(),
  // The fiscal source of truth (correction 4) — required so no company is ever
  // created without a resolvable currency/tax profile (task 2.7).
  countryCode: z.string().length(2),
});
/** line breaks as LF whatever the client sends (a browser textarea submits CRLF) — before trim and the length check */
const toLf = (v: string) => v.replace(/\r\n?/g, '\n');

/** an optional text field that may be cleared: LF line breaks, trimmed (plus an optional canonical form); blank → null */
const clearableText = (max: number, canonical: (v: string) => string = (v) => v) =>
  z
    .string()
    .overwrite(toLf)
    .overwrite(canonical)
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v));

/**
 * The stale-write precondition: the previous value of each field being changed, as the client last read it (`null` or
 * blank = it was empty). Compared — never stored — so the bound is generous; normalised like the field itself.
 */
const companyProfileExpectedSchema = z
  .object({
    legalNameEn: clearableText(1000),
    legalNameAr: clearableText(1000),
    trn: clearableText(1000, canonicalTrn),
    crNumber: clearableText(1000),
    registeredAddress: clearableText(1000),
  })
  .strict();

const changedProfileKeys = (o: Record<string, unknown>) =>
  COMPANY_PROFILE_FIELDS.filter((k) => o[k] !== undefined);

/**
 * MVP Task 2b — `PATCH /org/companies/:companyId/profile`. STRICT: an unknown key (countryCode, defaultCurrency,
 * accountingTimezone, status, fiscalConfig, tenantId, …) is a 400, so the company's country and currency can never be
 * changed through this route. Same length limits as company create. At least one field. `expected` is REQUIRED and
 * holds the previous value of exactly the fields being changed (see `OrgRepository.updateCompanyProfile`): a stale
 * one is `409 COMPANY_PROFILE_CONFLICT`. A TRN is stored with its letters in upper case (`om…` → `OM…`).
 */
const companyProfileSchema = z
  .object({
    legalNameEn: z.string().overwrite(toLf).trim().min(1).max(200).optional(),
    legalNameAr: clearableText(200),
    trn: clearableText(60, canonicalTrn),
    crNumber: clearableText(60),
    registeredAddress: clearableText(500),
    expected: companyProfileExpectedSchema,
  })
  .strict()
  .refine((o) => changedProfileKeys(o).length > 0, { message: 'at least one field is required' })
  .refine(
    (o) => {
      const changed = changedProfileKeys(o);
      const given = Object.keys(o.expected);
      return given.length === changed.length && changed.every((k) => given.includes(k));
    },
    {
      message: 'expected must hold the previous value of exactly the fields being changed',
      path: ['expected'],
    },
  );

const branchSchema = z.object({
  companyId: z.string().uuid(),
  name: z.string().min(1).max(120),
  timezone: z.string().max(64).optional(),
  weekendModel: z.enum(['FRI_SAT', 'SAT_SUN', 'SUN_ONLY']).optional(),
});
const posSchema = z.object({
  branchId: z.string().uuid(),
  code: z.string().min(1).max(40),
  name: z.string().min(1).max(120),
});
const licenseSchema = z.object({
  companyId: z.string().uuid(),
  number: z.string().min(1).max(80),
  issuedAt: z.string().datetime().optional(),
  expiresAt: z.string().datetime().optional(),
});
// registered_device_required is deliberately absent — no Phase 1 API can set it (amendment 1)
const branchSettingSchema = z.object({
  key: z.enum(['pos_scope_default_terminal', 'weekend_override', 'notes']),
  value: z.unknown(),
});

@Controller('org')
export class OrgController {
  constructor(
    private readonly repo: OrgRepository,
    private readonly org: OrgService,
  ) {}

  @Get('companies')
  @RequirePermission('settings:tenant:manage')
  companies() {
    return this.repo.listCompanies();
  }

  @Post('companies')
  @RequirePermission('settings:tenant:manage')
  createCompany(@Body(new ZodBody(companySchema)) dto: z.infer<typeof companySchema>) {
    return this.org.createCompany(dto);
  }

  /**
   * MVP Task 2b — update the company profile. `settings:tenant:manage` is a step-up permission
   * (`STEP_UP_PERMISSIONS`), so the policy engine demands a fresh step-up; `@ScopedParam` applies the caller's company
   * scope; the repository re-checks tenant ownership inside the RLS transaction (XT-1) — a foreign or unknown id is
   * the same 404. The id is validated first, with a fixed message that never echoes it.
   */
  @Patch('companies/:companyId/profile')
  @RequirePermission('settings:tenant:manage')
  @ScopedParam({ company: 'companyId' })
  updateCompanyProfile(
    @Param('companyId') companyId: string,
    @Body(new ZodBody(companyProfileSchema)) dto: z.infer<typeof companyProfileSchema>,
  ) {
    const patch: CompanyProfilePatch = {};
    const expected: CompanyProfilePatch = {};
    for (const key of COMPANY_PROFILE_FIELDS) {
      const value = dto[key];
      if (value === undefined) continue;
      (patch as Record<string, unknown>)[key] = value;
      (expected as Record<string, unknown>)[key] = dto.expected[key] ?? null;
    }
    return this.repo.updateCompanyProfile(requireUuidParam(companyId), patch, expected);
  }

  @Get('branches')
  @RequirePermission('settings:tenant:manage')
  branches() {
    return this.repo.listBranches();
  }

  @Post('branches')
  @RequirePermission('settings:tenant:manage')
  createBranch(@Body(new ZodBody(branchSchema)) dto: z.infer<typeof branchSchema>) {
    // `companyId` is a body field, not a route param — the repository re-checks
    // the company belongs to the caller's tenant inside the RLS transaction.
    return this.org.createBranch(dto);
  }

  @Get('branches/:branchId/settings')
  @RequirePermission('settings:branch:manage')
  @ScopedParam({ branch: 'branchId' })
  branchSettings(@Param('branchId') branchId: string) {
    return this.repo.branchSettings(branchId);
  }

  @Put('branches/:branchId/settings')
  @RequirePermission('settings:branch:manage')
  @ScopedParam({ branch: 'branchId' })
  async setBranchSetting(
    @Param('branchId') branchId: string,
    @Body(new ZodBody(branchSettingSchema)) dto: z.infer<typeof branchSettingSchema>,
  ) {
    // `registered_device_required` is not in the schema enum — no Phase 1 API can
    // set it (amendment 1); a request naming it fails validation with a 400.
    await this.repo.setBranchSetting(branchId, dto.key, dto.value);
    return { status: 'ok' };
  }

  @Get('pos-terminals')
  @RequirePermission('settings:tenant:manage')
  posTerminals() {
    return this.repo.listPosTerminals();
  }

  @Post('pos-terminals')
  @RequirePermission('settings:tenant:manage')
  createPos(@Body(new ZodBody(posSchema)) dto: z.infer<typeof posSchema>) {
    return this.org.createPosTerminal(dto);
  }

  @Post('trade-licenses')
  @RequirePermission('settings:tenant:manage')
  createLicense(@Body(new ZodBody(licenseSchema)) dto: z.infer<typeof licenseSchema>) {
    return this.repo.createTradeLicense({
      companyId: dto.companyId,
      number: dto.number,
      issuedAt: dto.issuedAt ? new Date(dto.issuedAt) : null,
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
    });
  }

  @Get('licenses/expiring')
  @RequirePermission('settings:tenant:manage')
  expiring(@Query('withinDays') withinDays?: string) {
    const days = Math.min(365, Math.max(1, Number(withinDays) || 60));
    return this.repo.licensesExpiringBefore(new Date(Date.now() + days * 86_400_000));
  }
}
