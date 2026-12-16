// An API key lets a client app call /v1/* on behalf of one project.
//
// We NEVER store the key itself, only:
//   hash   - SHA-256 of the key, used to look it up on every request
//   prefix - first 12 chars ("gwk_AbC12345"), so humans can recognise it
import mongoose from 'mongoose';

// What a key is allowed to do. Checked by requireScope() → 403 if missing.
export const SCOPES = ['chat'];

const apiKeySchema = new mongoose.Schema(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    prefix: { type: String, required: true },
    // unique index: the lookup "find key by hash" is one index hit, O(log n).
    hash: { type: String, required: true, unique: true },
    scopes: { type: [{ type: String, enum: SCOPES }], default: () => ['chat'] },
    expiresAt: { type: Date, default: null }, // null = never expires
    revokedAt: { type: Date, default: null }, // null = active. Kept (not deleted) for audit history.
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// "List this project's keys, newest first" is the admin screen's main query.
apiKeySchema.index({ projectId: 1, createdAt: -1 });

export const ApiKey = mongoose.model('ApiKey', apiKeySchema);
