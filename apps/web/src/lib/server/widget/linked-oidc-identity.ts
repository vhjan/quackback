/**
 * Fork addition: one account per person across the widget and the portal.
 *
 * The portal signs people in through a custom OIDC provider, which Better Auth
 * records as an `account` row keyed by (provider_id = registrationId,
 * account_id = OIDC `sub`). The widget identifies people with an ssoToken whose
 * `sub` is the same host-app user id. Without a bridge, the two paths create
 * two separate users for the same person.
 *
 * Set `WIDGET_LINKED_OIDC_PROVIDER` to the OIDC provider's registrationId
 * (its provider id in Settings → Authentication) and the widget identify will:
 *
 *   - resolve the ssoToken `sub` to the user owning that provider's account
 *     first, so a person who signed in on the portal gets the same account in
 *     the widget;
 *   - write that `account` row when the widget creates or finds the person
 *     first, so a later portal sign-in lands on the same account (Better Auth
 *     looks up the account row before it looks at email);
 *   - accept ssoTokens without an `email` claim, minting the same kind of
 *     placeholder address the portal mints for a provider with no email.
 *
 * Only safe when the widget secret and the OIDC provider are controlled by
 * the same party, since a signed `sub` is trusted as the OIDC subject.
 * Unset, every function here is a no-op and the widget behaves as upstream.
 */

import type { UserId } from '@quackback/ids'
import { db, account, identityProvider, user, and, eq, ne, sql } from '@/lib/server/db'
import {
  getClaimByPath,
  identityMappingFor,
  OIDC_PROFILE_DEFAULTS,
} from '@/lib/shared/oidc-claim-mapping'
import { asNonEmptyString } from '@/lib/shared/sso-claim-binder'
import { mintPlaceholderEmail } from '@/lib/server/auth/placeholder-identity'
import { EXTERNAL_ID_KEY } from '@/lib/server/domains/users/user.attributes'

/** Same display name the portal gives a provider that sends none. */
export { synthesizeName } from '@/lib/server/auth/placeholder-identity'

/** The OIDC registrationId widget identities are linked to, or null when off. */
export function getLinkedOidcProvider(): string | null {
  return process.env.WIDGET_LINKED_OIDC_PROVIDER?.trim() || null
}

/**
 * The OIDC subject a portal sign-in would store for this person, read from the
 * ssoToken claims: the linked provider's mapped id claim (its claim mapping in
 * the identity provider settings), else `sub`. Better Auth keys the account
 * row on that mapped id, so the widget must read the same claim, coerced the
 * same way. Null when linking is off or the token does not carry it.
 */
export async function linkedOidcSubject(claims: Record<string, unknown>): Promise<string | null> {
  const providerId = getLinkedOidcProvider()
  if (!providerId) return null
  const [row] = await db
    .select({ claimMapping: identityProvider.claimMapping })
    .from(identityProvider)
    .where(eq(identityProvider.registrationId, providerId))
    .limit(1)
  const idClaim = identityMappingFor(row?.claimMapping ?? null).idClaim ?? OIDC_PROFILE_DEFAULTS.id
  return asNonEmptyString(getClaimByPath(claims, idClaim)) ?? null
}

/** A placeholder address for an ssoToken without an email claim. */
export function mintLinkedPlaceholderEmail(): string {
  return mintPlaceholderEmail(getLinkedOidcProvider() ?? 'widget')
}

/**
 * The user who owns the linked provider's account for `sub`, null when there
 * is none, or `'conflict'` when the account rows for `sub` name more than one
 * user. The (provider_id, account_id) index is deliberately not unique, so
 * duplicates can exist; picking one of them would attach the widget to an
 * arbitrary person, so the caller fails closed instead.
 *
 * When found, the widget's `externalId` (its JWT subject) is released from any other
 * user (e.g. a duplicate the widget created before linking was enabled) so the
 * identify route can stamp it on this user without hitting the unique index.
 */
export async function findLinkedOidcUserId(
  sub: string,
  externalId: string
): Promise<UserId | null | 'conflict'> {
  const providerId = getLinkedOidcProvider()
  if (!providerId) return null
  const rows = await db.query.account.findMany({
    where: and(eq(account.providerId, providerId), eq(account.accountId, sub)),
    columns: { userId: true },
  })
  const owners = new Set(rows.map((row) => row.userId))
  if (owners.size === 0) return null
  if (owners.size > 1) return 'conflict'
  const [userId] = owners
  await db
    .update(user)
    .set({
      externalId: null,
      metadata: sql`(coalesce(nullif(${user.metadata}, ''), '{}')::jsonb - ${EXTERNAL_ID_KEY}::text)::text`,
      updatedAt: new Date(),
    })
    .where(and(eq(user.externalId, externalId), ne(user.id, userId)))
  return userId as UserId
}

/**
 * Make sure `userId` owns the linked provider's account for `sub`, so a later
 * portal sign-in through that provider resolves to this user. Never moves an
 * account row that already belongs to someone else.
 *
 * The check and the insert run under a transaction-scoped advisory lock on
 * (provider, sub): the index is not unique, so without it two concurrent first
 * identifies could both see no row and both insert one.
 */
export async function ensureLinkedOidcAccount(userId: UserId, sub: string): Promise<void> {
  const providerId = getLinkedOidcProvider()
  if (!providerId) return
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`widget-linked-oidc:${providerId}:${sub}`}))`
    )
    const existing = await tx.query.account.findFirst({
      where: and(eq(account.providerId, providerId), eq(account.accountId, sub)),
      columns: { userId: true },
    })
    if (existing) return
    const now = new Date()
    await tx.insert(account).values({
      accountId: sub,
      providerId,
      userId,
      createdAt: now,
      updatedAt: now,
    })
  })
}
