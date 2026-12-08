const express = require('express');
const router = express.Router();
const auth = require('../middlewares/auth');
const { requireAdmin: gestor } = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const {
  listar,
  listarFornecedores,
  criar,
  editar,
  desativar,
  reativar,
  importar
} = require('../controllers/produtosController');
const {
  listarProdutosQuerySchema,
  criarProdutoSchema,
  editarProdutoSchema,
  idParamSchema,
  importarProdutosSchema
} = require('../validators/schemas');

// Todas as rotas de produtos exigem autenticação; o auth fixa req.empresaId pela empresa do usuário
router.use(auth);

// GET /api/produtos — listar produtos com paginação, busca e filtros
router.get('/', validate(listarProdutosQuerySchema), listar);

// GET /api/produtos/fornecedores — lista fornecedores únicos
router.get('/fornecedores', listarFornecedores);

// POST /api/produtos — criar produto (gestor only)
router.post('/', gestor, validate(criarProdutoSchema), criar);

// POST /api/produtos/importar — importar catálogo com suporte a modos mesclar/substituir (gestor only)
router.post('/importar', gestor, validate(importarProdutosSchema), importar);

// POST /api/produtos/:id/reativar — reativar produto excluído pelo SKU (gestor only)
router.post('/:id/reativar', gestor, validate(idParamSchema), reativar);

// PUT /api/produtos/:id — editar produto (gestor only)
router.put('/:id', gestor, validate(editarProdutoSchema), editar);

// DELETE /api/produtos/:id — desativar produto (gestor only)
router.delete('/:id', gestor, validate(idParamSchema), desativar);

module.exports = router;
