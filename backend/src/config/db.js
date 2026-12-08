const pg = require('pg');
const { AppError } = require('../errors/AppError');

// Dados em memória são exclusivos dos testes. Nunca substituem o banco operacional.
const isTest = process.env.NODE_ENV === 'test';
// NODE_ENV=test na Vercel trocaria o Postgres por memória e desligaria os limites: toda gravação sumiria
// sem erro. Melhor a função cair de vez (500 e /health fora) do que "funcionar" perdendo dados.
if (isTest && process.env.VERCEL) {
  throw new Error('NODE_ENV=test não é permitido na Vercel: o banco viraria dados em memória.');
}
const mockDb = isTest ? require('./mockDb') : null;
// Detectar necessidade de SSL para bancos gerenciados na nuvem (Neon, Supabase, Vercel Postgres, AWS RDS)
const isRemoteUrl =
  Boolean(process.env.DATABASE_URL) &&
  !process.env.DATABASE_URL.includes('localhost') &&
  !process.env.DATABASE_URL.includes('127.0.0.1');

const useSsl =
  process.env.DATABASE_SSL === 'true' ||
  isRemoteUrl ||
  (process.env.NODE_ENV === 'production' &&
    process.env.DB_HOST &&
    !['localhost', '127.0.0.1'].includes(process.env.DB_HOST));

const ssl = useSsl
  ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true' }
  : undefined;

const pool = isTest
  ? null
  : new pg.Pool({
      ...(process.env.DATABASE_URL
        ? { connectionString: process.env.DATABASE_URL }
        : {
            host: process.env.DB_HOST || 'localhost',
            port: Number(process.env.DB_PORT || 5432),
            database: process.env.DB_NAME || 'estoque_db',
            user: process.env.DB_USER || 'postgres',
            password: process.env.DB_PASSWORD
          }),
      ssl,
      max: Number(process.env.DB_POOL_MAX || (process.env.VERCEL ? 3 : 10)),
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 5000
    });

// Registra só código e nome do erro (a mensagem do driver pode trazer host/usuário): sem isso, falha de banco
// (28P01 senha rotacionada, ENOTFOUND host errado) vira 503 genérico sem nada nos logs.
function logarFalhaBanco(error) {
  console.error('[DB] Falha de banco:', error?.code || error?.name || 'erro');
}

function databaseError(error) {
  const unavailable = [
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    '28P01',
    '3D000',
    '57P01'
  ];
  if (
    unavailable.includes(error.code) ||
    /^08/.test(error.code || '') ||
    /timeout|connection terminated/i.test(error.message)
  ) {
    logarFalhaBanco(error);
    return new AppError(
      'Banco de dados indisponível. Contate a administração para restabelecer o acesso.',
      503,
      'BANCO_INDISPONIVEL'
    );
  }
  return error;
}

if (pool) {
  // Só código e mensagem do erro: a mensagem do driver não carrega a string de conexão nem a senha.
  pool.on('error', (error) =>
    console.error('[DB] Conexão PostgreSQL interrompida:', error?.code || error?.name || 'erro', error?.message || '')
  );
}

async function query(text, params) {
  if (isTest) return mockDb.executeMockQuery(text, params);
  try {
    return await pool.query(text, params);
  } catch (error) {
    throw databaseError(error);
  }
}

async function getClient() {
  if (isTest) return mockDb.getMockClient();
  try {
    return await pool.connect();
  } catch (error) {
    throw databaseError(error);
  }
}

module.exports = { pool, query, getClient };
