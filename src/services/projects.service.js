// Business logic for projects. Routes call these functions. They know nothing
// about HTTP except throwing AppError, so they're easy to reuse and test.
import { Project } from '../models/Project.js';
import { AppError } from '../lib/errors.js';
import config from '../config/config.js';

const DUPLICATE_KEY = 11000; // MongoDB error code for a unique-index violation

/** The only shape a project is ever returned in (an explicit allow-list of fields). */
export function toPublicProject(p) {
  return {
    id: String(p._id),
    name: p.name,
    description: p.description,
    status: p.status,
    limits: effectiveLimits(p),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/** The limits that actually apply: the project's own, or the server defaults. */
export function effectiveLimits(p) {
  return {
    requestsPerMinute: p.limits?.requestsPerMinute ?? config.DEFAULT_RPM,
    tokensPerMinute: p.limits?.tokensPerMinute ?? config.DEFAULT_TPM,
  };
}

/**
 * { limits: { tokensPerMinute: 5 } } → { 'limits.tokensPerMinute': 5 }
 * Without this, updating ONE limit would replace the whole `limits` object and
 * silently reset the other one.
 */
function toDottedUpdate(changes) {
  const { limits, ...rest } = changes;
  const out = { ...rest };
  for (const [k, v] of Object.entries(limits ?? {})) out[`limits.${k}`] = v;
  return out;
}

function rethrowDuplicate(err) {
  if (err?.code === DUPLICATE_KEY) {
    throw new AppError(409, 'conflict', 'A project with this name already exists');
  }
  throw err;
}

export async function createProject(data) {
  // No "check if the name exists, then insert": two requests could both pass
  // that check. The unique index decides atomically, and we translate its error.
  const project = await Project.create(data).catch(rethrowDuplicate);
  return toPublicProject(project);
}

export async function listProjects({ limit }) {
  const projects = await Project.find().sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
  return projects.map(toPublicProject);
}

export async function getProjectOrThrow(id) {
  const project = await Project.findById(id).lean();
  if (!project) throw new AppError(404, 'project_not_found', 'Project not found');
  return project;
}

export async function getProject(id) {
  return toPublicProject(await getProjectOrThrow(id));
}

export async function updateProject(id, changes) {
  const project = await Project.findByIdAndUpdate(id, toDottedUpdate(changes), {
    returnDocument: 'after', // return the updated document, not the old one
    runValidators: true, // apply the schema rules to updates too
  })
    .lean()
    .catch(rethrowDuplicate);
  if (!project) throw new AppError(404, 'project_not_found', 'Project not found');
  return toPublicProject(project);
}
