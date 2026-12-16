// Operator API: manage projects and their API keys.
// Every route here requires the admin token (router-level middleware).
import { Router } from 'express';
import { adminAuth } from '../middleware/adminAuth.js';
import { validate } from '../middleware/validate.js';
import { idParams, listQuery } from '../schemas/common.js';
import { createProjectBody, updateProjectBody } from '../schemas/admin.schemas.js';
import * as projects from '../services/projects.service.js';

export function adminRouter({ adminKey }) {
  const router = Router();
  router.use(adminAuth(adminKey));

  router.post('/projects', validate({ body: createProjectBody }), async (req, res) => {
    res.status(201).json(await projects.createProject(req.valid.body));
  });

  router.get('/projects', validate({ query: listQuery }), async (req, res) => {
    res.json({ data: await projects.listProjects(req.valid.query) });
  });

  router.get('/projects/:id', validate({ params: idParams }), async (req, res) => {
    res.json(await projects.getProject(req.valid.params.id));
  });

  router.patch(
    '/projects/:id',
    validate({ params: idParams, body: updateProjectBody }),
    async (req, res) => {
      res.json(await projects.updateProject(req.valid.params.id, req.valid.body));
    },
  );

  return router;
}
