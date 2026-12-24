import { z } from 'zod';

// ---- Shared Safe Identifier Schema ----

/**
 * Factory creating a fresh Zod schema instance for safe identifiers.
 * Always use `safeIdSchema()` in MCP tool schemas so zod-to-json-schema never
 * collapses reused references into JSON Schema `$ref` (which some MCP clients
 * like OpenCode render as `unknown`).
 */
export function safeIdSchema(description?: string) {
  const schema = z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Identifier must match /^[a-zA-Z0-9._-]+$/')
    .refine((v) => v !== '.' && v !== '..', 'Identifier cannot be "." or ".."');
  return description ? schema.describe(description) : schema;
}

export const SafeIdSchema = safeIdSchema();

export const ServerModeSchema = z.enum(['full', 'general']);
export type ServerMode = z.infer<typeof ServerModeSchema>;

// ---- Task Memory Types ----

export const MemoryCategorySchema = z.enum(['preferences', 'facts', 'technical', 'general']);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemorySourceSchema = z.enum(['direct', 'agent', 'reflection', 'import']);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

export const AgentRoleSchema = z.enum(['coder', 'pm', 'qa', 'analyst', 'general']);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const TaskTypeSchema = z.enum(['coding', 'planning', 'analysis', 'chat', 'general']);
export type TaskType = z.infer<typeof TaskTypeSchema>;

export const MemoryFrontmatterSchema = z.object({
  id: SafeIdSchema,
  kind: z.literal('memory'),
  category: MemoryCategorySchema,
  importance: z.number().min(0).max(1),
  usage_count: z.number().int().min(0).default(0),
  helpful_count: z.number().int().min(0).default(0),
  unhelpful_count: z.number().int().min(0).default(0),
  source: MemorySourceSchema.default('direct'),
  role: AgentRoleSchema.default('general'),
  tags: z.array(z.string()).default([]),
  aliases: z.array(z.string()).default([]),
  related_ids: z.array(SafeIdSchema).default([]),
  archived: z.boolean().default(false),
  created_at: z.string(),
  last_accessed: z.string(),
});

export type MemoryFrontmatter = z.infer<typeof MemoryFrontmatterSchema>;

export interface MemoryRecord extends MemoryFrontmatter {
  content: string;
  file_path: string;
}

// ---- Strategy Memory Types ----

export const StrategyDomainSchema = z.enum(['coding', 'debugging', 'prompting', 'planning', 'general']);
export type StrategyDomain = z.infer<typeof StrategyDomainSchema>;

export const StrategyFrontmatterSchema = z.object({
  id: SafeIdSchema,
  kind: z.literal('strategy'),
  domain: StrategyDomainSchema.default('general'),
  effectiveness: z.number().min(0).max(1).default(0.5),
  usage_count: z.number().int().min(0).default(0),
  created_at: z.string(),
  last_validated: z.string(),
});

export type StrategyFrontmatter = z.infer<typeof StrategyFrontmatterSchema>;

export interface StrategyRecord extends StrategyFrontmatter {
  pattern: string;
  evidence: string;
  file_path: string;
}

// ---- Conflict / Hypothesis Types ----

export const ConflictStatusSchema = z.enum(['open', 'leaning', 'resolved']);
export type ConflictStatus = z.infer<typeof ConflictStatusSchema>;

export const ConflictPerspectiveSchema = z.object({
  memory_id: SafeIdSchema,
  stance: z.string().min(1),
  confidence: z.number().min(0).max(1),
  evidence_count: z.number().int().min(1),
});

export type ConflictPerspective = z.infer<typeof ConflictPerspectiveSchema>;

export const ConflictFrontmatterSchema = z.object({
  id: SafeIdSchema,
  kind: z.literal('hypothesis'),
  topic: z.string().min(1),
  status: ConflictStatusSchema.default('open'),
  resolution: z.string().nullable().default(null),
  created_at: z.string(),
  updated_at: z.string(),
  perspectives: z.array(ConflictPerspectiveSchema).min(2),
});

