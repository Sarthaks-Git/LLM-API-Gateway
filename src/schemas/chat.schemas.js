// Shape of POST /v1/chat, deliberately close to OpenAI's Chat Completions API,
// the format most LLM client libraries already speak. A client written for
// OpenAI can point at the gateway with minimal changes.
import { z } from 'zod';

const message = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  // 100k chars ≈ 25k tokens per message; the 1 MB body limit caps the total.
  content: z.string().min(1).max(100_000),
});

export const chatBody = z.object({
  model: z.string().trim().min(1).max(100),
  messages: z
    .array(message)
    .min(1)
    .max(200)
    .refine((ms) => ms.some((m) => m.role === 'user'), { message: 'must include at least one user message' }),
  // Caps how long the answer can be, which also caps its cost.
  max_tokens: z.number().int().min(1).max(32_768).optional(),
  // 0 = focused/deterministic, 2 = very random.
  temperature: z.number().min(0).max(2).optional(),
  stream: z.boolean().optional(),
});
