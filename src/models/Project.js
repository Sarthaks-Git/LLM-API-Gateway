// A Project is one client app that uses the gateway (e.g. "support-bot").
// Keys, limits, budgets and usage all belong to a project.
import mongoose from 'mongoose';

export const PROJECT_STATUSES = ['active', 'disabled'];
// What happens when a request would exceed the monthly budget:
//   block     → 402 Payment Required
//   downgrade → switch to a cheaper model (budget.downgradeModel), 402 if even that doesn't fit
//   warn      → allow, but flag it in a response header
export const BUDGET_POLICIES = ['block', 'downgrade', 'warn'];

const projectSchema = new mongoose.Schema(
  {
    // unique: true creates a unique INDEX in MongoDB. The database itself
    // rejects duplicates, which is race-proof (two requests can't both win).
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100, unique: true },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    // Disabling a project instantly blocks ALL its keys without revoking them one by one.
    status: { type: String, enum: PROJECT_STATUSES, default: 'active' },
    // Per-project rate limits. null = use the server defaults (DEFAULT_RPM/TPM).
    limits: {
      requestsPerMinute: { type: Number, min: 1, max: 1_000_000, default: null },
      tokensPerMinute: { type: Number, min: 1, max: 1_000_000_000, default: null },
    },
    // Monthly spending cap in USD (calendar month, UTC). null = no budget.
    budget: {
      monthlyUsd: { type: Number, min: 0, max: 1_000_000, default: null },
      policy: { type: String, enum: BUDGET_POLICIES, default: 'block' },
      warnAtPercent: { type: Number, min: 1, max: 100, default: 80 },
      downgradeModel: { type: String, default: null },
    },
  },
  { timestamps: true }, // adds createdAt + updatedAt automatically
);

export const Project = mongoose.model('Project', projectSchema);
