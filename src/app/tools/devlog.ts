/** Shared `devlog_add` and `devlog_recall` tools for orchestrator and worker Sessions. */
import { z } from 'zod'
import type { Ticket } from '../../core/index.ts'
import type { DevlogStore } from '../devlog.ts'
import type { Tool } from './tool.ts'

const defineTool = <S extends z.ZodType>(definition: {
  name: string
  description: string
  schema: S
  execute: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown>
}): Tool => definition as unknown as Tool

export function devlogTools(devlog: Pick<DevlogStore, 'add' | 'recall'>, ticket?: Pick<Ticket, 'id' | 'execution'>): Tool[] {
  const worktreeDir = ticket?.execution?.directory
  return [
    defineTool({
      name: 'devlog_add',
      description: 'Record a cross-ticket devlog entry with tags, touched files, summary, and optional lesson.',
      schema: z.object({
        slug: z.string().trim().min(3).max(80).describe('2-10 lowercase kebab-case words, e.g. fix-auth-retry.'),
        hook: z.string().trim().min(1).max(200).describe('One-line summary naming the change, decision, or pitfall.'),
        tags: z.array(z.string().trim().min(1).max(50)).min(1).max(12).describe('Specific tags for subject, module, and area.'),
        files: z.array(z.string().trim().min(1).max(300)).max(30).default([]).describe('Touched file paths.'),
        summary: z.string().trim().min(1).max(2000).describe('What changed, why, and any pitfalls.'),
        lesson: z.string().trim().min(1).max(500).optional().describe('Optional reusable rule or pitfall to avoid next time.'),
      }).strict(),
      execute: async args => devlog.add({ ...args, ...(ticket ? { ticketId: ticket.id } : {}) }, worktreeDir),
    }),
    defineTool({
      name: 'devlog_recall',
      description: 'Search historical devlog entries by subject keywords or file paths before modifying familiar code.',
      schema: z.object({
        term: z.string().trim().max(200).optional().describe('Keywords or tags to match.'),
        files: z.array(z.string().trim().min(1).max(300)).max(20).optional().describe('File paths to look up.'),
        limit: z.number().int().min(1).max(10).default(5),
      }).strict(),
      execute: async args => ({ items: devlog.recall(args, worktreeDir) }),
    }),
  ]
}
