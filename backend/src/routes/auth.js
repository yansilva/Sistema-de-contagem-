const express = require('express');
const router = express.Router();
const {
  login,
  refresh,
  logout,
  me,
  alterarSenha,
  registro
} = require('../controllers/authController');
const auth = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const { loginLimiter, recoveryLimiter, loginEmailLimiter } = require('../middlewares/rateLimiter');
const { loginSchema, refreshSchema, alterarSenhaSchema, registroSchema, confirmarRecuperacaoSchema } = require('../validators/schemas');
const passwordReset = require('../controllers/passwordResetController');

router.get('/recuperacao/status', passwordReset.status);
router.post('/recuperacao/confirmar', recoveryLimiter, validate(confirmarRecuperacaoSchema), passwordReset.confirmar);

// POST /api/auth/registro — Onboarding inicial da empresa + primeiro administrador
router.post('/registro', loginLimiter, validate(registroSchema), registro);

// POST /api/auth/login — autenticar email e senha
router.post('/login', loginLimiter, validate(loginSchema), loginEmailLimiter, login);

// POST /api/auth/refresh — renovar access token com rotação de refresh token
// Sem loginLimiter: o refresh é automático (a cada token vencido) e o apiLimiter geral de /api já o limita.
router.post('/refresh', validate(refreshSchema), refresh);

// POST /api/auth/logout — invalidar refresh token
router.post('/logout', auth, logout);

// GET /api/auth/me — restaurar sessão do usuário autenticado
router.get('/me', auth, me);

// PUT /api/auth/senha — alterar senha do usuário autenticado
router.put('/senha', auth, validate(alterarSenhaSchema), alterarSenha);

module.exports = router;
