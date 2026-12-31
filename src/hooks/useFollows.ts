import { useQuery, useMutations } from 'deepspace'

export interface FollowRecord {
  channelId: string
  title: string
  thumbnail: string
  since: string
  lastCheckedAt?: string
}

/** The signed-in user's followed channels. */
export function useFollows(userId: string | undefined) {
  const { records, status } = useQuery<FollowRecord>('follows', {
    orderBy: 'createdAt',
    orderDir: 'desc',
  })
  const { createConfirmed, remove, ready } = useMutations<FollowRecord>('follows')
  // Resolves once the server has saved the row, so "Following" is never shown for a lost write.
  const create = (data: FollowRecord) => createConfirmed(data)
  const follows = userId ? records.filter((r) => r.createdBy === userId) : []
  return { follows, status, ready, create, remove }
}
