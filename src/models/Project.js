// A Project is one client app that uses the gateway (e.g. "support-bot").
// Keys, limits, budgets and usage all belong to a project.
import mongoose from 'mongoose';

export const PROJECT_STATUSES = ['active', 'disabled'];

const projectSchema = new mongoose.Schema(
  {
    // unique: true creates a unique INDEX in MongoDB. The database itself
    // rejects duplicates, which is race-proof (two requests can't both win).
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100, unique: true },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    // Disabling a project instantly blocks ALL its keys without revoking them one by one.
    status: { type: String, enum: PROJECT_STATUSES, default: 'active' },
  },
  { timestamps: true }, // adds createdAt + updatedAt automatically
);

export const Project = mongoose.model('Project', projectSchema);
