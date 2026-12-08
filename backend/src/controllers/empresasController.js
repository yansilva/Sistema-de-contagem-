const bcrypt = require('bcryptjs');
const { withTransaction } = require('../config/transaction');
const auditService = require('../services/auditService');
const { ConflictError } = require('../errors/AppError');

const SALT_ROUNDS = 12;

// Empresas só nascem por aqui (POST /api/empresas, super admin). Não há cadastro público.
// Provisionamento de plataforma: não emite sessão em nome do administrador criado.
async function provisionar(req, res, next) {
  try {
    const { empresa_nome, nome, email, senha } = req.body;
    const emailNorm = email.toLowerCase().trim();
    const senhaHash = await bcrypt.hash(senha, SALT_ROUNDS);
    const { empresa, usuario } = await withTransaction(async (client) => {
      const usuarioExistente = await client.query('SELECT id FROM usuarios WHERE email = $1', [
        emailNorm
      ]);
      if (usuarioExistente.rows.length) {
        throw new ConflictError('Este email já está cadastrado no sistema.', 'EMAIL_EXISTENTE');
      }
      const empresaExistente = await client.query(
        'SELECT id FROM empresas WHERE email_contato = $1',
        [emailNorm]
      );
      if (empresaExistente.rows.length) {
        throw new ConflictError(
          'Já existe uma empresa com este email de contato.',
          'EMPRESA_EXISTENTE'
        );
      }
      const empresaResult = await client.query(
        `INSERT INTO empresas (nome, email_contato, plano, status, tipo)
         VALUES ($1, $2, $3, 'ativa', 'cliente') RETURNING id, nome, plano, status, tipo`,
        [empresa_nome.trim(), emailNorm, 'ativo']
      );
      const novaEmpresa = empresaResult.rows[0];
      const usuarioResult = await client.query(
        `INSERT INTO usuarios (empresa_id, nome, email, senha_hash, papel, ativo, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, nome, email, papel, ativo, must_change_password`,
        [novaEmpresa.id, nome.trim(), emailNorm, senhaHash, 'administrador', true, true]
      );
      const novoUsuario = usuarioResult.rows[0];
      await auditService.registrar(client, req.auditContext, {
        escopo: 'plataforma',
        empresaAfetadaId: novaEmpresa.id,
        atorTipo: 'usuario_plataforma',
        atorId: req.usuario.id,
        atorPapel: req.usuario.papel,
        atorRotulo: req.usuario.email,
        acao: 'empresa_criada',
        entidade: 'empresa',
        entidadeId: novaEmpresa.id,
        dadosNovos: { nome: novaEmpresa.nome, administrador_id: novoUsuario.id },
        eventoChave: 'empresa_criada'
      });
      return { empresa: novaEmpresa, usuario: novoUsuario };
    });
    res.status(201).json({
      success: true,
      data: {
        empresa,
        usuario: {
          id: usuario.id,
          nome: usuario.nome,
          email: usuario.email,
          papel: usuario.papel,
          mustChangePassword: true
        }
      }
    });
  } catch (error) {
    next(error);
  }
}

module.exports = { provisionar,
  ...require('./empresasLeituraController'),
  ...require('./empresasAdminController') };
