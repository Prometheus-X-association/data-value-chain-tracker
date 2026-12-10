const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const INTERNAL_TOKEN = 'test-internal-token-0123456789abcdef0123456789';

process.env.DVCT_INTERNAL_API_TOKEN = INTERNAL_TOKEN;
process.env.DVCT_ORGANIZATIONS_JSON = JSON.stringify([
  { organizationId: 'http://localhost:3335/', displayName: 'Organization A', users: [] },
]);

const app = require('../app');
const Data = require('../models/data');
const Session = require('../models/session');

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

afterEach(() => {
  jest.restoreAllMocks();
});

const postNodeRaw = (body, contentType = 'application/json') =>
  request(app)
    .post('/api/node')
    .set('X-DVCT-Internal-Token', INTERNAL_TOKEN)
    .set('Content-Type', contentType)
    .send(body);

describe('health endpoints', () => {
  it('reports liveness without credentials', async () => {
    const response = await request(app).get('/health').expect(200);
    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('reports readiness while MongoDB is connected', async () => {
    const response = await request(app).get('/health/ready').expect(200);
    expect(response.body).toEqual({ status: 'ready', mongo: 'up' });
  });

  it('reports not ready while MongoDB is down', async () => {
    await mongoose.disconnect();
    try {
      const response = await request(app).get('/health/ready').expect(503);
      expect(response.body).toEqual({ status: 'not_ready', mongo: 'down' });
      // Liveness does not depend on the database.
      await request(app).get('/health').expect(200);
    } finally {
      await mongoose.connect(mongoServer.getUri());
    }
  });

  it('reports not ready when the MongoDB ping fails', async () => {
    jest.spyOn(mongoose.connection.db, 'admin').mockReturnValue({
      ping: () => Promise.reject(new Error('connection reset')),
    });
    await request(app).get('/health/ready').expect(503);
  });
});

describe('malformed input', () => {
  it('rejects invalid JSON with 400', async () => {
    const response = await postNodeRaw('{"dvctId": "1",');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'Malformed JSON body' });
  });

  it('rejects bodies over 256 KB with 413', async () => {
    const response = await postNodeRaw(JSON.stringify({ dataId: 'x'.repeat(300 * 1024) }));
    expect(response.status).toBe(413);
    expect(response.body).toEqual({ error: 'Request body too large' });
  });

  it('rejects an unsupported charset or content encoding with 415', async () => {
    const charset = await postNodeRaw('{}', 'application/json; charset=latin1');
    expect(charset.status).toBe(415);
    expect(charset.body.error).toMatch(/unsupported charset/i);

    const encoding = await request(app)
      .post('/api/node')
      .set('X-DVCT-Internal-Token', INTERNAL_TOKEN)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'compress')
      .send('{}');
    expect(encoding.status).toBe(415);
  });

  it('rejects a non-JSON content type with 400, not 500', async () => {
    const response = await postNodeRaw('dvctId=1', 'text/plain');
    expect(response.status).toBe(400);
    expect(await Data.countDocuments()).toBe(0);
  });

  it('rejects an empty body with 400', async () => {
    const response = await request(app).post('/api/node').set('X-DVCT-Internal-Token', INTERNAL_TOKEN);
    expect(response.status).toBe(400);
  });

  it('rejects a JSON array or scalar body with 400', async () => {
    expect((await postNodeRaw('[1,2,3]')).status).toBe(400);
    expect((await postNodeRaw('"text"')).status).toBe(400);
  });

  it('rejects malformed sign-in bodies with 4xx', async () => {
    const response = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{bad');
    expect(response.status).toBe(400);
    const wrongTypes = await request(app).post('/api/auth/login').send({ username: ['a'], password: 42 });
    expect(wrongTypes.status).toBeGreaterThanOrEqual(400);
    expect(wrongTypes.status).toBeLessThan(500);
  });

  it('returns 404 JSON for unknown routes', async () => {
    const response = await request(app).get('/api/does-not-exist').expect(404);
    expect(response.body).toEqual({ error: 'Not found' });
    await request(app).post('/nothing-here').send({}).expect(404);
  });
});

describe('internal errors', () => {
  it('returns 500 without a stack trace when middleware fails', async () => {
    jest.spyOn(Session, 'findOne').mockImplementation(() => {
      throw new Error('database exploded at /server/src/lib/auth.js:175');
    });
    const response = await request(app)
      .get('/api/data')
      .set('Cookie', `dvct_session=${'a'.repeat(64)}`)
      .expect(500);
    expect(response.body).toEqual({ error: 'Internal server error' });
    expect(response.text).not.toMatch(/exploded|auth\.js|at /);
  });

  it('returns 500 without a stack trace when a route handler fails', async () => {
    jest.spyOn(Data, 'find').mockImplementation(() => {
      throw new Error('query failed in dataRoutes.js');
    });
    const response = await request(app)
      .get('/api/internal/data?dataId=data123')
      .set('X-DVCT-Internal-Token', INTERNAL_TOKEN)
      .expect(500);
    expect(response.body).toEqual({ error: 'Internal server error' });
    expect(response.text).not.toMatch(/dataRoutes|query failed/);
  });
});
