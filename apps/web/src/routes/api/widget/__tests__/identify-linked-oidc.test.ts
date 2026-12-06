/**
 * Fork: widget identities linked to a portal OIDC provider
 * (WIDGET_LINKED_OIDC_PROVIDER). The ssoToken `sub` and the OIDC `sub` name
 * the same person, so both paths must land on one account.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockUserFindFirst = vi.fn()
const mockPrincipalFindFirst = vi.fn()
const mockSessionFindFirst = vi.fn()
const mockAccountFindFirst = vi.fn()
const mockAccountFindMany = vi.fn()
const mockProviderRows = vi.fn()
const insertValues = vi.fn()
const updateSet = vi.fn()
const mockVerifyJWT = vi.fn()
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: vi.fn(() => (opts: unknown) => ({ options: opts })),
}))

vi.mock('@/lib/server/db', async (importOriginal) => {
  const mockDb: Record<string, unknown> = {
    query: {
      account: {
        findFirst: (...args: unknown[]) => mockAccountFindFirst(...args),
        findMany: (...args: unknown[]) => mockAccountFindMany(...args),
      },
      user: { findFirst: (...args: unknown[]) => mockUserFindFirst(...args) },
      session: { findFirst: (...args: unknown[]) => mockSessionFindFirst(...args) },
      principal: { findFirst: (...args: unknown[]) => mockPrincipalFindFirst(...args) },
      segments: { findFirst: vi.fn() },
    },
    insert: () => ({
      values: (v: unknown) => {
        insertValues(v)
        const chain = {
          returning: async () => [{ id: 'inserted' }],
          onConflictDoUpdate: async () => undefined,
          onConflictDoNothing: () => chain,
        }
        return chain
      },
    }),
    update: () => ({
      set: (s: unknown) => {
        updateSet(s)
        return { where: async () => undefined }
      },
    }),
    execute: async () => undefined,
    select: () => ({ from: () => ({ where: () => ({ limit: async () => mockProviderRows() }) }) }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockDb),
  }
  return {
    // Spread the real db module so tables/operators stay current; override only what this suite drives.
    ...(await importOriginal<typeof import('@/lib/server/db')>()),
    db: mockDb,
    eq: vi.fn(),
    and: vi.fn(),
    gt: vi.fn(),
    ne: vi.fn(),
    isNull: vi.fn(),
    sql: vi.fn((parts: TemplateStringsArray) => parts.raw[0]),
  }
})

vi.mock('@/lib/server/domains/settings/settings.widget', () => ({
  getWidgetConfig: vi.fn(async () => ({ enabled: true, identifyVerification: false })),
  getWidgetSecret: vi.fn(async () => 'secret'),
}))

vi.mock('@/lib/server/domains/posts/post.public', () => ({
  getAllUserVotedPostIds: vi.fn(async () => new Set()),
}))

vi.mock('@/lib/server/storage/s3', () => ({
  getPublicUrlOrNull: vi.fn(() => null),
}))

vi.mock('@/lib/server/auth/identify-merge', () => ({
  resolveAndMergeAnonymousToken: vi.fn(),
}))

vi.mock('@/lib/server/widget/identity-token', () => ({
  verifyHS256JWT: (...args: unknown[]) => mockVerifyJWT(...args),
}))

vi.mock('@/lib/server/domains/users/user.attributes', () => ({
  validateAndCoerceAttributes: vi.fn(async () => ({ valid: {}, removals: [], errors: [] })),
  mergeMetadata: vi.fn(() => null),
  EXTERNAL_ID_KEY: '_externalUserId',
}))

vi.mock('@/lib/server/domains/segments/segment-membership.service', () => ({
  addMember: vi.fn(async () => undefined),
  reconcileWidgetMemberships: vi.fn(async () => undefined),
}))

vi.mock('@quackback/ids', () => ({
  generateId: vi.fn((kind: string) => `${kind}_generated`),
}))

import { Route } from '../identify'

type RouteOpts = {
  server: { handlers: { POST: (args: { request: Request }) => Promise<Response> } }
}
const { POST } = (Route as unknown as { options: RouteOpts }).options.server.handlers

function postIdentify(body: Record<string, unknown>): Promise<Response> {
  return POST({
    request: new Request('http://test/api/widget/identify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
}

/** The values handed to the `user` insert (the call carrying an `email`). */
function userInsertValues(): Record<string, unknown> | undefined {
  const call = insertValues.mock.calls.find(
    (c) => c[0] && typeof c[0] === 'object' && 'email' in (c[0] as object)
  )
  return call?.[0] as Record<string, unknown> | undefined
}

