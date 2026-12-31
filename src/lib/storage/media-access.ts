import { supabaseAdmin } from "@/lib/flows/admin-client";
import { parseMediaUrl, type MediaBucket, type MediaOwner } from "./media-ref";

export const UI_MEDIA_URL_TTL_SECONDS = 15 * 60;
export const META_MEDIA_URL_TTL_SECONDS = 24 * 60 * 60;

export interface MediaAccessDeps {
  /**
   * Whether `userId` is a member of `accountId`. Multi-business: a user
   * can belong to several businesses, and profiles.account_id is only
   * the one they have open, so membership comes from account_members.
   */
  userBelongsToAccount(userId: string, accountId: string): Promise<boolean>;
  signObject(bucket: MediaBucket, path: string, ttlSeconds: number): Promise<string | null>;
  now(): number;
}

export class MediaAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaAccessError";
  }
}

export const adminMediaAccessDeps: MediaAccessDeps = {
  async userBelongsToAccount(userId, accountId) {
    const { data, error } = await supabaseAdmin()
      .from("account_members")
      .select("user_id")
      .eq("user_id", userId)
      .eq("account_id", accountId)
      .maybeSingle();
    return !error && !!data;
  },
  async signObject(bucket, path, ttlSeconds) {
    const { data, error } = await supabaseAdmin()
      .storage.from(bucket)
      .createSignedUrl(path, ttlSeconds);
    if (error || !data?.signedUrl) return null;
    return data.signedUrl;
  },
  now: () => Date.now(),
};

/**
 * Whether `accountId` may use this object. Account folders belong to
 * that account; user folders (avatars, legacy flow media) belong to the
 * user, so any business the user is a member of may see them — that is
 * how teammates see each other's avatars.
 */
export async function accountOwnsMedia(
  owner: MediaOwner,
  accountId: string,
  deps: Pick<MediaAccessDeps, "userBelongsToAccount"> = adminMediaAccessDeps,
): Promise<boolean> {
  const wanted = accountId.toLowerCase();
  if (owner.kind === "account") return owner.id === wanted;
  return deps.userBelongsToAccount(owner.id, wanted);
}

const SIGNED_CACHE_LIMIT = 500;
const signedForMeta = new Map<string, { url: string; expiresAt: number }>();

export function __resetSignedMediaCache(): void {
  signedForMeta.clear();
}

export async function resolveMetaMediaLink(
  link: string,
  accountId: string,
  deps: MediaAccessDeps = adminMediaAccessDeps,
): Promise<string> {
  const ref = parseMediaUrl(link);
  if (!ref) return link;
  if (!(await accountOwnsMedia(ref.owner, accountId, deps))) {
    throw new MediaAccessError("This attachment belongs to another account.");
  }
  const key = `${ref.bucket}/${ref.path}`;
  const now = deps.now();
  const cached = signedForMeta.get(key);
  if (cached && cached.expiresAt - now > (META_MEDIA_URL_TTL_SECONDS * 1000) / 2) {
    return cached.url;
  }
  const signed = await deps.signObject(ref.bucket, ref.path, META_MEDIA_URL_TTL_SECONDS);
  if (!signed) throw new MediaAccessError("Could not prepare the attachment for sending.");
  signedForMeta.delete(key);
  signedForMeta.set(key, { url: signed, expiresAt: now + META_MEDIA_URL_TTL_SECONDS * 1000 });
  while (signedForMeta.size > SIGNED_CACHE_LIMIT) {
    signedForMeta.delete(signedForMeta.keys().next().value!);
  }
  return signed;
}
