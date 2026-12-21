import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { startTestStack, migrateTestDb, type TestStack } from '@flower/testing';
import { PLATFORM_PERMISSIONS } from '@flower/permissions';
import pg from 'pg';
import { AppModule } from '../../app.module.js';
import { AllExceptionsFilter } from '../../common/errors/all-exceptions.filter.js';
import { installRequestContext } from '../../common/context/index.js';
import { JwtService } from '../../common/auth/jwt.service.js';
import { SessionStore } from '../../common/auth/session-store.js';
import { assertEveryRouteDeclaresIntent } from '../../common/auth/route-coverage.js';
import type { MfaLevel } from '../../common/context/index.js';
import type { SessionData } from '../../common/auth/session.types.js';
import { SYSTEM_ROLE_TEMPLATES } from '../platform/system-roles.js';

const PLAN_V = '00000000-0000-7000-8000-0000000f2b01';
const PLATFORM_USER = '00000000-0000-7000-8000-0000000f2b02';
/** the real system owner role's permission set (as a provisioned owner holds it) */
const ownerPerms = [...SYSTEM_ROLE_TEMPLATES.find((r) => r.key === 'owner')!.permissions];

/**
 * MVP Task 2b — setup backend completion, against the real AppModule on a real Postgres + Redis:
 *  A. DUP-TILL: a duplicate POS terminal (till) code is a clean `409 POS_TERMINAL_CODE_EXISTS` — never a 500, never a
 *     database detail, never a second row — also under a concurrent burst.
 *  B. the company localization profile exposes `accountingTimezone`; Super Admin provisioning refuses (422, nothing
 *     written) a country without a valid timezone.
 *  C. `PATCH /org/companies/:companyId/profile` — the company profile (legal names, TRN, CR number, registered address):
 *     permission + step-up, tenant-checked (a foreign or unknown company is the same 404), audited with old and new
 *     values, country / currency / timezone not writable, and — because issued invoices and VAT receipts carry no
 *     seller snapshot and read the company row live — the seller identity is frozen once the company has financial
 *     history (an invoice or a journal entry), so nothing already issued can change retroactively.
 */
