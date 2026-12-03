/** Gitea outbound channel: posts idempotent issue/PR comments via REST API. */
import type { OutboundMessage } from '../../../core/index.ts'
import { createGiteaIssueComment, listGiteaIssueComments } from './client.ts'
import type { SourceContext } from '../../host.ts'
import { hasPostedComment, replyMarker } from '../common.ts'

export async function sendGitea(
  host: Pick<SourceContext, 'commands'>,
  message: OutboundMessage,
): Promise<'sent' | 'gone'> {
  const { repository, gitea } = host.commands.deployment
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  const number = Number(message.channel.address.number)
  if (!number) throw new Error('Missing repository reply target')
  const marker = replyMarker(message.id)
  try {
    const existing = await listGiteaIssueComments(gitea.baseUrl, gitea.token, repository, number)
    const normalized = existing.map(c => ({ author: c.user?.login ?? c.user?.username, body: c.body }))
    if (hasPostedComment(normalized, gitea.login, marker)) return 'sent'
    await createGiteaIssueComment(gitea.baseUrl, gitea.token, repository, number, `${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    if (error instanceof Error && /Gitea API (404|410)/.test(error.message)) return 'gone'
    throw error
  }
}
