'use strict';
const path = require('node:path');
let startupStage = 'environment';

function prepareEnvironment(input) {
  const env = { ...input };
  const port = String(env.PORT || env.API_PORT || '10000');
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Invalid listening port');
  }
  const expected = env.AURA_EXPECTED_SUPABASE_PROJECT_REF;
  if (!expected || !/^[a-z0-9]{20}$/.test(expected)) {
    throw new Error('Explicit TEST Supabase project binding is required');
  }
  try {
    const db = new URL(env.DATABASE_URL);
    const storage = new URL(env.FACE_STORAGE_SUPABASE_URL);
    const direct = db.hostname === `db.${expected}.supabase.co`;
    const pooler =
      db.hostname.endsWith('.pooler.supabase.com') &&
      decodeURIComponent(db.username) === `postgres.${expected}`;
    if (
      !['postgres:', 'postgresql:'].includes(db.protocol) ||
      (!direct && !pooler) ||
      storage.hostname !== `${expected}.supabase.co` ||
      storage.protocol !== 'https:'
    ) {
      throw new Error('Wrong project');
    }
  } catch {
    throw new Error(
      'Refusing API startup outside the bound Supabase TEST project',
    );
  }
  if (
    String(env.FACE_V2_AI_ENABLED).toLowerCase() === 'false' ||
    !env.FACE_V2_MODEL_DIR ||
    !env.FACE_V2_PYTHON_PATH
  ) {
    throw new Error('Camera TEST deployment requires its Python/model runtime');
  }
  if (
    env.FACE_STORAGE_PROVIDER !== 'supabase' ||
    !env.FACE_STORAGE_SERVICE_ROLE_KEY?.trim()
  ) {
    throw new Error(
      'Camera TEST deployment requires configured private Supabase storage',
    );
  }
  return {
    ...env,
    NODE_ENV: 'production',
    API_PORT: port,
    FACE_V2_AI_ENABLED: 'true',
    FACE_V2_WARMUP_ON_BOOT: 'false',
  };
}

async function main() {
  Object.assign(process.env, prepareEnvironment(process.env));
  startupStage = 'module-loading';
  require('reflect-metadata');
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require(path.join(__dirname, 'dist/app.module'));
  const { setupApp } = require(path.join(__dirname, 'dist/config/setup-app'));
  const { DatabaseService } = require(
    path.join(__dirname, 'dist/modules/database/database.module'),
  );
  const { PythonBuffaloMEmbeddingProvider } = require(
    path.join(
      __dirname,
      'dist/modules/face-recognition/v2/python-buffalo-m-embedding.provider',
    ),
  );
  startupStage = 'app-bootstrap';
  const app = await NestFactory.create(AppModule, {
    logger: ['warn', 'error'],
  });
  try {
    setupApp(app);
    startupStage = 'database';
    console.log('Camera TEST: checking database TLS.');
    await app.get(DatabaseService).client.$queryRaw`SELECT 1`;
    startupStage = 'onnx-warmup';
    console.log('Camera TEST: warming ONNX worker.');
    await app.get(PythonBuffaloMEmbeddingProvider).warmup();
    startupStage = 'listen';
    await app.listen(Number(process.env.API_PORT), '0.0.0.0');
    console.log(
      'Camera TEST API ready: database connected and ONNX worker warmed.',
    );
  } catch (error) {
    await app.close();
    throw error;
  }
}

module.exports = { prepareEnvironment };
if (require.main === module) {
  main().catch((error) => {
    const safe = (value) =>
      typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
        ? value
        : null;
    console.error(
      JSON.stringify({
        startupFailed: true,
        stage: startupStage,
        name: safe(error?.name),
        code: safe(error?.code),
        causeCode: safe(error?.cause?.code),
      }),
    );
    process.exitCode = 1;
  });
}
