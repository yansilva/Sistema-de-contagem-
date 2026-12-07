const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('./docs/swagger.json');
const { apiLimiter } = require('./middlewares/rateLimiter');
const auditContext = require('./middlewares/auditContext');
const errorHandler = require('./middlewares/errorHandler');
const { pool } = require('./config/db');

// Rotas
const authRoutes = require('./routes/auth');
const empresasRoutes = require('./routes/empresas');
const usuariosRoutes = require('./routes/usuarios');
const produtosRoutes = require('./routes/produtos');
const estoqueRoutes = require('./routes/estoque');
const contagensRoutes = require('./routes/contagens');
const relatoriosRoutes = require('./routes/relatorios');
const atividadesRoutes = require('./routes/atividades');

// CSRF Defense: API stateless via JWT no header Authorization; cookies de sessão não utilizados (imune a CSRF por design).
// nosemgrep: rules.javascript.express.security.audit.express-check-csurf-middleware-usage.express-check-csurf-middleware-usage, express-check-csurf-middleware-usage
// nosem: rules.javascript.express.security.audit.express-check-csurf-middleware-usage.express-check-csurf-middleware-usage, express-check-csurf-middleware-usage
const app = express(); // nosemgrep // nosem

// Confia em proxy reverso (Vercel edge routers, Nginx, Cloudflare)
if (process.env.VERCEL || process.env.TRUST_PROXY === 'true') {
  app.set('trust proxy', 1);
}

// ===== MIDDLEWARES GLOBAIS =====

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://cdnjs.cloudflare.com'],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://cdn.jsdelivr.net', 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null
      }
    },
    crossOriginEmbedderPolicy: false
  })
);

// CORS Defense: allowlist exata (CORS_ALLOWED_ORIGINS, separada por vírgula) + localhost fora de produção.
// Sem curinga, sem sufixo .vercel.app e sem credentials (a API usa Bearer token, não cookies).
// O frontend é servido pela própria API (mesma origem), então produção normalmente não precisa de CORS.
const LOCALHOST_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
function origemPermitida(origin) {
  const lista = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (lista.includes(origin)) return true;
  return process.env.NODE_ENV !== 'production' && LOCALHOST_ORIGIN.test(origin);
}
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // chamadas sem Origin (curl, servidor a servidor, mesma origem)
      callback(null, origemPermitida(origin));
    },
    credentials: false
  })
);

// JSON parser (limite de 5MB para importações)
app.use(express.json({ limit: '5mb' }));

// Contexto de auditoria e rastreabilidade (request_id, operacao_id, IP e User-Agent)
app.use(auditContext);

// Rate limiting geral nas rotas da API
app.use('/api', apiLimiter);

// ===== DOCUMENTAÇÃO SWAGGER / OPENAPI =====
// Exposta só fora de produção (avaliado por requisição); em produção responde 404.
app.use(
  '/api/docs',
  (req, res, next) => {
    if (process.env.NODE_ENV === 'production') {
      return res.status(404).json({ success: false, message: 'Endpoint não encontrado.', code: 'ROTA_NAO_ENCONTRADA' });
    }
    next();
  },
  swaggerUi.serve,
  swaggerUi.setup(swaggerDocument, {
    customSiteTitle: 'Inventory Management System — API Docs'
  })
);

// ===== SERVIR FRONTEND ESTÁTICO =====
app.use(
  express.static(path.join(__dirname, '../../frontend'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      }
    }
  })
);

// ===== HEALTH CHECK =====
const healthHandler = async (req, res) => {
  let dbStatus = 'disconnected';
  try {
    const client = await pool.connect();
    client.release();
    dbStatus = 'connected';
  } catch (error) {
    // Só o código do erro (a mensagem do driver pode trazer host/usuário); mesmo formato de db.js.
    console.error('[DB] Falha de banco:', error?.code || error?.name || 'erro');
    dbStatus = 'unreachable';
  }

  res.status(dbStatus === 'connected' ? 200 : 503).json({
    status: dbStatus === 'connected' ? 'ok' : 'degraded',
    app: 'Inventory Management System',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    database: dbStatus
  });
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

// ===== ROTAS DA API =====
app.use('/api/auth', authRoutes);
app.use('/api/empresas', empresasRoutes);
app.use('/api/auditoria', require('./routes/auditoria'));
app.use('/api/usuarios', usuariosRoutes);
app.use('/api/produtos', produtosRoutes);
app.use('/api/estoque', estoqueRoutes);
app.use('/api/contagens', contagensRoutes);
app.use('/api/relatorios', relatoriosRoutes);
app.use('/api/atividades', atividadesRoutes);

// ===== SPA FALLBACK — qualquer rota não-API retorna o frontend =====
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api')) {
    res.sendFile(path.join(__dirname, '../../frontend/index.html'));
  } else {
    res.status(404).json({
      success: false,
      message: 'Endpoint não encontrado.',
      code: 'ROTA_NAO_ENCONTRADA'
    });
  }
});

// ===== HANDLER CENTRALIZADO DE ERROS =====
app.use(errorHandler);

module.exports = app;
