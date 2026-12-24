import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { startTestStack, migrateTestDb, type TestStack } from '@flower/testing';
import { PLATFORM_PERMISSIONS } from '@flower/permissions';
import pg from 'pg';
import { AppModule } from '../app.module.js';
import { AllExceptionsFilter } from '../common/errors/all-exceptions.filter.js';
import { installRequestContext } from '../common/context/index.js';
import { JwtService } from '../common/auth/jwt.service.js';
import { SessionStore } from '../common/auth/session-store.js';
import type { SessionData } from '../common/auth/session.types.js';
import { SYSTEM_ROLE_TEMPLATES } from '../modules/platform/system-roles.js';

const PLAN_V = '00000000-0000-7000-8000-0000000d0001';
const PLATFORM_USER = '00000000-0000-7000-8000-0000000d0002';
const OWNER_PERMS = [...SYSTEM_ROLE_TEMPLATES.find((r) => r.key === 'owner')!.permissions];

/**
 * XT-1 — cross-tenant ANCHOR probes. The existing probe suite attacks tenant A's RESOURCES (A's period id, A's variant id, A's customer id …),
 * which a tenant-scoped lookup refuses. It did not attack the ANCHOR itself: a route whose only link to the parent is the company / branch id
 * in the URL or body, called by tenant B with B's OWN, perfectly valid resources and tenant A's company / branch id. The scope guard only
 * matches that id against the caller's company/branch scope (an owner's is ALL), RLS's WITH CHECK only sees `tenantId`, and a foreign key is
 * checked without RLS — so such a route writes a row under tenant B pointing at tenant A's company (XT-1: `POST …/accounting/periods`).
 *
 * Every probe here has a POSITIVE CONTROL first — tenant B performs the identical request against its OWN company / branch and must succeed —
 * so a refusal can only come from the anchor check, never from an invalid body. After all probes, a DATABASE-WIDE INVARIANT checks that no
 * row in any public table carrying `tenantId` and `companyId` / `branchId` (audit_log and its partitions and outbox included; idempotency_key
 * carries neither column) references a company or branch owned by another tenant.
 */