/** The values handed to the `account` insert (the call carrying a `providerId`). */
function accountInsertValues(): Record<string, unknown> | undefined {
  const call = insertValues.mock.calls.find(
    (c) => c[0] && typeof c[0] === 'object' && 'providerId' in (c[0] as object)
  )
  return call?.[0] as Record<string, unknown> | undefined
}

beforeEach(() => {
  vi.clearAllMocks()
  mockSessionFindFirst.mockResolvedValue(null)
  mockAccountFindFirst.mockResolvedValue(null)
  mockAccountFindMany.mockResolvedValue([])
  mockProviderRows.mockReturnValue([])
  process.env.WIDGET_LINKED_OIDC_PROVIDER = 'game'
})

afterEach(() => {
  delete process.env.WIDGET_LINKED_OIDC_PROVIDER
})

describe('POST /api/widget/identify — linked OIDC provider', () => {
  it('accepts a token without email and links the new person to the OIDC subject', async () => {
    mockVerifyJWT.mockReturnValue({ sub: 'player_1', name: 'Player One' })
    mockUserFindFirst.mockResolvedValue(null)
    mockPrincipalFindFirst.mockResolvedValue(null)

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(200)
    const created = userInsertValues()
    expect(created?.externalId).toBe('player_1')
    expect(created?.emailVerified).toBe(false)
    expect(created?.email).toMatch(/^sso-game-[0-9a-f]+@/)
    expect(accountInsertValues()).toMatchObject({ providerId: 'game', accountId: 'player_1' })
    // The placeholder address is never shown in the widget.
    const body = (await res.json()) as { user?: { email?: string } }
    expect(body.user?.email).toBe('')
  })

  it('resolves to the person who already signed in on the portal with that subject', async () => {
    mockVerifyJWT.mockReturnValue({ sub: 'player_2', name: 'Player Two' })
    mockAccountFindMany.mockResolvedValue([{ userId: 'user_portal' }])
    mockAccountFindFirst.mockResolvedValue({ userId: 'user_portal' })
    mockUserFindFirst.mockResolvedValue({
      id: 'user_portal',
      email: 'sso-game-abc@anon.quackback.io',
      emailVerified: false,
      externalId: null,
      name: 'Player Two',
      image: null,
      metadata: null,
    })
    mockPrincipalFindFirst.mockResolvedValue({ id: 'principal_portal', role: 'user' })

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(200)
    expect(userInsertValues()).toBeUndefined()
    expect(accountInsertValues()).toBeUndefined()
    // The widget subject is stamped on the portal person; the email is untouched.
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'player_2' }))
    expect(updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ email: expect.anything() })
    )
    expect(updateSet).not.toHaveBeenCalledWith(expect.objectContaining({ emailVerified: true }))
    const body = (await res.json()) as { user?: { id?: string } }
    expect(body.user?.id).toBe('user_portal')
  })

  it('still requires an email when no provider is linked', async () => {
    delete process.env.WIDGET_LINKED_OIDC_PROVIDER
    mockVerifyJWT.mockReturnValue({ sub: 'player_3' })

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(400)
    expect(mockAccountFindMany).not.toHaveBeenCalled()
  })

  it('refuses when the subject is linked to more than one person', async () => {
    mockVerifyJWT.mockReturnValue({ sub: 'player_4' })
    mockAccountFindMany.mockResolvedValue([{ userId: 'user_a' }, { userId: 'user_b' }])

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(409)
    const body = (await res.json()) as { error?: { code?: string } }
    expect(body.error?.code).toBe('IDENTITY_CONFLICT')
    expect(userInsertValues()).toBeUndefined()
    expect(accountInsertValues()).toBeUndefined()
  })

  it('never links the legacy `id` claim to the OIDC subject', async () => {
    mockVerifyJWT.mockReturnValue({ id: 'host_5', email: 'five@acme.com', name: 'Five' })
    mockUserFindFirst.mockResolvedValue(null)
    mockPrincipalFindFirst.mockResolvedValue(null)

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(200)
    expect(mockAccountFindMany).not.toHaveBeenCalled()
    expect(accountInsertValues()).toBeUndefined()
  })

  it('still requires an email for a legacy `id`-only token', async () => {
    mockVerifyJWT.mockReturnValue({ id: 'host_6' })

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(400)
  })

  it('reuses a linked person removed from the portal instead of splitting them', async () => {
    mockVerifyJWT.mockReturnValue({ sub: 'player_7', name: 'Player Seven' })
    mockAccountFindMany.mockResolvedValue([{ userId: 'user_removed' }])
    mockAccountFindFirst.mockResolvedValue({ userId: 'user_removed' })
    mockUserFindFirst.mockResolvedValue({
      id: 'user_removed',
      email: 'sso-game-def@anon.quackback.io',
      emailVerified: false,
      externalId: null,
      name: 'Player Seven',
      image: null,
      metadata: null,
    })
    // Remove-from-portal deleted the principal; the account row remains.
    mockPrincipalFindFirst.mockResolvedValue(null)

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(200)
    expect(userInsertValues()).toBeUndefined()
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'player_7' }))
    const body = (await res.json()) as { user?: { id?: string } }
    expect(body.user?.id).toBe('user_removed')
  })

  it("links on the provider's mapped id claim, the same key a portal sign-in stores", async () => {
    mockProviderRows.mockReturnValue([
      { claimMapping: { profile: { claims: { id: 'character_id' } } } },
    ])
    mockVerifyJWT.mockReturnValue({ sub: 'player_8', character_id: 42, name: 'Eight' })
    mockAccountFindMany.mockResolvedValue([{ userId: 'user_portal_8' }])
    mockAccountFindFirst.mockResolvedValue({ userId: 'user_portal_8' })
    mockUserFindFirst.mockResolvedValue({
      id: 'user_portal_8',
      email: 'sso-game-ghi@anon.quackback.io',
      emailVerified: false,
      externalId: null,
      name: 'Eight',
      image: null,
      metadata: null,
    })
    mockPrincipalFindFirst.mockResolvedValue({ id: 'principal_8', role: 'user' })

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { user?: { id?: string } }
    expect(body.user?.id).toBe('user_portal_8')
    // The widget's own identity key stays the JWT `sub`.
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'player_8' }))
  })

  it('writes the mapped id, not `sub`, when the widget sees the person first', async () => {
    mockProviderRows.mockReturnValue([
      { claimMapping: { profile: { claims: { id: 'character_id' } } } },
    ])
    mockVerifyJWT.mockReturnValue({ sub: 'player_9', character_id: 99 })
    mockUserFindFirst.mockResolvedValue(null)
    mockPrincipalFindFirst.mockResolvedValue(null)

    const res = await postIdentify({ ssoToken: 'jwt' })

    expect(res.status).toBe(200)
    expect(accountInsertValues()).toMatchObject({ providerId: 'game', accountId: '99' })
  })

  it('does not link a token missing the mapped id claim', async () => {
    mockProviderRows.mockReturnValue([
      { claimMapping: { profile: { claims: { id: 'character_id' } } } },
    ])
    mockVerifyJWT.mockReturnValue({ sub: 'player_10' })

    const res = await postIdentify({ ssoToken: 'jwt' })

    // No linkable subject, so no email allowance either.
    expect(res.status).toBe(400)
    expect(mockAccountFindMany).not.toHaveBeenCalled()
  })
})
