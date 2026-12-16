// Request validation with Zod: the "validate at the edge" rule.
//
// Usage:  router.post('/projects', validate({ body: createProjectSchema }), handler)
//
// Parsed (and cleaned) values go to req.valid.body / .params / .query. Handlers
// read ONLY from req.valid, so they never see unvalidated input. (Express 5
// makes req.query read-only, which is another reason for a separate object.)
import { AppError } from '../lib/errors.js';

export function validate(schemas) {
  return (req, res, next) => {
    req.valid = {};
    const issues = [];
    for (const part of ['params', 'query', 'body']) {
      if (!schemas[part]) continue;
      const result = schemas[part].safeParse(req[part] ?? {});
      if (result.success) {
        req.valid[part] = result.data;
      } else {
        for (const issue of result.error.issues) {
          // e.g. { field: "body.name", message: "Too small: expected string to have >=1 characters" }
          issues.push({ field: [part, ...issue.path].join('.'), message: issue.message });
        }
      }
    }
    if (issues.length) {
      return next(new AppError(400, 'validation_error', 'Request is invalid', issues));
    }
    next();
  };
}
