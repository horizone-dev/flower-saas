import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { runPlatform, type PrismaClient, ACCOUNTING_REFERENCE_ACCOUNTS } from '@flower/db';
import { DbService } from '../../common/data/index.js';
import { AuditWriter } from '../../common/audit/audit.writer.js';
import { OutboxWriter } from '../../common/audit/outbox.writer.js';
import { DomainError } from '../../common/errors/domain-error.js';
import { assertValidIanaTimezone } from '../accounting/posting-date.js';
import { SYSTEM_ROLE_TEMPLATES } from './system-roles.js';
import { applyBusinessTypeTemplate } from './catalog-capability.repository.js';

export interface ProvisionInput {
  slug: string;
  name: string;
  region: string;
  companyCountryCode: string;
  /** Business-Type preset — REQUIRED for a new tenant (owner §1 / spec §I.1). A
   *  `business_type_template.key`. Unknown / DEPRECATED -> 422 (rolls the whole
   *  provisioning transaction back). */
  businessTypeKey: string;
  planVersionId: string;
  companyLegalNameEn: string;
  branchName: string;
  branchTimezone: string;
  posTerminalCode: string;
  ownerEmail: string;
  setPasswordTokenHash: string;
  setPasswordExpiresAt: Date;
  entitlements: { moduleKey: string; enabled: boolean }[];
  limits: { limitKey: string; value: bigint }[];
  actorPlatformUserId: string | null;
}

/**
 * MVP Task 2b — the accounting timezone a newly provisioned company is stamped with: the country's
 * `defaultTimezone`, which must be present and a valid IANA zone by the project's one validator
 * (`assertValidIanaTimezone`, reused, never duplicated). Anything else is `422 COUNTRY_TIMEZONE_NOT_CONFIGURED`;
 * the message names the country code only (reference data, not caller input) and never echoes the stored value.
 */
export function provisioningTimezoneOf(country: {
  code: string;
  defaultTimezone: string | null;
}): string {
  const tz = country.defaultTimezone;
  const refuse = (): never => {
    throw new DomainError(
      'COUNTRY_TIMEZONE_NOT_CONFIGURED',
      `country "${country.code}" has no valid timezone configured, so a company cannot be provisioned in it`,
      422,
    );
  };
  if (typeof tz !== 'string' || tz.trim() === '' || tz.trim() !== tz) return refuse();
  try {
    assertValidIanaTimezone(tz);
  } catch (err) {
    if (err instanceof DomainError) return refuse();
    throw err;
  }
  return tz;
}

export interface ProvisionResult {
  tenantId: string;
  companyId: string;
  branchId: string;
  posTerminalId: string;
  ownerUserId: string;
}

@Injectable()
export class ProvisioningRepository {
  constructor(
    private readonly db: DbService,
    private readonly outbox: OutboxWriter,
    private readonly audit: AuditWriter,
  ) {}
  private get c(): PrismaClient {
    return this.db.platformClient();
  }