describe('MVP Task 2b — setup backend completion (integration)', () => {
  let stack: TestStack;
  let app: NestFastifyApplication;
  let jwt: JwtService;
  let store: SessionStore;

  const A = { tenantId: '', companyId: '', branchId: '', ownerUserId: '' };
  const B = { tenantId: '', companyId: '', branchId: '', ownerUserId: '' };

  let ownerA: string; // OWNER of A, stepped up
  let ownerANoStepUp: string; // OWNER of A, MFA only
  let ownerAScopedElsewhere: string; // holds the permission but is scoped to another company id
  let managerA: string; // a branch user without settings:tenant:manage
  let ownerB: string; // OWNER of B, stepped up

  beforeAll(async () => {
    stack = await startTestStack({ services: ['postgres', 'redis'] });
    migrateTestDb(stack.postgres.url);
    await seed(stack.postgres.url);

    process.env['DATABASE_URL'] = stack.postgres.url;
    process.env['PLATFORM_DATABASE_URL'] = stack.postgres.url;
    process.env['REDIS_URL'] = stack.redis.url;
    process.env['AUTH_JWT_SECRET'] = 'integration-test-jwt-secret-0000000000';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('v1', { exclude: ['healthz', 'readyz'] });
    app.useGlobalFilters(new AllExceptionsFilter());
    installRequestContext(app.getHttpAdapter().getInstance());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    jwt = app.get(JwtService);
    store = app.get(SessionStore);

    const pa = await provision('t2b-a', 'AE', 'prov-t2b-a');
    expect(pa.statusCode, pa.body).toBe(201);
    Object.assign(A, pa.json());
    const pb = await provision('t2b-b', 'AE', 'prov-t2b-b');
    expect(pb.statusCode, pb.body).toBe(201);
    Object.assign(B, pb.json());

    const owner = (tenantId: string, userId: string, sid: string, mfaLevel: MfaLevel) =>
      mintTenant(sid, {
        tenantId,
        userId,
        accountType: 'OWNER',
        mfaLevel,
        permissions: ownerPerms,
        companyScope: 'ALL',
        branchScope: 'ALL',
      });
    ownerA = await owner(A.tenantId, A.ownerUserId, 't2b-owner-a', 'STEP_UP');
    ownerANoStepUp = await owner(A.tenantId, A.ownerUserId, 't2b-owner-a-mfa', 'MFA');
    ownerB = await owner(B.tenantId, B.ownerUserId, 't2b-owner-b', 'STEP_UP');
    ownerAScopedElsewhere = await mintTenant('t2b-owner-a-other-scope', {
      tenantId: A.tenantId,
      userId: A.ownerUserId,
      accountType: 'USER',
      mfaLevel: 'STEP_UP',
      permissions: ownerPerms,
      companyScope: [randomUUID()],
      branchScope: 'ALL',
    });
    managerA = await mintTenant('t2b-manager-a', {
      tenantId: A.tenantId,
      userId: '00000000-0000-7000-8000-0000000f2baa',
      accountType: 'USER',
      mfaLevel: 'STEP_UP',
      permissions: ['users:view', 'audit:view', 'settings:branch:manage'],
      companyScope: [A.companyId],
      branchScope: [A.branchId],
    });
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await stack?.stop();
    for (const k of ['DATABASE_URL', 'PLATFORM_DATABASE_URL', 'REDIS_URL', 'AUTH_JWT_SECRET']) {
      delete process.env[k];
    }
  });

  // ── helpers ──────────────────────────────────────────────────────────────
  async function provision(slug: string, country: string, idem: string) {
    return app.inject({
      method: 'POST',
      url: '/v1/platform/tenants',
      payload: {
        slug,
        name: `${slug} FZE`,
        region: 'AE',
        companyCountryCode: country,
        businessTypeKey: 'CUSTOM',
        planVersionId: PLAN_V,
        ownerEmail: `owner@${slug}.test`,
      },
      headers: { authorization: `Bearer ${await mintPlatform()}`, 'idempotency-key': idem },
    });
  }

  async function mintPlatform(): Promise<string> {
    const s = baseSession(`t2b-plat-${randomUUID()}`, 'platform');
    s.platformUserId = PLATFORM_USER;
    s.accountType = 'PLATFORM';
    s.mfaLevel = 'STEP_UP';
    s.stepUpUntil = Date.now() + 600_000;
    s.access = {
      effectivePermissions: [...PLATFORM_PERMISSIONS],
      companyScope: 'ALL',
      branchScope: 'ALL',
      perBranchOverlay: {},
      entitledModules: [],
      planKey: null,
    };
    await store.set(s);
    return jwt.sign({ sub: PLATFORM_USER, sid: s.sessionId, aud: 'platform' });
  }

  async function mintTenant(
    sessionId: string,
    o: {
      tenantId: string;
      userId: string;
      accountType: SessionData['accountType'];
      mfaLevel: MfaLevel;
      permissions: string[];
      companyScope: 'ALL' | string[];
      branchScope: 'ALL' | string[];
    },
  ): Promise<string> {
    const s = baseSession(sessionId, 'tenant');
    s.tenantId = o.tenantId;
    s.userId = o.userId;
    s.accountType = o.accountType;
    s.mfaLevel = o.mfaLevel;
    s.stepUpUntil = o.mfaLevel === 'STEP_UP' ? Date.now() + 600_000 : null;
    s.access = {
      effectivePermissions: o.permissions,
      companyScope: o.companyScope,
      branchScope: o.branchScope,
      perBranchOverlay: {},
      entitledModules: [],
      planKey: null,
    };
    await store.set(s);
    return jwt.sign({ sub: o.userId, sid: s.sessionId, aud: 'tenant', tid: o.tenantId });
  }

  function baseSession(sessionId: string, realm: 'tenant' | 'platform'): SessionData {
    return {
      sessionId,
      realm,
      familyId: 'f',
      tenantId: null,
      userId: null,
      platformUserId: null,
      accountType: 'USER',
      posTerminalId: null,
      deviceId: null,
      mfaLevel: 'NONE',
      stepUpUntil: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      revokedAt: null,
      revokeReason: null,
      impersonatorPlatformUserId: null,
      access: null,
    };
  }

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const post = (url: string, body: Record<string, unknown>, token: string) =>
    app.inject({ method: 'POST', url: `/v1${url}`, payload: body, headers: auth(token) });
  const patch = (url: string, body: unknown, token: string) =>
    app.inject({
      method: 'PATCH',
      url: `/v1${url}`,
      payload: body as Record<string, unknown>,
      headers: auth(token),
    });
  const get = (url: string, token: string) =>
    app.inject({ method: 'GET', url: `/v1${url}`, headers: auth(token) });
  const errCode = (r: { json: () => unknown }): string | undefined =>
    (r.json() as { error?: { code?: string } }).error?.code;

  async function q<T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const c = new pg.Client({ connectionString: stack.postgres.url });
    await c.connect();
    try {
      return (await c.query(text, params)).rows as T[];
    } finally {
      await c.end();
    }
  }
  const one = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    (await q<T>(text, params))[0]!;

  const terminalCodes = async (tenantId: string) =>
    (
      await q<{ code: string }>(
        `SELECT code FROM pos_terminal WHERE "tenantId" = $1 ORDER BY code`,
        [tenantId],
      )
    ).map((r) => r.code);

  interface CompanyRow {
    legalNameEn: string;
    legalNameAr: string | null;
    trn: string | null;
    crNumber: string | null;
    registeredAddress: string | null;
    countryCode: string | null;
    defaultCurrency: string | null;
    accountingTimezone: string | null;
    fiscalConfig: unknown;
    status: string;
    tenantId: string;
  }
  const companyRow = (companyId: string) =>
    one<CompanyRow>(
      `SELECT "legalNameEn","legalNameAr",trn,"crNumber","registeredAddress","countryCode","defaultCurrency",
              "accountingTimezone","fiscalConfig",status,"tenantId"
         FROM company WHERE id = $1`,
      [companyId],
    );

  const PROFILE_KEYS = [
    'legalNameEn',
    'legalNameAr',
    'trn',
    'crNumber',
    'registeredAddress',
  ] as const;
  /**
   * The profile PATCH with its stale-write precondition: `expected` holds the previous values of exactly the profile
   * fields sent. Unless given, they are read from the row as stored now (raw — the server compares in normal form), so a
   * test that is not about concurrency sends what a client that has just loaded the page would send.
   */
  async function patchProfile(
    companyId: string,
    body: Record<string, unknown>,
    token: string,
    expected?: Record<string, unknown>,
  ) {
    let exp = expected;
    if (!exp) {
      const row = (
        await q<Record<string, unknown>>(
          `SELECT "legalNameEn","legalNameAr",trn,"crNumber","registeredAddress" FROM company WHERE id = $1`,
          [companyId],
        )
      )[0];
      exp = {};
      for (const k of PROFILE_KEYS) if (k in body) exp[k] = row?.[k] ?? null;
    }
    return patch(`/org/companies/${companyId}/profile`, { ...body, expected: exp }, token);
  }

  const profileAudits = (tenantId: string) =>
    q<{
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      actorUserId: string;
      companyId: string;
      resourceId: string;
    }>(
      `SELECT before, after, "actorUserId", "companyId", "resourceId" FROM audit_log
        WHERE "tenantId" = $1 AND action = 'company.profile_updated' ORDER BY at, id`,
      [tenantId],
    );

  /** No database internals in an error body: no SQLSTATE, no Prisma code, no constraint / table / column name. */
  function expectNoDbInternals(body: string): void {
    for (const needle of [
      '23505',
      'P2002',
      'P2039',
      'pos_terminal',
      'tenantId_code',
      'Unique constraint',
      'unique constraint',
      'duplicate key',
      'prisma',
      'Prisma',
      'constraint',
      'SQLSTATE',
      'stack',
    ]) {
      expect(body, `error body leaked "${needle}"`).not.toContain(needle);
    }
  }

  // ── G8 ───────────────────────────────────────────────────────────────────
  it('every route — including the new company profile route — declares a permission or @Public (G8)', () => {
    expect(() => assertEveryRouteDeclaresIntent(app)).not.toThrow();
  });

  // ── A. duplicate till code ───────────────────────────────────────────────
  describe('A. duplicate POS terminal code', () => {
    it('a new code still registers (201) and is audited', async () => {
      const r = await post(
        '/org/pos-terminals',
        { branchId: A.branchId, code: 'T2B-01', name: 'Front' },
        ownerA,
      );
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json()).toEqual({ id: expect.any(String) });
      expect(await terminalCodes(A.tenantId)).toEqual(['POS-01', 'T2B-01']);
    });

    it('the same code again is 409 POS_TERMINAL_CODE_EXISTS with no database internals, and no second row', async () => {
      const auditsBefore = await one<{ n: string }>(
        `SELECT count(*)::text AS n FROM audit_log WHERE "tenantId" = $1 AND action = 'pos_terminal.created'`,
        [A.tenantId],
      );
      const dup = await post(
        '/org/pos-terminals',
        { branchId: A.branchId, code: 'T2B-01', name: 'Again' },
        ownerA,
      );
      expect(dup.statusCode, dup.body).toBe(409);
      expect(errCode(dup)).toBe('POS_TERMINAL_CODE_EXISTS');
      expectNoDbInternals(dup.body);
      expect(dup.body).not.toContain('T2B-01'); // the caller's value is not echoed
      expect(await terminalCodes(A.tenantId)).toEqual(['POS-01', 'T2B-01']);
      // the refused create left no audit row (it rolled back with the failed insert)
      const auditsAfter = await one<{ n: string }>(
        `SELECT count(*)::text AS n FROM audit_log WHERE "tenantId" = $1 AND action = 'pos_terminal.created'`,
        [A.tenantId],
      );
      expect(auditsAfter.n).toBe(auditsBefore.n);
    });

    it('the provisioned POS-01 code is also protected (409, not 500)', async () => {
      const dup = await post(
        '/org/pos-terminals',
        { branchId: A.branchId, code: 'POS-01', name: 'Clash' },
        ownerA,
      );
      expect(dup.statusCode, dup.body).toBe(409);
      expect(errCode(dup)).toBe('POS_TERMINAL_CODE_EXISTS');
    });

    it('a concurrent burst of the same new code: exactly one 201, every other request 409, one row, one audit row', async () => {
      const N = 12;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          post(
            '/org/pos-terminals',
            { branchId: A.branchId, code: 'T2B-RACE', name: `Race ${i}` },
            ownerA,
          ),
        ),
      );
      const statuses = results.map((r) => r.statusCode).sort();
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409)).toHaveLength(N - 1);
      for (const r of results.filter((x) => x.statusCode === 409)) {
        expect(errCode(r)).toBe('POS_TERMINAL_CODE_EXISTS');
        expectNoDbInternals(r.body);
      }
      const rows = await q(
        `SELECT id FROM pos_terminal WHERE "tenantId" = $1 AND code = 'T2B-RACE'`,
        [A.tenantId],
      );
      expect(rows).toHaveLength(1);
      const audits = await q(
        `SELECT id FROM audit_log WHERE "tenantId" = $1 AND action = 'pos_terminal.created' AND "resourceId" = $2`,
        [A.tenantId, (rows[0] as { id: string }).id],
      );
      expect(audits).toHaveLength(1);
    });

    it('codes are unique per workspace only: another tenant may use the same code (no cross-tenant oracle)', async () => {
      const r = await post(
        '/org/pos-terminals',
        { branchId: B.branchId, code: 'T2B-01', name: 'B front' },
        ownerB,
      );
      expect(r.statusCode, r.body).toBe(201);
      expect(await terminalCodes(B.tenantId)).toEqual(['POS-01', 'T2B-01']);
    });

    it('other failures are unchanged: an unknown branch is still a clean 404', async () => {
      const r = await post(
        '/org/pos-terminals',
        { branchId: randomUUID(), code: 'T2B-404', name: 'x' },
        ownerA,
      );
      expect(r.statusCode).toBe(404);
      expect(errCode(r)).toBe('NOT_FOUND');
    });
  });

  // ── B. accounting timezone ───────────────────────────────────────────────
  describe('B. accounting timezone', () => {
    it('provisioning stamped the country timezone; the localization profile exposes it', async () => {
      expect((await companyRow(A.companyId)).accountingTimezone).toBe('Asia/Dubai');
      const r = await get(`/localization/companies/${A.companyId}`, ownerA);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({
        companyId: A.companyId,
        countryCode: 'AE',
        accountingTimezone: 'Asia/Dubai',
      });
    });

    it('a company whose accounting timezone is not configured reads as null (never a silent default)', async () => {
      await q(`UPDATE company SET "accountingTimezone" = NULL WHERE id = $1`, [B.companyId]);
      try {
        const r = await get(`/localization/companies/${B.companyId}`, ownerB);
        expect(r.statusCode, r.body).toBe(200);
        expect(r.json().accountingTimezone).toBeNull();
      } finally {
        await q(`UPDATE company SET "accountingTimezone" = 'Asia/Dubai' WHERE id = $1`, [
          B.companyId,
        ]);
      }
    });

    it('the profile stays tenant-scoped: another tenant reading it gets 404', async () => {
      const r = await get(`/localization/companies/${A.companyId}`, ownerB);
      expect(r.statusCode).toBe(404);
    });

    const provisionedRows = async (slug: string) => ({
      tenants: (await q(`SELECT id FROM tenant WHERE slug = $1`, [slug])).length,
      companies: (
        await q(
          `SELECT c.id FROM company c JOIN tenant t ON t.id = c."tenantId" WHERE t.slug = $1`,
          [slug],
        )
      ).length,
      users: (await q(`SELECT id FROM "user" WHERE email = $1`, [`owner@${slug}.test`])).length,
    });

    it.each([
      ['ZN', 'a country with no timezone (NULL)'],
      ['ZE', 'a country with an empty timezone'],
      ['ZI', 'a country with an invalid timezone'],
    ])('provisioning %s (%s) is refused with 422 and writes nothing', async (country) => {
      const slug = `t2b-tz-${country.toLowerCase()}`;
      const auditBefore = await one<{ n: string }>(`SELECT count(*)::text AS n FROM audit_log`);
      const outboxBefore = await one<{ n: string }>(`SELECT count(*)::text AS n FROM outbox`);
      const r = await provision(slug, country, `prov-${slug}`);
      expect(r.statusCode, r.body).toBe(422);
      expect(errCode(r)).toBe('COUNTRY_TIMEZONE_NOT_CONFIGURED');
      expectNoDbInternals(r.body);
      expect(await provisionedRows(slug)).toEqual({ tenants: 0, companies: 0, users: 0 });
      expect((await one<{ n: string }>(`SELECT count(*)::text AS n FROM audit_log`)).n).toBe(
        auditBefore.n,
      );
      expect((await one<{ n: string }>(`SELECT count(*)::text AS n FROM outbox`)).n).toBe(
        outboxBefore.n,
      );
      // the refusal is not cached as an idempotent result: once the reference data is fixed, the same key provisions
      await q(`UPDATE country SET "defaultTimezone" = 'Asia/Dubai' WHERE code = $1`, [country]);
      try {
        const again = await provision(slug, country, `prov-${slug}`);
        expect(again.statusCode, again.body).toBe(201);
        expect((await companyRow(again.json().companyId)).accountingTimezone).toBe('Asia/Dubai');
      } finally {
        await q(`UPDATE country SET "defaultTimezone" = $2 WHERE code = $1`, [
          country,
          country === 'ZN' ? null : country === 'ZE' ? '' : 'Not/A_Zone',
        ]);
      }
    });
  });

  // ── C. company profile ───────────────────────────────────────────────────
  describe('C. company profile update', () => {
    it('the owner updates the legal names, TRN, CR number and address; the response and the row agree', async () => {
      const r = await patchProfile(
        A.companyId,
        {
          legalNameEn: 'Wizard Flowers Trading LLC',
          legalNameAr: 'ورود الساحر للتجارة',
          trn: '100123456700003',
          crNumber: 'CN-7654321',
          registeredAddress: 'Unit 4, Al Wasl Road, Dubai',
        },
        ownerA,
      );
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toEqual({
        id: A.companyId,
        legalNameEn: 'Wizard Flowers Trading LLC',
        legalNameAr: 'ورود الساحر للتجارة',
        trn: '100123456700003',
        crNumber: 'CN-7654321',
        registeredAddress: 'Unit 4, Al Wasl Road, Dubai',
        countryCode: 'AE',
        defaultCurrency: 'AED',
      });
      expect(await companyRow(A.companyId)).toMatchObject({
        legalNameEn: 'Wizard Flowers Trading LLC',
        trn: '100123456700003',
        crNumber: 'CN-7654321',
        registeredAddress: 'Unit 4, Al Wasl Road, Dubai',
        countryCode: 'AE',
        defaultCurrency: 'AED',
        accountingTimezone: 'Asia/Dubai',
        tenantId: A.tenantId,
      });
    });

    it('the change is audited under the tenant with the owner as actor and the exact old and new values', async () => {
      const audits = await profileAudits(A.tenantId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorUserId: A.ownerUserId,
        companyId: A.companyId,
        resourceId: A.companyId,
      });
      expect(audits[0]!.before).toEqual({
        legalNameEn: 't2b-a FZE',
        legalNameAr: null,
        trn: null,
        crNumber: null,
        registeredAddress: null,
      });
      expect(audits[0]!.after).toEqual({
        legalNameEn: 'Wizard Flowers Trading LLC',
        legalNameAr: 'ورود الساحر للتجارة',
        trn: '100123456700003',
        crNumber: 'CN-7654321',
        registeredAddress: 'Unit 4, Al Wasl Road, Dubai',
      });
    });

    it('a partial update changes only the fields sent, and audits only what changed', async () => {
      const r = await patchProfile(
        A.companyId,
        { registeredAddress: 'Unit 5, Al Wasl Road' },
        ownerA,
      );
      expect(r.statusCode, r.body).toBe(200);
      expect((await companyRow(A.companyId)).trn).toBe('100123456700003');
      const audits = await profileAudits(A.tenantId);
      expect(audits).toHaveLength(2);
      expect(audits[1]!.before).toEqual({ registeredAddress: 'Unit 4, Al Wasl Road, Dubai' });
      expect(audits[1]!.after).toEqual({ registeredAddress: 'Unit 5, Al Wasl Road' });
    });

    it('optional fields can be cleared with null; a repeat of the current values is a no-op with no audit row', async () => {
      const cleared = await patchProfile(A.companyId, { legalNameAr: null }, ownerA);
      expect(cleared.statusCode, cleared.body).toBe(200);
      expect(cleared.json().legalNameAr).toBeNull();
      expect(await profileAudits(A.tenantId)).toHaveLength(3);
      const same = await patchProfile(
        A.companyId,
        { legalNameAr: null, crNumber: 'CN-7654321' },
        ownerA,
      );
      expect(same.statusCode, same.body).toBe(200);
      expect(await profileAudits(A.tenantId)).toHaveLength(3);
    });

    it('company list carries the registered address the wizard shows', async () => {
      const r = await get('/org/companies', ownerA);
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual([
        expect.objectContaining({ id: A.companyId, registeredAddress: 'Unit 5, Al Wasl Road' }),
      ]);
    });

    it.each([
      ['countryCode', { countryCode: 'SA' }],
      ['defaultCurrency', { defaultCurrency: 'SAR' }],
      ['accountingTimezone', { accountingTimezone: 'Asia/Riyadh' }],
      ['tenantId', { tenantId: B.tenantId }],
      ['status', { status: 'INACTIVE' }],
      ['fiscalConfig', { fiscalConfig: { x: 1 } }],
      ['a valid field next to countryCode', { legalNameEn: 'Sneaky', countryCode: 'SA' }],
    ])('%s cannot be written through this route (400, nothing changes)', async (_label, body) => {
      const before = await companyRow(A.companyId);
      const audits = (await profileAudits(A.tenantId)).length;
      const r = await patchProfile(A.companyId, body, ownerA);
      expect(r.statusCode, r.body).toBe(400);
      expect(errCode(r)).toBe('VALIDATION_FAILED');
      expect(await companyRow(A.companyId)).toEqual(before);
      expect(await profileAudits(A.tenantId)).toHaveLength(audits);
    });

    it.each([
      ['an empty body', {}],
      ['an empty legal name', { legalNameEn: '   ' }],
      ['a null legal name', { legalNameEn: null }],
      ['an over-long TRN', { trn: 'x'.repeat(61) }],
      ['an over-long address', { registeredAddress: 'x'.repeat(501) }],
      ['a non-string CR number', { crNumber: 42 }],
    ])('%s is refused (400, nothing changes)', async (_label, body) => {
      const before = await companyRow(A.companyId);
      const r = await patchProfile(A.companyId, body, ownerA);
      expect(r.statusCode, r.body).toBe(400);
      expect(await companyRow(A.companyId)).toEqual(before);
    });

    it('line breaks are stored as LF whatever the browser sends (CRLF / CR), so a re-sent address is not a change', async () => {
      const r = await patchProfile(
        A.companyId,
        { registeredAddress: 'Unit 9\r\nBusiness Bay\rDubai\r\n' },
        ownerA,
      );
      expect(r.statusCode, r.body).toBe(200);
      expect((await companyRow(A.companyId)).registeredAddress).toBe('Unit 9\nBusiness Bay\nDubai');
      const n = (await profileAudits(A.tenantId)).length;
      const again = await patchProfile(
        A.companyId,
        { registeredAddress: 'Unit 9\r\nBusiness Bay\r\nDubai' },
        ownerA,
      );
      expect(again.statusCode, again.body).toBe(200);
      expect(await profileAudits(A.tenantId)).toHaveLength(n);
    });

    it('without a fresh step-up the owner is sent to step-up and nothing changes', async () => {
      const before = await companyRow(A.companyId);
      const r = await patchProfile(A.companyId, { legalNameEn: 'No step-up' }, ownerANoStepUp);
      expect(r.statusCode).toBe(403);
      expect(errCode(r)).toBe('STEP_UP_REQUIRED');
      expect(await companyRow(A.companyId)).toEqual(before);
    });

    it('a user without settings:tenant:manage is refused and nothing changes', async () => {
      const before = await companyRow(A.companyId);
      const r = await patchProfile(A.companyId, { legalNameEn: 'Manager' }, managerA);
      expect(r.statusCode).toBe(403);
      expect(errCode(r)).toBe('MISSING_PERMISSION');
      expect(await companyRow(A.companyId)).toEqual(before);
    });

    it('a user whose company scope does not include the company is refused and nothing changes', async () => {
      const before = await companyRow(A.companyId);
      const r = await patchProfile(
        A.companyId,
        { legalNameEn: 'Out of scope' },
        ownerAScopedElsewhere,
      );
      expect(r.statusCode).toBeGreaterThanOrEqual(403);
      expect(r.statusCode).toBeLessThan(500);
      expect(await companyRow(A.companyId)).toEqual(before);
    });

    it('another tenant’s owner gets the same 404 as for a company that does not exist; nothing changes, nothing audited', async () => {
      const before = await companyRow(A.companyId);
      const foreign = await patchProfile(A.companyId, { legalNameEn: 'Hijacked' }, ownerB);
      const missing = await patchProfile(randomUUID(), { legalNameEn: 'Hijacked' }, ownerB);
      expect(foreign.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      expect(foreign.json()).toEqual(missing.json());
      expect(await companyRow(A.companyId)).toEqual(before);
      expect(await profileAudits(B.tenantId)).toHaveLength(0);
      expect(
        await q(
          `SELECT id FROM audit_log WHERE action = 'company.profile_updated' AND "tenantId" <> $1`,
          [A.tenantId],
        ),
      ).toHaveLength(0);
    });

    it('the profile is a sub-resource: the bare company path stays unrouted (404), so no generic company PATCH exists', async () => {
      // the Task 2 wizard contract's costing negative control probes `PATCH /v1/org/companies/:id` and requires 404 — kept true
      const before = await companyRow(A.companyId);
      for (const method of ['PATCH', 'PUT'] as const) {
        const r = await app.inject({
          method,
          url: `/v1/org/companies/${A.companyId}`,
          payload: { legalNameEn: 'Bare Path Ltd', costingMethod: 'WAC' },
          headers: { authorization: `Bearer ${ownerA}`, 'content-type': 'application/json' },
        });
        expect(r.statusCode, method).toBe(404);
      }
      expect(await companyRow(A.companyId)).toEqual(before);
    });

    it('a malformed company id is a fixed 400 INVALID_ID that never echoes the value', async () => {
      const r = await patch(
        '/org/companies/not-a-uuid%27--/profile',
        { legalNameEn: 'x', expected: { legalNameEn: 'y' } },
        ownerA,
      );
      expect(r.statusCode).toBe(400);
      expect(errCode(r)).toBe('INVALID_ID');
      expect(r.body).not.toContain('not-a-uuid');
    });

    // ── historical invoice protection ──────────────────────────────────────
    describe('once the company has financial history', () => {
      let invoiceId = '';
      const invoiceSnapshot = async () =>
        one<{ j: string }>(`SELECT row_to_json(i)::text AS j FROM invoice i WHERE id = $1`, [
          invoiceId,
        ]);
      const financialFingerprint = async (companyId: string) =>
        one<{ j: string }>(
          `SELECT json_build_object(
              'invoices', (SELECT coalesce(json_agg(row_to_json(i) ORDER BY i.id), '[]'::json) FROM invoice i WHERE i."companyId" = $1),
              'orders', (SELECT coalesce(json_agg(row_to_json(o) ORDER BY o.id), '[]'::json) FROM "order" o WHERE o."companyId" = $1),
              'lines', (SELECT coalesce(json_agg(row_to_json(l) ORDER BY l.id), '[]'::json) FROM order_line l WHERE l."companyId" = $1),
              'journal', (SELECT coalesce(json_agg(row_to_json(j) ORDER BY j.id), '[]'::json) FROM journal_entry j WHERE j."companyId" = $1)
            )::text AS j`,
          [companyId],
        );

      beforeAll(async () => {
        invoiceId = await seedIssuedInvoice(A.tenantId, A.companyId, A.branchId);
      });

      it.each([
        ['legalNameEn', { legalNameEn: 'Renamed After Trading LLC' }],
        ['legalNameAr', { legalNameAr: 'اسم جديد' }],
        ['trn', { trn: '100999999900003' }],
        ['registeredAddress', { registeredAddress: 'Somewhere else' }],
      ])(
        'a %s change is refused with 409 COMPANY_PROFILE_LOCKED; nothing changes',
        async (_f, body) => {
          const before = await companyRow(A.companyId);
          const fp = await financialFingerprint(A.companyId);
          const audits = (await profileAudits(A.tenantId)).length;
          const r = await patchProfile(A.companyId, body, ownerA);
          expect(r.statusCode, r.body).toBe(409);
          expect(errCode(r)).toBe('COMPANY_PROFILE_LOCKED');
          expectNoDbInternals(r.body);
          expect(await companyRow(A.companyId)).toEqual(before);
          expect(await financialFingerprint(A.companyId)).toEqual(fp);
          expect(await profileAudits(A.tenantId)).toHaveLength(audits);
        },
      );

      it('the CR number (never printed on a VAT document) can still be corrected, and the issued invoice is byte-identical', async () => {
        const inv = await invoiceSnapshot();
        const fp = await financialFingerprint(A.companyId);
        const r = await patchProfile(A.companyId, { crNumber: 'CN-1111111' }, ownerA);
        expect(r.statusCode, r.body).toBe(200);
        expect((await companyRow(A.companyId)).crNumber).toBe('CN-1111111');
        expect(await invoiceSnapshot()).toEqual(inv);
        expect(await financialFingerprint(A.companyId)).toEqual(fp);
      });

      it('re-sending the current seller identity alongside a CR number change is not a change, so it is allowed', async () => {
        const cur = await companyRow(A.companyId);
        const r = await patchProfile(
          A.companyId,
          { legalNameEn: cur.legalNameEn, trn: cur.trn, crNumber: 'CN-2222222' },
          ownerA,
        );
        expect(r.statusCode, r.body).toBe(200);
        const audits = await profileAudits(A.tenantId);
        expect(audits[audits.length - 1]!.after).toEqual({ crNumber: 'CN-2222222' });
      });

      it('seller identity stored un-normalised (stray spaces, empty string, LF address) still lets the CR number be corrected when the same identity is re-sent', async () => {
        const cur = await companyRow(A.companyId);
        // rows written before Task 2b (company create / provisioning do not trim) can hold these shapes
        await q(
          `UPDATE company SET "legalNameEn" = $2, "legalNameAr" = '', "registeredAddress" = $3 WHERE id = $1`,
          [A.companyId, `${cur.legalNameEn} `, 'Unit 4\nDubai'],
        );
        try {
          const stored = await companyRow(A.companyId);
          const r = await patchProfile(
            A.companyId,
            {
              legalNameEn: cur.legalNameEn,
              legalNameAr: '',
              registeredAddress: 'Unit 4\r\nDubai',
              crNumber: 'CN-3333333',
            },
            ownerA,
          );
          expect(r.statusCode, r.body).toBe(200);
          const audits = await profileAudits(A.tenantId);
          expect(audits[audits.length - 1]!.after).toEqual({ crNumber: 'CN-3333333' });
          // the identity columns were not rewritten (not a change), only the CR number moved
          expect(await companyRow(A.companyId)).toEqual({ ...stored, crNumber: 'CN-3333333' });
          // a REAL identity change is still refused
          const real = await patchProfile(
            A.companyId,
            { legalNameEn: `${cur.legalNameEn} Two` },
            ownerA,
          );
          expect(real.statusCode, real.body).toBe(409);
          expect(errCode(real)).toBe('COMPANY_PROFILE_LOCKED');
        } finally {
          await q(
            `UPDATE company SET "legalNameEn" = $2, "legalNameAr" = $3, "registeredAddress" = $4 WHERE id = $1`,
            [A.companyId, cur.legalNameEn, cur.legalNameAr, cur.registeredAddress],
          );
        }
      });

      it('a journal entry alone (no invoice) also freezes the seller identity', async () => {
        await seedJournalEntry(B.tenantId, B.companyId, B.branchId, ownerB);
        const before = await companyRow(B.companyId);
        const r = await patchProfile(B.companyId, { trn: '100888888800003' }, ownerB);
        expect(r.statusCode, r.body).toBe(409);
        expect(errCode(r)).toBe('COMPANY_PROFILE_LOCKED');
        expect(await companyRow(B.companyId)).toEqual(before);
      });
    });
  });

  // ── D. stale writes and the TRN form ───────────────────────────────────────
  /**
   * Browser E2E review follow-up: the client sends the previous values of the fields it changes (`expected`); the server
   * compares them with the row it has locked `FOR UPDATE`, inside the same transaction as the write, so two saves of the
   * same field can never both succeed — the second is `409 COMPANY_PROFILE_CONFLICT` and the first one's value stays.
   * A fresh company with no financial history (C above locks A and B's seller identity).
   */
  describe('D. stale-write protection (atomic) and the TRN form', () => {
    let C2 = '';
    const crOf = async (companyId: string) => (await companyRow(companyId)).crNumber;

    /** how many other backends are waiting on a row lock right now */
    const lockWaiters = async () =>
      Number(
        (
          await one<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND datname = current_database() AND pid <> pg_backend_pid()`,
          )
        ).n,
      );

    /** hold the company row lock on a separate connection until `release()` — requests queue behind it */
    async function holdCompanyRow(companyId: string) {
      const c = new pg.Client({ connectionString: stack.postgres.url });
      await c.connect();
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM company WHERE id = $1 FOR UPDATE`, [companyId]);
      return {
        release: async () => {
          await c.query('COMMIT');
          await c.end();
        },
      };
    }

    beforeAll(async () => {
      const r = await post('/org/companies', { legalNameEn: 'Race Co', countryCode: 'AE' }, ownerA);
      expect(r.statusCode, r.body).toBe(201);
      C2 = r.json().id as string;
    });

    it.each([
      ['no expected values at all', { crNumber: 'CR-X' }],
      ['an empty expected object', { crNumber: 'CR-X', expected: {} }],
      ['an expected value for a different field', { crNumber: 'CR-X', expected: { trn: null } }],
      [
        'one changed field without its expected value',
        { crNumber: 'CR-X', trn: 'T-1', expected: { crNumber: null } },
      ],
      [
        'an expected value for a field that is not changed',
        { crNumber: 'CR-X', expected: { crNumber: null, trn: null } },
      ],
      ['a non-string expected value', { crNumber: 'CR-X', expected: { crNumber: 5 } }],
      [
        'an expected value for a field the route does not own',
        { crNumber: 'CR-X', expected: { crNumber: null, countryCode: 'AE' } },
      ],
      ['expected that is not an object', { crNumber: 'CR-X', expected: 'CR-0' }],
    ])('%s is refused (400 VALIDATION_FAILED, nothing changes)', async (_label, body) => {
      const before = await companyRow(C2);
      const audits = (await profileAudits(A.tenantId)).length;
      const r = await patch(`/org/companies/${C2}/profile`, body, ownerA);
      expect(r.statusCode, r.body).toBe(400);
      expect(errCode(r)).toBe('VALIDATION_FAILED');
      expect(await companyRow(C2)).toEqual(before);
      expect(await profileAudits(A.tenantId)).toHaveLength(audits);
    });

    it('a stale expected value is 409 COMPANY_PROFILE_CONFLICT: the other save is kept, nothing is written or audited', async () => {
      const first = await patchProfile(C2, { crNumber: 'CR-FIRST' }, ownerA, { crNumber: null });
      expect(first.statusCode, first.body).toBe(200);
      const before = await companyRow(C2);
      const audits = (await profileAudits(A.tenantId)).length;
      // a second editor loaded the page when the CR number was still empty
      const stale = await patchProfile(C2, { crNumber: 'CR-SECOND' }, ownerA, { crNumber: null });
      expect(stale.statusCode, stale.body).toBe(409);
      expect(errCode(stale)).toBe('COMPANY_PROFILE_CONFLICT');
      expect((stale.json() as { error: { details?: unknown } }).error.details).toEqual([
        { field: 'crNumber', issue: 'changed since it was read' },
      ]);
      expectNoDbInternals(stale.body);
      expect(stale.body).not.toContain('CR-FIRST'); // the other editor's value is not disclosed in the error
      expect(await companyRow(C2)).toEqual(before);
      expect(await crOf(C2)).toBe('CR-FIRST');
      expect(await profileAudits(A.tenantId)).toHaveLength(audits);
    });

    it('all or nothing: when one expected value of several is stale, no field changes', async () => {
      const before = await companyRow(C2);
      const r = await patchProfile(C2, { crNumber: 'CR-BOTH', trn: '100111111100003' }, ownerA, {
        crNumber: before.crNumber,
        trn: '100000000000000', // stale
      });
      expect(r.statusCode, r.body).toBe(409);
      expect(errCode(r)).toBe('COMPANY_PROFILE_CONFLICT');
      expect((r.json() as { error: { details?: unknown } }).error.details).toEqual([
        { field: 'trn', issue: 'changed since it was read' },
      ]);
      expect(await companyRow(C2)).toEqual(before);
    });

    it('a concurrent change to ANOTHER field is not a conflict and is not overwritten', async () => {
      const t = await patchProfile(C2, { trn: '100222222200003' }, ownerA, { trn: null });
      expect(t.statusCode, t.body).toBe(200);
      // this editor loaded the page before the TRN was saved, and changes only the CR number
      const r = await patchProfile(C2, { crNumber: 'CR-OTHER' }, ownerA, { crNumber: 'CR-FIRST' });
      expect(r.statusCode, r.body).toBe(200);
      expect(await companyRow(C2)).toMatchObject({ crNumber: 'CR-OTHER', trn: '100222222200003' });
    });

    it('expected values compare in the normal form: CRLF, stray spaces, blank = empty, TRN letter case', async () => {
      await q(
        `UPDATE company SET "registeredAddress" = 'Unit 1' || chr(10) || 'Dubai', "legalNameAr" = NULL WHERE id = $1`,
        [C2],
      );
      const r = await patchProfile(
        C2,
        { registeredAddress: 'Unit 2\nDubai', legalNameAr: 'شركة السباق' },
        ownerA,
        { registeredAddress: ' Unit 1\r\nDubai ', legalNameAr: '' },
      );
      expect(r.statusCode, r.body).toBe(200);
      const trn = await patchProfile(C2, { trn: 'OM1100223344' }, ownerA, {
        trn: '100222222200003',
      });
      expect(trn.statusCode, trn.body).toBe(200);
      const viaLower = await patchProfile(C2, { trn: 'OM1100223355' }, ownerA, {
        trn: 'om1100223344',
      });
      expect(viaLower.statusCode, viaLower.body).toBe(200);
      expect((await companyRow(C2)).trn).toBe('OM1100223355');
    });

    it('two saves of the SAME field racing on the locked row: exactly one wins, the other is 409, the winner’s value stays', async () => {
      const base = await crOf(C2);
      const audits = (await profileAudits(A.tenantId)).length;
      const hold = await holdCompanyRow(C2);
      let released = false;
      try {
        const p1 = patchProfile(C2, { crNumber: 'CR-RACE-1' }, ownerA, { crNumber: base });
        const p2 = patchProfile(C2, { crNumber: 'CR-RACE-2' }, ownerA, { crNumber: base });
        // both requests are inside their transactions, queued on the row lock — they really are concurrent
        await expect.poll(lockWaiters, { timeout: 15_000, interval: 50 }).toBeGreaterThanOrEqual(2);
        await hold.release();
        released = true;
        const rs = await Promise.all([p1, p2]);
        const ok = rs.filter((r) => r.statusCode === 200);
        const lost = rs.filter((r) => r.statusCode === 409);
        expect(ok, rs.map((r) => r.body).join(' | ')).toHaveLength(1);
        expect(lost).toHaveLength(1);
        expect(errCode(lost[0]!)).toBe('COMPANY_PROFILE_CONFLICT');
        const winner = (ok[0]!.json() as { crNumber: string }).crNumber;
        expect(['CR-RACE-1', 'CR-RACE-2']).toContain(winner);
        expect(await crOf(C2)).toBe(winner);
        const after = await profileAudits(A.tenantId);
        expect(after).toHaveLength(audits + 1);
        expect(after[after.length - 1]!.after).toEqual({ crNumber: winner });
      } finally {
        if (!released) await hold.release();
      }
    });

    it('two saves of DIFFERENT fields racing on the locked row both succeed — no false conflict, no lost update', async () => {
      const cur = await companyRow(C2);
      const hold = await holdCompanyRow(C2);
      let released = false;
      try {
        const p1 = patchProfile(C2, { crNumber: 'CR-PAR' }, ownerA, { crNumber: cur.crNumber });
        const p2 = patchProfile(C2, { legalNameAr: 'اسم موازٍ' }, ownerA, {
          legalNameAr: cur.legalNameAr,
        });
        await expect.poll(lockWaiters, { timeout: 15_000, interval: 50 }).toBeGreaterThanOrEqual(2);
        await hold.release();
        released = true;
        const rs = await Promise.all([p1, p2]);
        expect(
          rs.map((r) => r.statusCode),
          rs.map((r) => r.body).join(' | '),
        ).toEqual([200, 200]);
        expect(await companyRow(C2)).toMatchObject({
          crNumber: 'CR-PAR',
          legalNameAr: 'اسم موازٍ',
        });
      } finally {
        if (!released) await hold.release();
      }
    });

    it('a burst of eight concurrent saves of the same field from the same page: exactly one is applied', async () => {
      const base = await crOf(C2);
      const audits = (await profileAudits(A.tenantId)).length;
      const hold = await holdCompanyRow(C2);
      let released = false;
      let rs: Awaited<ReturnType<typeof patchProfile>>[];
      try {
        const pending = Array.from({ length: 8 }, (_, i) =>
          patchProfile(C2, { crNumber: `CR-BURST-${i}` }, ownerA, { crNumber: base }),
        );
        // several of them are inside their transactions, queued on the row lock — they really overlap
        await expect.poll(lockWaiters, { timeout: 15_000, interval: 50 }).toBeGreaterThanOrEqual(2);
        await hold.release();
        released = true;
        rs = await Promise.all(pending);
      } finally {
        if (!released) await hold.release();
      }
      const codes = rs.map((r) => r.statusCode).sort();
      expect(codes, rs.map((r) => r.body).join(' | ')).toEqual([
        200, 409, 409, 409, 409, 409, 409, 409,
      ]);
      for (const r of rs.filter((x) => x.statusCode === 409)) {
        expect(errCode(r)).toBe('COMPANY_PROFILE_CONFLICT');
      }
      const winner = (rs.find((r) => r.statusCode === 200)!.json() as { crNumber: string })
        .crNumber;
      expect(await crOf(C2)).toBe(winner);
      expect(await profileAudits(A.tenantId)).toHaveLength(audits + 1);
    });

    it('a lowercase Oman prefix is stored in the canonical upper case (om → OM); re-sending it in lower case is not a change', async () => {
      const cur = await companyRow(C2);
      const r = await patchProfile(C2, { trn: ' om2200000001 ' }, ownerA, { trn: cur.trn });
      expect(r.statusCode, r.body).toBe(200);
      expect((r.json() as { trn: string }).trn).toBe('OM2200000001');
      expect((await companyRow(C2)).trn).toBe('OM2200000001');
      const audits = await profileAudits(A.tenantId);
      expect(audits[audits.length - 1]!.after).toEqual({ trn: 'OM2200000001' });
      const again = await patchProfile(C2, { trn: 'om2200000001' }, ownerA, {
        trn: 'OM2200000001',
      });
      expect(again.statusCode, again.body).toBe(200);
      expect(await profileAudits(A.tenantId)).toHaveLength(audits.length);
      // only ASCII letters change case; digits, spaces and the length stay as typed
      const mixed = await patchProfile(C2, { trn: 'om 22-ab 01' }, ownerA, { trn: 'OM2200000001' });
      expect(mixed.statusCode, mixed.body).toBe(200);
      expect((await companyRow(C2)).trn).toBe('OM 22-AB 01');
    });

    it('a TRN stored in lower case before this change compares in the canonical case: re-sending it is no change, and its own value is a valid expected value', async () => {
      await q(`UPDATE company SET trn = 'om5500000005' WHERE id = $1`, [C2]); // a row written before canonical TRNs
      try {
        const audits = (await profileAudits(A.tenantId)).length;
        const same = await patchProfile(C2, { trn: 'OM5500000005' }, ownerA, {
          trn: 'om5500000005',
        });
        expect(same.statusCode, same.body).toBe(200);
        expect(await profileAudits(A.tenantId)).toHaveLength(audits); // not a change: nothing written, nothing audited
        expect((await companyRow(C2)).trn).toBe('om5500000005');
        // the stored lower-case value, sent back by a page that loaded it, is not a false conflict either
        await q(`UPDATE company SET trn = 'om5500000005' WHERE id = $1`, [C2]);
        const real = await patchProfile(C2, { trn: 'OM5500000006' }, ownerA, {
          trn: 'OM5500000005',
        });
        expect(real.statusCode, real.body).toBe(200);
        expect((await companyRow(C2)).trn).toBe('OM5500000006');
      } finally {
        await q(`UPDATE company SET trn = 'OM 22-AB 01' WHERE id = $1`, [C2]);
      }
    });

    it('company create stores the TRN in the same canonical form', async () => {
      const r = await post(
        '/org/companies',
        { legalNameEn: 'Om Co', countryCode: 'AE', trn: 'om9900000001' },
        ownerA,
      );
      expect(r.statusCode, r.body).toBe(201);
      expect((await companyRow(r.json().id as string)).trn).toBe('OM9900000001');
    });
  });

  // ── fixtures ─────────────────────────────────────────────────────────────
  /** An issued invoice (order + line + invoice), inserted directly — the same shape the payment suites use. */
  async function seedIssuedInvoice(tenantId: string, companyId: string, branchId: string) {
    const orderId = (
      await one<{ id: string }>(
        `INSERT INTO "order"
           (id,"tenantId","companyId","originBranchId","fulfillingBranchId",kind,status,
            "currencyCode","currencyExponent","commercialSnapshotFingerprint",
            "commercialSnapshotFingerprintVersion","taxPriceMode","taxRoundingScope","taxRoundingMode",
            "orderNumber",version,"updatedAt")
         VALUES (uuidv7(),$1,$2,$3,$3,'WALK_IN','CONFIRMED','AED',2,$4,2,'TAX_EXCLUSIVE','LINE','HALF_UP',
                 'ORD-T2B-1',1,now())
         RETURNING id`,
        [tenantId, companyId, branchId, `fp-${randomUUID()}`],
      )
    ).id;
    const categoryId = (
      await one<{ id: string }>(
        `INSERT INTO category (id,"tenantId",slug,"nameEn","updatedAt")
         VALUES (uuidv7(),$1,'t2b-flowers','Flowers',now()) RETURNING id`,
        [tenantId],
      )
    ).id;
    const productId = (
      await one<{ id: string }>(
        `INSERT INTO product (id,"tenantId","categoryId",slug,"nameEn","fulfilmentStrategy","updatedAt")
         VALUES (uuidv7(),$1,$2,'t2b-rose','Rose','STOCKED',now()) RETURNING id`,
        [tenantId, categoryId],
      )
    ).id;
    const variantId = (
      await one<{ id: string }>(
        `INSERT INTO variant (id,"tenantId","productId","nameEn","updatedAt")
         VALUES (uuidv7(),$1,$2,'Rose Variant',now()) RETURNING id`,
        [tenantId, productId],
      )
    ).id;
    await q(
      `INSERT INTO order_line
         (id,"tenantId","companyId","orderId","linePosition","productId","variantId",quantity,
          "unitPriceAmountMinor","unitPriceCurrencyCode","unitPriceCurrencyExponent",
          "priceTaxMode","roundingScope","roundingMode","lineTaxAmountMinor",
          "resolutionSource","selectedUomCode","uomDisplayLabelSnapshot","baseUomCode",
          "conversionNumerator","conversionDenominator","productNameEnSnapshot","variantNameEnSnapshot","updatedAt")
       VALUES (uuidv7(),$1,$2,$3,1,$4,$5,'1.0000',500,'AED',2,'TAX_EXCLUSIVE','LINE','HALF_UP',0,
               'NONE','PIECE','Piece','PIECE',1,1,'Rose','Rose Variant', now())`,
      [tenantId, companyId, orderId, productId, variantId],
    );
    return (
      await one<{ id: string }>(
        `INSERT INTO invoice
           (id,"tenantId","companyId","branchId","orderId","invoiceNumber","issuedAt","invoiceDate",
            "currencyCode","currencyExponent","subtotalAmountMinor","documentDiscountAmountMinor",
            "taxTotalAmountMinor","totalAmountMinor")
         VALUES (uuidv7(),$1,$2,$3,$4,'INV-000001',now(),CURRENT_DATE,'AED',2,500,0,0,500)
         RETURNING id`,
        [tenantId, companyId, branchId, orderId],
      )
    ).id;
  }

  /** A balanced manual journal entry (two lines on the bootstrapped chart of accounts) — no invoice. */
  async function seedJournalEntry(
    tenantId: string,
    companyId: string,
    branchId: string,
    ownerToken: string,
  ) {
    const setup = await post(
      `/companies/${companyId}/accounting/setup`,
      { accountingTimezone: 'Asia/Dubai' },
      ownerToken,
    );
    expect(setup.statusCode, setup.body).toBeLessThan(300);
    const period = await app.inject({
      method: 'POST',
      url: `/v1/companies/${companyId}/accounting/periods`,
      payload: { startDate: '2026-06-01', endDate: '2026-06-30' },
      headers: { ...auth(ownerToken), 'idempotency-key': `t2b-period-${companyId}` },
    });
    expect(period.statusCode, period.body).toBe(201);
    const periodId = period.json().id as string;
    const accounts = await q<{ id: string }>(
      `SELECT id FROM account WHERE "companyId" = $1 ORDER BY "displayCode" LIMIT 2`,
      [companyId],
    );
    expect(accounts).toHaveLength(2);
    const je = randomUUID();
    const c = new pg.Client({ connectionString: stack.postgres.url });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO journal_entry (id,"tenantId","companyId","accountingPeriodId","postingDate","sourceKind","sourceId","currencyCode","postingFingerprint")
         VALUES ($1,$2,$3,$4,'2026-06-01','SETTLEMENT_BATCH',$5,'AED',$6)`,
        [je, tenantId, companyId, periodId, randomUUID(), `fp-${je}`],
      );
      await c.query(
        `INSERT INTO journal_line (id,"tenantId","companyId","journalEntryId","accountId","branchId","debitMinor","creditMinor")
         VALUES (uuidv7(),$1,$2,$3,$4,$5,100,0), (uuidv7(),$1,$2,$3,$6,$5,0,100)`,
        [tenantId, companyId, je, accounts[0]!.id, branchId, accounts[1]!.id],
      );
      await c.query(`UPDATE journal_entry SET "sealedAt" = now() WHERE id = $1`, [je]);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      await c.end();
    }
  }
});

async function seed(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`
      INSERT INTO plan (id, key, name, "updatedAt")
      VALUES ('00000000-0000-7000-8000-0000000f2b00', 'starter', 'Starter', now());
      INSERT INTO plan_version (id, "planId", version, status, "updatedAt")
      VALUES ('${PLAN_V}', '00000000-0000-7000-8000-0000000f2b00', 1, 'PUBLISHED', now());
      INSERT INTO entitlement_default ("planVersionId", "moduleKey", enabled)
      VALUES ('${PLAN_V}', 'customer_web', false);
      INSERT INTO limit_default ("planVersionId", "limitKey", value)
      VALUES ('${PLAN_V}', 'max_companies', 3), ('${PLAN_V}', 'max_branches', 3),
             ('${PLAN_V}', 'max_pos_terminals', 50), ('${PLAN_V}', 'max_sessions_per_user', 50),
             ('${PLAN_V}', 'max_users', 20);
      INSERT INTO platform_user (id, email, name, "updatedAt")
      VALUES ('${PLATFORM_USER}', 'admin@flower.test', 'Platform Admin', now());
      INSERT INTO currency (code, exponent, symbol, "nameEn", "nameAr") VALUES ('AED', 2, 'AED', 'UAE Dirham', 'AED-ar');
      INSERT INTO country (code, "nameEn", "nameAr", region, "defaultCurrencyCode", "weekendModel", active, "defaultTimezone", "updatedAt") VALUES
        ('AE', 'United Arab Emirates', 'UAE-ar', 'gcc', 'AED', 'SAT_SUN', true, 'Asia/Dubai', now()),
        ('ZN', 'No timezone', 'x', 'gcc', 'AED', 'SAT_SUN', true, NULL, now()),
        ('ZE', 'Empty timezone', 'x', 'gcc', 'AED', 'SAT_SUN', true, '', now()),
        ('ZI', 'Invalid timezone', 'x', 'gcc', 'AED', 'SAT_SUN', true, 'Not/A_Zone', now());
      INSERT INTO country_tax_config ("countryCode", "effectiveFrom", "effectiveTo", regime, config)
      VALUES ('AE', '2018-01-01', NULL, 'VAT', '{}'::jsonb);
      INSERT INTO business_type_template (key, version, "nameEn", "nameAr", status, "updatedAt") VALUES ('CUSTOM', 1, 'Custom', 'مخصص', 'ACTIVE', now());
      INSERT INTO business_type_template_capability ("templateKey", "capabilityKey", enabled, "updatedAt") VALUES ('CUSTOM','strategy.stocked',true,now()),('CUSTOM','branch_pricing',true,now()),('CUSTOM','channel.pos',true,now());
    `);
  } finally {
    await c.end();
  }
}
