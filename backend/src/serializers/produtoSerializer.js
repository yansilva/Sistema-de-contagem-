/**
 * Serializador Blindado para Produtos
 * Regra: Funcionário NUNCA recebe estoque_atual em listagens ou buscas.
 */
const { ehAdminEmpresa } = require('../middlewares/authorize');

function isAdministrador(usuario = {}) {
  return ehAdminEmpresa(usuario.papel) || (usuario.papel || '').toLowerCase() === 'super_admin';
}

function serializeProduto(produto, usuario) {
  if (!produto) return null;
  const admin = isAdministrador(usuario);

  const base = {
    id: produto.id,
    codigo: produto.codigo,
    nome: produto.nome,
    fornecedor: produto.fornecedor,
    contagem_em_pecas: produto.contagem_em_pecas === true,
    ativo: produto.ativo,
    criado_em: produto.criado_em,
    atualizado_em: produto.atualizado_em
  };

  if (admin) {
    base.estoque_atual = produto.estoque_atual !== undefined ? produto.estoque_atual : 0;
  }

  return base;
}

function serializeProdutos(produtos = [], usuario) {
  return produtos.map(p => serializeProduto(p, usuario));
}

module.exports = {
  isAdministrador,
  serializeProduto,
  serializeProdutos
};