  /**
   * The whole of provisioning in ONE transaction (amendment 3 — no external side
   * effect inside; `outbox` rows represent them). Multiple `audit_log` rows —
   * one per auditable effect (amendment 2).
   */
  async provision(input: ProvisionInput): Promise<ProvisionResult> {
    return runPlatform(
      this.c,
      async (tx) => {
        const tenantId = randomUUID();
        const companyId = randomUUID();
        const branchId = randomUUID();
        const posTerminalId = randomUUID();
        const ownerUserId = randomUUID();
        const now = new Date();

        await tx.tenant.create({
          data: {
            id: tenantId,
            slug: input.slug,
            name: input.name,
            region: input.region,
            status: 'DRAFT',
            planVersionId: input.planVersionId,
          },
        });

        if (input.entitlements.length > 0) {
          await tx.tenantEntitlement.createMany({
            data: input.entitlements.map((e) => ({
              tenantId,
              moduleKey: e.moduleKey,
              enabled: e.enabled,
              source: 'DEFAULT',
            })),
          });
        }
        if (input.limits.length > 0) {
          await tx.tenantLimit.createMany({
            data: input.limits.map((l) => ({ tenantId, limitKey: l.limitKey, value: l.value })),
          });
        }

        // 13 system roles + their permissions
        for (const tpl of SYSTEM_ROLE_TEMPLATES) {
          const role = await tx.role.create({
            data: { tenantId, key: tpl.key, name: tpl.name, isSystem: true },
          });
          if (tpl.permissions.length > 0) {
            await tx.rolePermission.createMany({
              data: tpl.permissions.map((permissionKey) => ({
                tenantId,
                roleId: role.id,
                permissionKey,
              })),
            });
          }
        }
        const ownerRole = await tx.role.findUniqueOrThrow({
          where: { tenantId_key: { tenantId, key: 'owner' } },
          select: { id: true },
        });

        // Resolve country -> default currency inside THIS transaction, from
        // the same authoritative reference row the company will be stamped
        // with — never two separate reads that could observe different
        // reference data (task 2.7, owner rule 6: "provisioning must set
        // country_code + default currency + stable fiscal defaults atomically
        // from the same authoritative country reference"). `fiscalConfig`
        // starts as an empty, non-secret profile stub — task 2.7 builds no
        // e-invoicing adapter (Z-8 gate, untouched); real profile fields land
        // when a provider is actually onboarded.
        const country = await tx.country.findUnique({
          where: { code: input.companyCountryCode },
          select: { code: true, defaultCurrencyCode: true, defaultTimezone: true, active: true },
        });
        if (!country || !country.active) {
          throw new DomainError(
            'UNKNOWN_COUNTRY',
            `"${input.companyCountryCode}" is not a known, active country`,
            422,
          );
        }
        // MVP Task 2b — fail closed: the company's accounting timezone is seeded from this same country row, so a
        // country without a valid one would create a company that cannot post (ACCOUNTING_TIMEZONE_NOT_CONFIGURED)
        // with nothing in the setup flow able to detect why. Refused here, inside the provisioning transaction, so
        // the tenant / roles / limits already written above roll back with it — nothing is written and nothing is
        // cached as an idempotent result.
        const accountingTimezone = provisioningTimezoneOf(country);

        await tx.company.create({
          data: {
            id: companyId,
            tenantId,
            legalNameEn: input.companyLegalNameEn,
            countryCode: country.code,
            defaultCurrency: country.defaultCurrencyCode,
            // task 3b.1 — one-time seed from the same authoritative country
            // reference row read above; never re-read/re-applied afterward.
            // Provisioning-default reference data only (Country.defaultTimezone) —
            // Company.accountingTimezone is the sole financial-posting authority
            // from this point on.
            accountingTimezone,
            fiscalConfig: {},
            status: 'ACTIVE',
          },
        });

        // task 3b.1 — the 14 frozen Chart-of-Accounts rows, one GL per Company.
        // Additive to this same provisioning transaction; `key`/`category` are
        // immutable, `displayCode`/`displayName` seed the owner-editable fields.
        await tx.account.createMany({
          data: ACCOUNTING_REFERENCE_ACCOUNTS.map((a) => ({
            tenantId,
            companyId,
            key: a.key,
            category: a.category,
            displayCode: a.defaultDisplayCode,
            displayName: a.defaultDisplayName,
          })),
        });
        await tx.branch.create({
          data: {
            id: branchId,
            tenantId,
            companyId,
            name: input.branchName,
            timezone: input.branchTimezone,
            status: 'ACTIVE',
          },
        });
        await tx.posTerminal.create({
          data: {
            id: posTerminalId,
            tenantId,
            companyId,
            branchId,
            code: input.posTerminalCode,
            name: `${input.branchName} — Terminal 1`,
            status: 'ACTIVE',
          },
        });

        await tx.user.create({
          data: {
            id: ownerUserId,
            tenantId,
            accountType: 'OWNER',
            email: input.ownerEmail,
            status: 'ACTIVE',
          },
        });
        await tx.userRole.create({
          data: { tenantId, userId: ownerUserId, roleId: ownerRole.id },
        });
        await tx.dataScopeAssignment.create({
          data: {
            tenantId,
            userId: ownerUserId,
            companyScopeAll: true,
            branchScopeAll: true,
            companyIds: [],
            branchIds: [],
          },
        });
        await tx.setPasswordToken.create({
          data: {
            tenantId,
            userId: ownerUserId,
            tokenHash: input.setPasswordTokenHash,
            expiresAt: input.setPasswordExpiresAt,
            createdByPlatformUserId: input.actorPlatformUserId,
          },
        });

        // audit — one row per auditable effect (amendment 2)
        const auditBase = {
          tenantId,
          actorPlatformUserId: input.actorPlatformUserId,
          actorAccountType: 'PLATFORM',
          at: now,
        } as const;
        await tx.auditLog.createMany({
          data: [
            {
              ...auditBase,
              action: 'tenant.created',
              resourceType: 'tenant',
              resourceId: tenantId,
            },
            {
              ...auditBase,
              action: 'company.created',
              resourceType: 'company',
              resourceId: companyId,
            },
            {
              ...auditBase,
              action: 'branch.created',
              resourceType: 'branch',
              resourceId: branchId,
            },
            {
              ...auditBase,
              action: 'pos_terminal.created',
              resourceType: 'pos_terminal',
              resourceId: posTerminalId,
            },
            {
              ...auditBase,
              action: 'user.created',
              resourceType: 'user',
              resourceId: ownerUserId,
              reason: 'first owner (provisioning)',
            },
          ],
        });

        // Business-Type template snapshot (task 3.1 / spec §I). GENERIC — the
        // same code path for all 35 presets, `CUSTOM` included (no key branch).
        // Unknown / DEPRECATED template -> DomainError(422) -> the whole
        // provisioning transaction rolls back (no partial tenant, no partial
        // capability rows) — same guarantee as the UNKNOWN_COUNTRY path above.
        await applyBusinessTypeTemplate(tx, this.audit, {
          tenantId,
          businessTypeKey: input.businessTypeKey,
          actorPlatformUserId: input.actorPlatformUserId,
          now,
        });

        // external effects (owner invite, etc.) go via the outbox — never a call
        // inside this transaction (amendment 3). The dispatcher is Phase 2.
        await this.outbox.enqueue(tx, {
          tenantId,
          aggregateType: 'tenant',
          aggregateId: tenantId,
          eventType: 'tenant.provisioned',
          payload: { tenantId, ownerUserId, ownerEmail: input.ownerEmail },
        });

        await tx.tenant.update({ where: { id: tenantId }, data: { status: 'ACTIVE' } });

        return { tenantId, companyId, branchId, posTerminalId, ownerUserId };
      },
      { timeout: 30_000, maxWait: 20_000 },
    );
  }

  slugTaken(slug: string): Promise<boolean> {
    return runPlatform(this.c, (tx) =>
      tx.tenant.findUnique({ where: { slug }, select: { id: true } }).then((t) => t !== null),
    );
  }
}