describe('cross-tenant anchor probes (XT-1 class)', () => {
  let stack: TestStack;
  let app: NestFastifyApplication;
  let jwt: JwtService;
  let store: SessionStore;

  const A = { tenantId: '', companyId: '', branchId: '', ownerId: '' };
  const B = {
    tenantId: '',
    companyId: '',
    branchId: '',
    ownerId: '',
    variantId: '',
    productId: '',
  };
  let platformTok = '';
  let ownerATok = '';
  let ownerBTok = '';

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

    platformTok = await mint('anchor-plat', {
      realm: 'platform',
      platformUserId: PLATFORM_USER,
      accountType: 'PLATFORM',
      permissions: [...PLATFORM_PERMISSIONS],
    });
    for (const [slug, t] of [
      ['anchor-a', A],
      ['anchor-b', B],
    ] as const) {
      const res = await send(
        'POST',
        '/v1/platform/tenants',
        platformTok,
        {
          slug,
          name: slug,
          region: 'AE',
          companyCountryCode: 'AE',
          businessTypeKey: 'CUSTOM',
          planVersionId: PLAN_V,
          ownerEmail: `${slug}@probe.test`,
        },
        { 'idempotency-key': `prov-${slug}` },
      );
      expect(res.statusCode).toBe(201);
      const body = res.json() as {
        tenantId: string;
        companyId: string;
        branchId: string;
        ownerUserId: string;
      };
      Object.assign(t, {
        tenantId: body.tenantId,
        companyId: body.companyId,
        branchId: body.branchId,
        ownerId: body.ownerUserId,
      });
    }
    ownerATok = await mint('anchor-owner-a', {
      realm: 'tenant',
      tenantId: A.tenantId,
      userId: A.ownerId,
      accountType: 'OWNER',
      permissions: OWNER_PERMS,
    });
    ownerBTok = await mint('anchor-owner-b', {
      realm: 'tenant',
      tenantId: B.tenantId,
      userId: B.ownerId,
      accountType: 'OWNER',
      permissions: OWNER_PERMS,
    });

    // tenant B's OWN catalog item: an active, stocked variant with a base unit — a genuinely valid input for the price / availability routes
    const cat = await send(
      'POST',
      '/v1/catalog/categories',
      ownerBTok,
      { slug: 'b-cat', nameEn: 'B category' },
      { 'idempotency-key': 'b-cat-0001' },
    );
    expect(cat.statusCode, cat.body).toBe(201);
    const prod = await send(
      'POST',
      '/v1/catalog/products',
      ownerBTok,
      {
        categoryId: cat.json().id,
        nameEn: 'B rose',
        slug: 'b-rose',
        fulfilmentStrategy: 'STOCKED',
      },
      { 'idempotency-key': 'b-prod-0001' },
    );
    expect(prod.statusCode, prod.body).toBe(201);
    B.productId = prod.json().id;
    B.variantId = (
      await send('GET', `/v1/catalog/products/${prod.json().id}/variants`, ownerBTok)
    ).json()[0].id;
    const v0 = (await send('GET', `/v1/catalog/variants/${B.variantId}`, ownerBTok)).json();
    const uom = await send(
      'PUT',
      `/v1/catalog/variants/${B.variantId}/base-uom`,
      ownerBTok,
      { baseUomCode: 'piece' },
      { 'if-match': `"${v0.version}"` },
    );
    expect(uom.statusCode, uom.body).toBe(200);
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await stack?.stop();
    for (const k of ['DATABASE_URL', 'PLATFORM_DATABASE_URL', 'REDIS_URL', 'AUTH_JWT_SECRET'])
      delete process.env[k];
  });

  // ── helpers ──────────────────────────────────────────────────────────────
  const send = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    token: string,
    body?: Record<string, unknown>,
    headers?: Record<string, string>,
  ) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, ...(headers ?? {}) },
      ...(body ? { payload: body } : {}),
    });
  const code = (r: { json: () => unknown }) =>
    (r.json() as { error?: { code?: string } } | undefined)?.error?.code;

  async function mint(
    sessionId: string,
    o: {
      realm: 'tenant' | 'platform';
      tenantId?: string;
      userId?: string;
      platformUserId?: string;
      accountType: SessionData['accountType'];
      permissions: string[];
    },
  ): Promise<string> {
    const s: SessionData = {
      sessionId,
      realm: o.realm,
      familyId: 'f',
      tenantId: o.tenantId ?? null,
      userId: o.userId ?? null,
      platformUserId: o.platformUserId ?? null,
      accountType: o.accountType,
      posTerminalId: null,
      deviceId: null,
      mfaLevel: 'STEP_UP',
      stepUpUntil: Date.now() + 600_000,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      revokedAt: null,
      revokeReason: null,
      impersonatorPlatformUserId: null,
      access: {
        effectivePermissions: o.permissions,
        companyScope: 'ALL',
        branchScope: 'ALL',
        perBranchOverlay: {},
        entitledModules: [],
        planKey: null,
      },
    };
    await store.set(s);
    return o.realm === 'platform'
      ? jwt.sign({ sub: o.platformUserId ?? 'p', sid: s.sessionId, aud: 'platform' })
      : jwt.sign({ sub: o.userId ?? 'u', sid: s.sessionId, aud: 'tenant', tid: o.tenantId ?? '' });
  }

  async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const c = new pg.Client({ connectionString: stack.postgres.url });
    await c.connect();
    try {
      return (await c.query(sql, params)).rows as T[];
    } finally {
      await c.end();
    }
  }

  const TABLES_WITH_ANCHORS = `
    SELECT c.table_name, c.column_name FROM information_schema.columns c
      JOIN information_schema.columns t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.column_name = 'tenantId'
      JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
     WHERE c.table_schema = 'public' AND c.column_name IN ('companyId', 'branchId')`;

  /** every row, in every public table carrying `tenantId`, whose `companyId` / `branchId` points at a company / branch of ANOTHER tenant */
  async function foreignReferences(): Promise<{ table: string; column: string; n: number }[]> {
    const cols = await q<{ table_name: string; column_name: string }>(TABLES_WITH_ANCHORS);
    const out: { table: string; column: string; n: number }[] = [];
    for (const { table_name, column_name } of cols) {
      const parent = column_name === 'companyId' ? 'company' : 'branch';
      const [row] = await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${table_name}" x JOIN "${parent}" p ON p.id::text = x."${column_name}"::text
          WHERE p."tenantId"::text <> x."tenantId"::text`,
      );
      if (row && row.n > 0) out.push({ table: table_name, column: column_name, n: row.n });
    }
    return out;
  }

  type Res = { statusCode: number; body: string; json: () => unknown };
  /** positive control (B on its own anchor) must succeed; the attack (B on A's anchor) must be refused with 403/404 and write nothing */
  async function probe(o: { own: () => Promise<Res>; attack: () => Promise<Res> }): Promise<Res> {
    const ok = await o.own();
    expect(ok.statusCode, `positive control must succeed: ${ok.body.slice(0, 300)}`).toBeLessThan(
      300,
    );
    const before = await foreignReferences();
    const res = await o.attack();
    expect(
      [403, 404],
      `attack must be refused, got ${res.statusCode} ${res.body.slice(0, 300)}`,
    ).toContain(res.statusCode);
    expect(await foreignReferences()).toEqual(before);
    return res;
  }

  // ── company profile (MVP Task 2b) ────────────────────────────────────────
  // Explicit coverage for `PATCH /v1/org/companies/:companyId/profile`: the '/v1/org' entry in the cross-tenant suite's
  // PROBED_PREFIXES only proves the prefix is attacked somewhere, not that THIS route refuses a foreign company. These run
  // first, while neither company has financial history, so a refusal can never be the seller-identity lock (409).
  const PROFILE_FIELDS = [
    'legalNameEn',
    'legalNameAr',
    'trn',
    'crNumber',
    'registeredAddress',
  ] as const;
  const companyRow = async (id: string) =>
    (
      await q(
        `SELECT "tenantId", "legalNameEn", "legalNameAr", trn, "crNumber", "registeredAddress", "countryCode",
                "defaultCurrency", "accountingTimezone", status, "updatedAt"
           FROM company WHERE id = $1`,
        [id],
      )
    )[0];
  /** the stale-write precondition built from a company's CURRENT row — the caller knows the exact values */
  const exactExpected = (row: Record<string, unknown> | undefined) =>
    Object.fromEntries(PROFILE_FIELDS.map((k) => [k, (row?.[k] as string | null) ?? null]));
  const profileAudits = (companyId: string) =>
    q<{ tenantId: string }>(
      `SELECT "tenantId" FROM audit_log
        WHERE action = 'company.profile_updated' AND ("resourceId"::text = $1 OR "companyId"::text = $1)`,
      [companyId],
    );
  const patchProfile = (companyId: string, token: string, body: Record<string, unknown>) =>
    send('PATCH', `/v1/org/companies/${companyId}/profile`, token, body);

  it('PATCH company profile with A’s company id (CR number, always editable) → 404; B’s own identical edit succeeds; A untouched', async () => {
    const a0 = await companyRow(A.companyId);
    const b0 = await companyRow(B.companyId);
    expect(a0?.['tenantId']).toBe(A.tenantId);
    expect(b0?.['tenantId']).toBe(B.tenantId);
    const res = await probe({
      own: () =>
        patchProfile(B.companyId, ownerBTok, {
          crNumber: 'CR-PROBE-1',
          expected: { crNumber: (b0?.['crNumber'] as string | null) ?? null },
        }),
      // B sends A's exact current CR number as the precondition, so only the tenant check can refuse it
      attack: () =>
        patchProfile(A.companyId, ownerBTok, {
          crNumber: 'CR-PROBE-1',
          expected: { crNumber: (a0?.['crNumber'] as string | null) ?? null },
        }),
    });
    expect(res.statusCode, res.body).toBe(404);
    expect(code(res)).toBe('NOT_FOUND');
    expect(await companyRow(A.companyId)).toEqual(a0);
    expect(await profileAudits(A.companyId)).toEqual([]);
    // teeth: the positive control really wrote, under B, and was audited under B only
    expect((await companyRow(B.companyId))?.['crNumber']).toBe('CR-PROBE-1');
    expect((await profileAudits(B.companyId)).map((r) => r.tenantId)).toEqual([B.tenantId]);
  });

  it('PATCH company profile: a full seller-identity rewrite of A’s company with A’s exact values as `expected` → the same 404 as a company that does not exist', async () => {
    const a0 = await companyRow(A.companyId);
    const b0 = await companyRow(B.companyId);
    const rewrite = {
      legalNameEn: 'Hijacked Trading LLC',
      legalNameAr: 'مختطف',
      trn: '100000000000099',
      crNumber: 'CR-HIJACK',
      registeredAddress: 'Hijack Street 1',
    };
    const auditsB = (await profileAudits(B.companyId)).length;
    const res = await probe({
      own: () => patchProfile(B.companyId, ownerBTok, { ...rewrite, expected: exactExpected(b0) }),
      attack: () =>
        patchProfile(A.companyId, ownerBTok, { ...rewrite, expected: exactExpected(a0) }),
    });
    const missing = await patchProfile(randomUUID(), ownerBTok, {
      ...rewrite,
      expected: exactExpected(a0),
    });
    expect(res.statusCode, res.body).toBe(404);
    expect(missing.statusCode, missing.body).toBe(404);
    // indistinguishable: the refusal reveals neither that A's company exists nor any of its values
    expect(res.json()).toEqual(missing.json());
    expect(await companyRow(A.companyId)).toEqual(a0);
    expect(await profileAudits(A.companyId)).toEqual([]);
    // teeth: B's own rewrite went through (the body is valid; seller identity is not locked yet)
    const b1 = await companyRow(B.companyId);
    for (const [k, v] of Object.entries(rewrite)) expect(b1?.[k], k).toBe(v);
    expect(await profileAudits(B.companyId)).toHaveLength(auditsB + 1);
  });

  it('company profile reads: B’s company list never includes A’s company, and A’s localization profile (accountingTimezone) is refused like a missing one', async () => {
    const list = await send('GET', '/v1/org/companies', ownerBTok);
    expect(list.statusCode, list.body).toBe(200);
    const ids = (list.json() as { id: string }[]).map((c) => c.id);
    expect(ids).toContain(B.companyId);
    expect(ids).not.toContain(A.companyId);
    const own = await send('GET', `/v1/localization/companies/${B.companyId}`, ownerBTok);
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json()).toHaveProperty('accountingTimezone');
    const foreign = await send('GET', `/v1/localization/companies/${A.companyId}`, ownerBTok);
    const missing = await send('GET', `/v1/localization/companies/${randomUUID()}`, ownerBTok);
    expect([403, 404], foreign.body).toContain(foreign.statusCode);
    expect(foreign.statusCode).toBe(missing.statusCode);
    expect(foreign.json()).toEqual(missing.json());
  });

  it('company profile positive: A’s own owner still edits A’s profile after the refused attempts, audited under A', async () => {
    const a0 = await companyRow(A.companyId);
    const res = await patchProfile(A.companyId, ownerATok, {
      crNumber: 'CR-A-OWN',
      expected: { crNumber: (a0?.['crNumber'] as string | null) ?? null },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await companyRow(A.companyId))?.['crNumber']).toBe('CR-A-OWN');
    expect((await profileAudits(A.companyId)).map((r) => r.tenantId)).toEqual([A.tenantId]);
  });

  // ── accounting ───────────────────────────────────────────────────────────
  it('XT-1: POST accounting period with A’s company id (B’s own valid body) → 404, no period and no audit row anywhere', async () => {
    const res = await probe({
      own: () =>
        send(
          'POST',
          `/v1/companies/${B.companyId}/accounting/periods`,
          ownerBTok,
          { startDate: '2027-01-01', endDate: '2027-01-31' },
          { 'idempotency-key': 'b-own-period-2027-01' },
        ),
      attack: () =>
        send(
          'POST',
          `/v1/companies/${A.companyId}/accounting/periods`,
          ownerBTok,
          { startDate: '2027-01-01', endDate: '2027-01-31' },
          { 'idempotency-key': 'b-xt-period-2027-01' },
        ),
    });
    expect({ status: res.statusCode, code: code(res) }).toEqual({ status: 404, code: 'NOT_FOUND' });
    // the same refusal, byte for byte, for an id that exists nowhere — the response never reveals whether A's company exists
    const ghost = await send(
      'POST',
      `/v1/companies/${randomUUID()}/accounting/periods`,
      ownerBTok,
      { startDate: '2027-01-01', endDate: '2027-01-31' },
      { 'idempotency-key': 'b-ghost-period-2027-01' },
    );
    expect({ status: ghost.statusCode, body: ghost.json() }).toEqual({
      status: 404,
      body: res.json(),
    });
    expect(
      await q(`SELECT id FROM accounting_period WHERE "companyId" = $1`, [A.companyId]),
    ).toEqual([]);
    expect(
      await q(
        `SELECT id FROM audit_log WHERE "tenantId" = $1 AND action = 'accounting.period_created' AND "companyId"::text = $2`,
        [B.tenantId, A.companyId],
      ),
    ).toEqual([]);
  });

  it('XT-1 positive: the owning tenant still creates its own period; a replay of the refused key stays refused', async () => {
    const own = await send(
      'POST',
      `/v1/companies/${A.companyId}/accounting/periods`,
      ownerATok,
      { startDate: '2027-01-01', endDate: '2027-01-31' },
      { 'idempotency-key': 'a-own-period-2027-01' },
    );
    expect(own.statusCode, own.body).toBe(201);
    expect(own.json().tenantId).toBe(A.tenantId);
    const replay = await send(
      'POST',
      `/v1/companies/${A.companyId}/accounting/periods`,
      ownerBTok,
      { startDate: '2027-01-01', endDate: '2027-01-31' },
      { 'idempotency-key': 'b-xt-period-2027-01' },
    );
    expect(replay.statusCode).toBe(404);
    expect(
      (
        await q<{ tenantId: string }>(
          `SELECT "tenantId" FROM accounting_period WHERE "companyId" = $1`,
          [A.companyId],
        )
      ).map((r) => r.tenantId),
    ).toEqual([A.tenantId]);
  });

  it('POST accounting setup with A’s company id → refused', async () => {
    await probe({
      own: () =>
        send('POST', `/v1/companies/${B.companyId}/accounting/setup`, ownerBTok, {
          accountingTimezone: 'Asia/Dubai',
        }),
      attack: () =>
        send('POST', `/v1/companies/${A.companyId}/accounting/setup`, ownerBTok, {
          accountingTimezone: 'Asia/Dubai',
        }),
    });
  });

  it('PATCH accounting timezone with A’s company id → refused', async () => {
    await probe({
      own: () =>
        send('PATCH', `/v1/companies/${B.companyId}/accounting/config/timezone`, ownerBTok, {
          accountingTimezone: 'Asia/Dubai',
        }),
      attack: () =>
        send('PATCH', `/v1/companies/${A.companyId}/accounting/config/timezone`, ownerBTok, {
          accountingTimezone: 'Asia/Riyadh',
        }),
    });
  });

  // ── customers ────────────────────────────────────────────────────────────
  it('POST customer under A’s company id (B’s own valid body) → refused', async () => {
    await probe({
      own: () =>
        send(
          'POST',
          `/v1/companies/${B.companyId}/customers`,
          ownerBTok,
          { displayName: 'B own customer' },
          { 'idempotency-key': 'b-own-customer-0001' },
        ),
      attack: () =>
        send(
          'POST',
          `/v1/companies/${A.companyId}/customers`,
          ownerBTok,
          { displayName: 'B cross customer' },
          { 'idempotency-key': 'b-xt-customer-0001' },
        ),
    });
  });

  // ── catalog prices / availability with B's OWN variant ───────────────────
  it('PUT company prices for B’s own variant under A’s company id → refused', async () => {
    const before = (
      await send(
        'GET',
        `/v1/catalog/companies/${B.companyId}/variants/${B.variantId}/prices`,
        ownerBTok,
      )
    ).json() as { version: number };
    await probe({
      own: () =>
        send(
          'PUT',
          `/v1/catalog/companies/${B.companyId}/variants/${B.variantId}/prices`,
          ownerBTok,
          {
            prices: [
              { uomCode: 'piece', sell: { amountMinor: '1000', currency: 'AED', exponent: 2 } },
            ],
          },
          { 'if-match': `"${before.version}"` },
        ),
      attack: () =>
        send(
          'PUT',
          `/v1/catalog/companies/${A.companyId}/variants/${B.variantId}/prices`,
          ownerBTok,
          {
            prices: [
              { uomCode: 'piece', sell: { amountMinor: '1', currency: 'AED', exponent: 2 } },
            ],
          },
          { 'if-match': `"${before.version}"` },
        ),
    });
  });

  it('PUT branch prices for B’s own variant under A’s branch id → refused', async () => {
    await probe({
      own: () =>
        send(
          'PUT',
          `/v1/catalog/branches/${B.branchId}/variants/${B.variantId}/prices`,
          ownerBTok,
          {
            prices: [
              { uomCode: 'piece', sell: { amountMinor: '900', currency: 'AED', exponent: 2 } },
            ],
          },
          { 'if-match': '"0"' },
        ),
      attack: () =>
        send(
          'PUT',
          `/v1/catalog/branches/${A.branchId}/variants/${B.variantId}/prices`,
          ownerBTok,
          {
            prices: [
              { uomCode: 'piece', sell: { amountMinor: '1', currency: 'AED', exponent: 2 } },
            ],
          },
          { 'if-match': '"0"' },
        ),
    });
  });

  it('PUT branch availability for B’s own variant under A’s branch id → refused', async () => {
    await probe({
      own: () =>
        send(
          'PUT',
          `/v1/catalog/branches/${B.branchId}/availability`,
          ownerBTok,
          { entries: [{ variantId: B.variantId, available: false }] },
          { 'idempotency-key': 'b-own-avail-0001' },
        ),
      attack: () =>
        send(
          'PUT',
          `/v1/catalog/branches/${A.branchId}/availability`,
          ownerBTok,
          { entries: [{ variantId: B.variantId, available: false }] },
          { 'idempotency-key': 'b-xt-avail-0001' },
        ),
    });
  });

  // ── organisation (ids in the BODY) ───────────────────────────────────────
  it('POST branch with A’s company id in the body → refused', async () => {
    await probe({
      own: () =>
        send('POST', '/v1/org/branches', ownerBTok, {
          companyId: B.companyId,
          name: 'B second branch',
          timezone: 'Asia/Dubai',
          weekendModel: 'SAT_SUN',
        }),
      attack: () =>
        send('POST', '/v1/org/branches', ownerBTok, {
          companyId: A.companyId,
          name: 'B cross branch',
          timezone: 'Asia/Dubai',
          weekendModel: 'SAT_SUN',
        }),
    });
  });

  it('POST till with A’s branch id in the body → refused', async () => {
    await probe({
      own: () =>
        send('POST', '/v1/org/pos-terminals', ownerBTok, {
          branchId: B.branchId,
          code: 'B-OWN-2',
          name: 'B own till',
        }),
      attack: () =>
        send('POST', '/v1/org/pos-terminals', ownerBTok, {
          branchId: A.branchId,
          code: 'B-XT-1',
          name: 'B cross till',
        }),
    });
  });

  // ── orders: MIXED anchors (one of B's ids, one of A's) ───────────────────
  // The order route resolves the lines (pricing / tax) BEFORE its in-transaction branch check (`order.repository.ts` create: branch
  // `{ id, companyId, tenantId }` → 404), so a mixed anchor may be refused by line validation first. What matters: it is refused, it
  // writes nothing, and its answer is IDENTICAL to the answer for a company / branch id that exists nowhere (no existence oracle).
  it('POST order with a mixed company/branch anchor (B + A, A + B) → refused like a non-existent id, nothing written', async () => {
    const before = await foreignReferences();
    const ordersBefore = await q(`SELECT id FROM "order"`);
    const lines = [
      { productId: B.productId, variantId: B.variantId, selectedUomCode: 'piece', quantity: '1' },
    ];
    const post = (companyId: string, branchId: string, key: string) =>
      send(
        'POST',
        `/v1/companies/${companyId}/branches/${branchId}/orders`,
        ownerBTok,
        { lines },
        { 'idempotency-key': key },
      );
    const shape = (r: Res) => ({ status: r.statusCode, body: r.json() });
    const r1 = await post(B.companyId, A.branchId, 'b-xt-order-mixed-0001');
    expect(r1.statusCode, r1.body).toBeGreaterThanOrEqual(400);
    expect(r1.statusCode, r1.body).toBeLessThan(500);
    expect(shape(r1)).toEqual(
      shape(await post(B.companyId, randomUUID(), 'b-ghost-order-mixed-0001')),
    );
    const r2 = await post(A.companyId, B.branchId, 'b-xt-order-mixed-0002');
    expect([403, 404], r2.body).toContain(r2.statusCode);
    expect(shape(r2)).toEqual(
      shape(await post(randomUUID(), B.branchId, 'b-ghost-order-mixed-0002')),
    );
    expect(await q(`SELECT id FROM "order"`)).toEqual(ordersBefore);
    expect(await foreignReferences()).toEqual(before);
  });

  // ── the database-wide invariant ──────────────────────────────────────────
  it('INVARIANT: no row in any table references a company or branch owned by another tenant', async () => {
    expect(await foreignReferences()).toEqual([]);
    // teeth: the invariant really inspects the XT-1 tables (a wrong column list would make it vacuous)
    const names = (await q<{ table_name: string }>(TABLES_WITH_ANCHORS)).map((r) => r.table_name);
    for (const t of ['accounting_period', 'audit_log', 'pos_terminal', 'branch'])
      expect(names).toContain(t);
  });
});

async function seed(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`
      INSERT INTO plan (id, key, name, "updatedAt") VALUES ('00000000-0000-7000-8000-0000000d0000', 'starter', 'Starter', now());
      INSERT INTO plan_version (id, "planId", version, status, "updatedAt") VALUES ('${PLAN_V}', '00000000-0000-7000-8000-0000000d0000', 1, 'PUBLISHED', now());
      INSERT INTO limit_default ("planVersionId", "limitKey", value)
      VALUES ('${PLAN_V}', 'max_branches', 5), ('${PLAN_V}', 'max_companies', 5), ('${PLAN_V}', 'max_pos_terminals', 5),
             ('${PLAN_V}', 'max_sessions_per_user', 20), ('${PLAN_V}', 'max_users', 20);
      INSERT INTO platform_user (id, email, name, "updatedAt") VALUES ('${PLATFORM_USER}', 'admin@flower.test', 'Platform Admin', now());
      INSERT INTO currency (code, exponent, symbol, "nameEn", "nameAr") VALUES ('AED', 2, 'AED', 'UAE Dirham', 'x');
      INSERT INTO country (code, "nameEn", "nameAr", region, "defaultCurrencyCode", "weekendModel", active, "defaultTimezone", "updatedAt")
      VALUES ('AE', 'United Arab Emirates', 'x', 'gcc', 'AED', 'SAT_SUN', true, 'Asia/Dubai', now());
      INSERT INTO tax_category (key, "nameEn", "nameAr") VALUES ('STANDARD', 'Standard', 'x'), ('ZERO_RATED', 'Zero-rated', 'x'), ('EXEMPT', 'Exempt', 'x')
        ON CONFLICT (key) DO NOTHING;
      INSERT INTO country_tax_config ("countryCode", "effectiveFrom", "effectiveTo", regime, config)
      VALUES ('AE', '2018-01-01', NULL, 'VAT', '{"priceTaxMode":"TAX_EXCLUSIVE","roundingScope":"LINE","roundingMode":"HALF_UP"}'::jsonb);
      INSERT INTO tax_rate ("countryCode", "taxCategoryKey", "rateBps", "effectiveFrom", "effectiveTo")
      VALUES ('AE', 'STANDARD', 500, '2018-01-01', NULL), ('AE', 'ZERO_RATED', 0, '2018-01-01', NULL);
      INSERT INTO business_type_template (key, version, "nameEn", "nameAr", status, "updatedAt") VALUES ('CUSTOM', 1, 'Custom', 'x', 'ACTIVE', now());
      INSERT INTO business_type_template_capability ("templateKey", "capabilityKey", enabled, "updatedAt")
      VALUES ('CUSTOM','strategy.stocked',true,now()),('CUSTOM','branch_pricing',true,now()),('CUSTOM','channel.pos',true,now()),('CUSTOM','variants',true,now());
    `);
  } finally {
    await c.end();
  }
}
