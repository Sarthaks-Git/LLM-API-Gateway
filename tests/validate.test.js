import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { validate } from '../src/middleware/validate.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { idParams, listQuery } from '../src/schemas/common.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.post(
    '/things/:id',
    validate({ params: idParams, query: listQuery, body: z.object({ name: z.string().trim().min(1) }) }),
    (req, res) => res.json(req.valid),
  );
  app.use(errorHandler);
  return app;
}

describe('validate middleware', () => {
  const id = '507f1f77bcf86cd799439011';

  it('passes cleaned, coerced values to req.valid', async () => {
    const res = await request(makeApp()).post(`/things/${id}?limit=5`).send({ name: '  hi  ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ params: { id }, query: { limit: 5 }, body: { name: 'hi' } });
  });

  it('applies defaults', async () => {
    const res = await request(makeApp()).post(`/things/${id}`).send({ name: 'x' });
    expect(res.body.query.limit).toBe(50);
  });

  it('returns 400 validation_error listing every bad field', async () => {
    const res = await request(makeApp()).post('/things/banana?limit=999').send({});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    const fields = res.body.error.details.map((d) => d.field).sort();
    expect(fields).toEqual(['body.name', 'params.id', 'query.limit']);
  });

  it('strips unknown body fields (no mass assignment)', async () => {
    const res = await request(makeApp()).post(`/things/${id}`).send({ name: 'x', isAdmin: true });
    expect(res.body.body).toEqual({ name: 'x' });
  });
});
