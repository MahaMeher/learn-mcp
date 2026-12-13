// Deliberately badly designed version of create_note for comparison.
// You can copy this into a separate test file or inspect it to see the
// differences a well-designed schema, description and annotations make.

import { z } from "zod";

/**
 * BAD: Vague name, loose schema, no description, no annotations.
 * If this were the only tool registered, the model would struggle to decide
 * when to call it, what arguments to pass, and what the side effects are.
 *
 * Compare against the registered create_note tool in index.ts where you will see:
 * - title: specific, action-oriented name
 * - .trim().min(1).max(200): Zod guardrails
 * - description that says exactly when to use it
 * - readOnlyHint: false (because it creates data)
 * - idempotentHint: false (creation isn't idempotent)
 */
export const badCreateNote = {
  title: "create_note", // too generic — doesn't distinguish from other actions
  description:
    "Save a note for the sales reps.", // too vague: doesn't tell the model WHAT to save or WHEN to call it
  inputSchema: z.object({
    title: z.string(), // no min/max limits → could pass anything
    text: z.string(), // no limits → unbounded token usage
  }), // no annotations → host can't give a confirmation prompt
  // What happens after a model calls this? No structured output, just text.
  // No error handling: if the model passes garbage, the tool may throw
  // an opaque error that the host can't recover from.
};