export type ConflictFrontmatter = z.infer<typeof ConflictFrontmatterSchema>;

export interface ConflictRecord extends ConflictFrontmatter {
  file_path: string;
}

// ---- SIM / CRSI Types (arXiv:2611.18856v2 Appendix D.3 + Extensions) ----

export const CarriedFromSchema = z.object({
  arm: SafeIdSchema,
  domain: z.string().min(1),
  benchmark: z.string().optional(),
  policy_model: z.string().optional(),
  into: SafeIdSchema,
});

export type CarriedFrom = z.infer<typeof CarriedFromSchema>;

export const SimRunFrontmatterSchema = z.object({
  id: SafeIdSchema,
  kind: z.literal('sim_run'),
  domain: z.string().min(1),
  benchmark: z.string().min(1),
  policy_model: z.string().min(1),
  next_id: z.number().int().min(1).default(1),
  carried_from: CarriedFromSchema.nullable().default(null),
  aliases: z.record(z.string(), z.string()).default({}),
  created_at: z.string(),
  updated_at: z.string(),
});

export type SimRunFrontmatter = z.infer<typeof SimRunFrontmatterSchema>;

export interface SimRunRecord extends SimRunFrontmatter {
  file_path: string;
}

export const SimAttemptSchema = z.object({
  attempt_id: SafeIdSchema,
  round: z.number().int().min(0),
  sample: z.number().int().min(0).default(1),
  status: z.enum(['pending', 'completed']).default('completed'),
  accepted: z.boolean().default(false),
  backfilled: z.boolean().default(false),
  what: z.string().min(1),
  files: z.array(z.string()).default([]),
  predicted: z.array(z.string()).default([]),
  fixed: z.array(z.string()).default([]),
  missed: z.array(z.string()).default([]),
  regressed: z.array(z.string()).default([]),
  passed: z.number().int().min(0).default(0),
  total: z.number().int().min(0).default(0),
  domain: z.string().min(1),
  benchmark: z.string().min(1),
  policy_model: z.string().min(1),
  timestamp: z.string(),
});

export type SimAttemptRecord = z.infer<typeof SimAttemptSchema>;

export const SimProblemStatusSchema = z.enum(['active', 'resolved', 'thrashing', 'merged']);
export type SimProblemStatus = z.infer<typeof SimProblemStatusSchema>;

export const SimProblemFrontmatterSchema = z.object({
  id: SafeIdSchema,
  kind: z.literal('sim_problem'),
  run_id: SafeIdSchema,
  name: z.string().min(1),
  opened_round: z.number().int().min(0),
  status: SimProblemStatusSchema.default('active'),
  merged_into: SafeIdSchema.nullable().default(null),
  attempts: z.array(SimAttemptSchema).default([]),
});

export type SimProblemFrontmatter = z.infer<typeof SimProblemFrontmatterSchema>;

export interface SimProblemRecord extends SimProblemFrontmatter {
  file_path: string;
}

// ---- Appendix D.3 JSON Schema ----

export interface AppendixD3Attempt {
  round: number;
  sample: number;
  accepted: boolean;
  backfilled: boolean;
  what: string;
  files: string[];
  predicted: string[];
  fixed: string[];
  missed: string[];
  passed: number;
  total: number;
  domain: string;
  benchmark?: string;
  policy_model?: string;
  _evo?: {
    attempt_id: string;
    regressed: string[];
    timestamp: string;
  };
}

export interface AppendixD3Problem {
  id: string;
  name: string;
  opened_round: number;
  attempts: AppendixD3Attempt[];
  _evo?: {
    status: SimProblemStatus;
    merged_into: string | null;
  };
}

export interface AppendixD3Json {
  next_id: number;
  carried_from: CarriedFrom | null;
  aliases: Record<string, string>;
  problems: AppendixD3Problem[];
  _evo?: {
    run_meta: {
      domain: string;
      benchmark: string;
      policy_model: string;
    };
  };
}

// ---- Sync Warnings ----

export interface SyncWarning {
  filePath: string;
  reason: string;
}
