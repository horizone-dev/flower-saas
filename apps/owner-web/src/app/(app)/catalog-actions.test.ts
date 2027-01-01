import { validateHeaderValue } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * F-3: the branch-availability action returns the owner to a form-supplied `back` path. A posted form is attacker-controllable (a crafted page
 * can submit to the action), so `back` must go through the same SEC-OR-1 helper as every other "come back here" value. `redirect()` is replaced
 * by a stub that throws like Next's own, so the test sees the exact target the server would send. Only the API call is stubbed; the helper is real.
 */
const h = vi.hoisted(() => ({
  setBranchAvailability: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  updateProduct: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string): never => {
    throw Object.assign(new Error('NEXT_REDIRECT'), {
      digest: `NEXT_REDIRECT;push;${url};307;`,
      url,
    });
  },
}));
vi.mock('@/lib/api', () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : 'x'),
    serverApi: () => ({
      setBranchAvailability: h.setBranchAvailability,
      updateProduct: h.updateProduct,
    }),
  };
});
vi.mock('@/lib/org', () => ({
  ownerOrg: vi.fn(),
  rethrowRedirect: (err: unknown) => {
    if ((err as { digest?: unknown })?.digest) throw err;
  },
}));

import { ApiError } from '@/lib/api';
import { availabilityAction, updateProductAction } from './catalog-actions';

const BRANCH = '0b6e6951-4311-4f73-a423-649861733671';
const VARIANT = '3731e888-d4dd-4d5f-99fd-f88d08e28ed7';

async function redirectedTo(back: string | undefined): Promise<string> {
  const f = new FormData();
  f.append('branchId', BRANCH);
  f.append('variantId', VARIANT);
  f.append('available', 'true');
  if (back !== undefined) f.append('back', back);
  try {
    await availabilityAction(f);
    throw new Error('expected a redirect, the action returned');
  } catch (err) {
    const url = (err as { url?: unknown }).url;
    if (typeof url !== 'string') throw err;
    return url;
  }
}

const OK = `ok=${encodeURIComponent('Marked available at this branch.')}`;

beforeEach(() => {
  h.setBranchAvailability.mockReset();
  h.setBranchAvailability.mockResolvedValue({});
});

describe('availabilityAction: a hostile back never leaves Owner Web (F-3)', () => {
  const hostile: [string, string][] = [
    ['TAB', '/\t/evil.example'],
    ['protocol-relative', '//evil.example'],
    ['LF', '/\n/evil.example'],
    ['CRLF', '/\r\n/evil.example'],
    ['NUL', '/\u0000/evil.example'],
    ['backslash', '/\\evil.example'],
    ['absolute URL', 'https://evil.example/stock'],
    ['javascript:', 'javascript:alert(1)'],
    ['dot-segment traversal', '/a/..//evil.example'],
    ['encoded dot-segment traversal', '/stock/%2e%2e//evil.example'],
    ['malformed percent', '/%'],
    ['relative (no leading slash)', 'evil.example'],
  ];
  it.each(hostile)('%s falls back to /products', async (_label, back) => {
    const to = await redirectedTo(back);
    expect(to).toBe(`/products?${OK}`);
    expect(() => validateHeaderValue('Location', to)).not.toThrow();
    expect(h.setBranchAvailability).toHaveBeenCalledTimes(1);
  });

  it('a hostile back is not used for the step-up return either', async () => {
    h.setBranchAvailability.mockRejectedValueOnce(new ApiError(403, 'STEP_UP_REQUIRED', 'step up'));
    const to = await redirectedTo('//evil.example');
    expect(to).toBe(`/step-up?next=${encodeURIComponent('/products')}`);
  });
});

describe('availabilityAction: legitimate back paths are kept', () => {
  it('the stock page (with its branch query) is kept, and the result is appended with &', async () => {
    expect(await redirectedTo(`/stock?branch=${BRANCH}`)).toBe(`/stock?branch=${BRANCH}&${OK}`);
  });
  it('the product page is kept', async () => {
    expect(await redirectedTo(`/products/${VARIANT}`)).toBe(`/products/${VARIANT}?${OK}`);
  });
  it('a missing or empty back goes to /stock (the old default)', async () => {
    expect(await redirectedTo(undefined)).toBe(`/stock?${OK}`);
    expect(await redirectedTo('')).toBe(`/stock?${OK}`);
  });
  it('a 401 still signs the owner in again', async () => {
    h.setBranchAvailability.mockRejectedValueOnce(new ApiError(401, 'UNAUTHENTICATED', 'expired'));
    expect(await redirectedTo('/stock')).toBe('/login');
  });
});

describe('every catalog redirect built from a form field goes through SEC-OR-1 (the `/products/${id}` targets)', () => {
  async function productRedirect(id: string): Promise<string> {
    const f = new FormData();
    f.append('id', id);
    f.append('nameEn', 'Rose');
    f.append('version', '1');
    try {
      await updateProductAction(f);
      throw new Error('expected a redirect');
    } catch (err) {
      const url = (err as { url?: unknown }).url;
      if (typeof url !== 'string') throw err;
      return url;
    }
  }
  const SAVED = `ok=${encodeURIComponent('Product details saved.')}`;
  beforeEach(() => {
    h.updateProduct.mockReset();
    h.updateProduct.mockResolvedValue({});
  });
  it.each([
    ['dot-segment traversal', '..//evil.example'],
    ['encoded traversal', '%2e%2e//evil.example'],
    ['CR LF inside', 'x\r\nSet-Cookie: a=b'],
    ['NUL inside', 'x\u0000y'],
    ['backslash', '\\evil.example'],
  ])('%s in the product id falls back to /products', async (_l, id) => {
    const to = await productRedirect(id);
    expect(to).toBe(`/products?${SAVED}`);
    expect(() => validateHeaderValue('Location', to)).not.toThrow();
  });
  it('a real product id is kept', async () => {
    expect(await productRedirect(VARIANT)).toBe(`/products/${VARIANT}?${SAVED}`);
  });
});
