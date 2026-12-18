// One row per /v1/chat attempt (success OR failure).
// This is the raw material for cost reports, the dashboard (M8), and
// debugging ("what happened to request X?").
import mongoose from 'mongoose';
import config from '../config/config.js';

const usageLogSchema = new mongoose.Schema(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    keyId: { type: mongoose.Schema.Types.ObjectId, ref: 'ApiKey', required: true },
    requestId: { type: String, required: true },
    model: { type: String }, // the model that answered (or what the client asked for, if none did)
    fallbackFrom: { type: String }, // set when failover served a different model (M7)
    provider: { type: String }, // who actually served it (null if never reached)
    status: { type: String, enum: ['success', 'error'], required: true },
    httpStatus: { type: Number, required: true },
    errorCode: { type: String }, // e.g. provider_timeout, validation_error
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    costNanoUsd: { type: Number, default: 0 }, // integer, see lib/cost.js
    latencyMs: { type: Number },
    stream: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

// The dashboard's most common question: "this project's usage in a time range".
// A compound index {projectId, createdAt} answers it without scanning other projects.
usageLogSchema.index({ projectId: 1, createdAt: -1 });

// TTL index: MongoDB deletes rows automatically once createdAt is older than
// the retention period, so the collection can't grow forever.
usageLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: config.USAGE_RETENTION_DAYS * 24 * 60 * 60 });

export const UsageLog = mongoose.model('UsageLog', usageLogSchema);
