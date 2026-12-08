const bcrypt = require('bcryptjs');
const { query, getClient } = require('../config/db');
const { withTransaction } = require('../config/transaction');
const { gerarAccessToken, gerarRefreshToken, hashToken } = require('../config/jwt');
const { UnauthorizedError, NotFoundError, ValidationError } =require('../errors/AppError');
const auditService = require('../services/auditService');
const { validarAcessoConta } = require('../services/acessoService');
const { registrarFalhaLogin, limparFalhasLogin } = require('../middlewares/rateLimiter');

const SALT_ROUNDS = 12;
// Hash bcrypt (cost 12) pré-calculado, só para equalizar tempo quando o e-mail não existe.
// Não corresponde a nenhuma senha real; evita bcrypt.hashSync (bloqueante) no carregamento do módulo.
const DUMMY_BCRYPT_HASH = '$2a$12$IJeVus/S4wE2hqjqcfw1D.rsupwYoRrwOaMR3axaTTVkD/0r7vWyS';
// Mesma mensagem para e-mail inexistente, senha errada e conta inativa, sem revelar qual deles ocorreu.
// Quanto tempo depois da troca o mesmo refresh token ainda pode ser reenviado (resposta perdida na rede).
const JANELA_REENVIO_REFRESH_S = 120;
const MENSAGEM_CREDENCIAIS_INVALIDAS ='E-mail ou senha incorretos. Confira os dados ou fale com o administrador da sua empresa.';

// Apaga só os refresh tokens vencidos do usuário (no login e no logout). Os revogados ainda no prazo
// ficam: são eles que denunciam o reuso de um token roubado (sessaoComprometida no refresh).
async function apagarRefreshVencidos(usuarioId) {
  await query('DELETE FROM refresh_tokens WHERE usuario_id = $1 AND expira_em < NOW()', [usuarioId]);
}

/**
 * POST /api/auth/login
 * Autentica email + senha, retorna tokens + dados do usuário e empresa
 * SEM backdoors, SEM senhas demo padrão.
 */
async function login(req, res, next) {
  try {
    const { email, senha } = req.body;
    const emailNorm = email.toLowerCase().trim();

    const result = await query(
      `SELECT u.id, u.nome, u.email, u.senha_hash, u.papel, u.ativo, u.must_change_password, u.empresa_id,
              e.nome AS empresa_nome, e.plano, e.trial_expira_em, e.status, e.excluida_em, u.versao_sessao
       FROM usuarios u
       JOIN empresas e ON e.id = u.empresa_id
       WHERE u.email = $1`,
      [emailNorm]
    );

    const usuario = result.rows[0] || null;
    const senhaValida = await bcrypt.compare(senha, usuario?.senha_hash || DUMMY_BCRYPT_HASH);

    if (!usuario || !senhaValida || usuario.ativo === false) {
      throw new UnauthorizedError(MENSAGEM_CREDENCIAIS_INVALIDAS, 'CREDENCIAIS_INVALIDAS');
    }

    validarAcessoConta(usuario);
    limparFalhasLogin(emailNorm);
    // Gerar tokens
    const accessToken = gerarAccessToken({ id: usuario.id, empresa_id: usuario.empresa_id, versao_sessao: usuario.versao_sessao || 1 });
    const { token: rawRefreshToken, expiraEm } = gerarRefreshToken();
    const tokenHash = hashToken(rawRefreshToken);

    // Salvar hash do refresh token no banco
    await apagarRefreshVencidos(usuario.id);
    await query(
      `INSERT INTO refresh_tokens (usuario_id, token_hash, expira_em)
       VALUES ($1, $2, $3)`,
      [usuario.id, tokenHash, expiraEm]
    );

    // Auditoria: login com sucesso
    await auditService.registrarForaDaTransacao(req.auditContext || {}, {
      escopo: 'seguranca',
      empresaId: usuario.empresa_id,
      atorTipo: 'usuario_empresa',
      atorId: usuario.id,
      atorPapel: usuario.papel,
      atorRotulo: usuario.email,
      acao: 'login_sucesso',
      entidade: 'sessao',
      entidadeId: usuario.id,
      resultado: 'sucesso',
      eventoChave: `login_${Date.now()}`
    });

    res.json({
      success: true,
      data: {
        accessToken,
        refreshToken: rawRefreshToken,
        mustChangePassword: Boolean(usuario.must_change_password),
        usuario: {
          id: usuario.id,
          nome: usuario.nome,
          email: usuario.email,
          papel: usuario.papel,
          ativo: usuario.ativo,
          mustChangePassword: Boolean(usuario.must_change_password)
        },
        empresa: {
          id: usuario.empresa_id,
          nome: usuario.empresa_nome,
          plano: usuario.plano
        }
      }
    });
  } catch (err) {
    // Auditoria: login falhou (credenciais inválidas, usuário desativado)
    if (err.code === 'CREDENCIAIS_INVALIDAS') {
      registrarFalhaLogin(req.body?.email);
      try {
        await auditService.registrarForaDaTransacao(req.auditContext || {}, {
          escopo: 'seguranca',
          atorTipo: 'anonimo',
          acao: 'login_falha',
          entidade: 'sessao',
          resultado: 'falha',
          codigoErro: err.code,
          metadados: { email_tentado: req.body?.email?.toLowerCase?.()?.trim?.() || 'desconhecido' },
          eventoChave: `login_falha_${Date.now()}`
        });
      } catch { /* Auditoria não deve bloquear resposta */ }
    }
    next(err);
  }
}

/**
 * POST /api/auth/refresh
 * Renova access token com rotação atômica (transação + lock da linha) e detecção de reutilização
 */
async function refresh(req, res, next) {
  let client;
  let emTransacao = false;
  try {
    const { refreshToken } = req.body;
    const tokenHash = hashToken(refreshToken);

    client = await getClient();
    await client.query('BEGIN');
    emTransacao = true;

    // FOR UPDATE serializa requisições concorrentes com o mesmo refresh token
    const result = await client.query(
      `SELECT rt.id, rt.usuario_id, rt.revogado, rt.expira_em, rt.substituido_por,
              rt.substituido_em > NOW() - make_interval(secs => $2) AS reenvio_na_janela,
              u.empresa_id, u.papel, u.nome, u.email, u.ativo, u.must_change_password, u.versao_sessao,
              e.status, e.plano, e.trial_expira_em, e.excluida_em
       FROM refresh_tokens rt
       JOIN usuarios u ON u.id = rt.usuario_id
       JOIN empresas e ON e.id = u.empresa_id
       WHERE rt.token_hash = $1
       FOR UPDATE OF rt`,
      [tokenHash, JANELA_REENVIO_REFRESH_S]
    );

    if (result.rows.length === 0) {
      throw new UnauthorizedError('Refresh token inválido ou não reconhecido.', 'REFRESH_INVALIDO');
    }

    const row = result.rows[0];
    validarAcessoConta(row);

    // Reutilização de token já consumido/revogado (Theft Detection): revoga tudo e confirma a revogação
    const sessaoComprometida = async (motivo) => {
      await client.query('UPDATE refresh_tokens SET revogado = TRUE WHERE usuario_id = $1', [row.usuario_id]);
      // Invalida também os access tokens já emitidos (a versão da sessão sobe na mesma transação).
      await client.query('UPDATE usuarios SET versao_sessao = versao_sessao + 1 WHERE id = $1', [row.usuario_id]);
      await client.query('COMMIT');
      emTransacao = false;
      try {
        await auditService.registrarForaDaTransacao(req.auditContext || {}, {
          escopo: 'seguranca',
          empresaId: row.empresa_id,
          atorTipo: 'usuario_empresa',
          atorId: row.usuario_id,
          atorPapel: row.papel,
          atorRotulo: row.email,
          acao: 'sessao_comprometida',
          entidade: 'sessao',
          entidadeId: row.usuario_id,
          resultado: 'falha',
          codigoErro: 'SESSAO_COMPROMETIDA',
          metadados: { motivo },
          eventoChave: `theft_${Date.now()}`
        });
      } catch { /* Auditoria não deve bloquear resposta nem desfazer a revogação */ }
      throw new UnauthorizedError(
        'Violação de segurança detectada: tentativa de reutilização de token. Todas as sessões foram invalidadas.',
        'SESSAO_COMPROMETIDA'
      );
    };

    // Reenvio tolerado: a resposta da troca se perdeu (4G fraco) e o cliente manda o mesmo token de novo.
    // Só vale logo após a troca e se o substituto ainda não foi usado; senão é reuso (roubo).
    let substitutoNaoUsado = null;
    if (row.revogado) {
      if (row.reenvio_na_janela && row.substituido_por) {
        substitutoNaoUsado = (await client.query(
          'SELECT id FROM refresh_tokens WHERE token_hash = $1 AND usuario_id = $2 AND revogado = FALSE FOR UPDATE',
          [row.substituido_por, row.usuario_id]
        )).rows[0] || null;
      }
      if (!substitutoNaoUsado) {
        await sessaoComprometida('Reutilização de refresh token revogado, todas as sessões invalidadas.');
      }
    }

    if (row.ativo === false) {
      throw new UnauthorizedError('Usuário desativado.', 'USUARIO_DESATIVADO');
    }

    if (new Date() > new Date(row.expira_em)) {
      throw new UnauthorizedError('Refresh token expirado.', 'TOKEN_EXPIRADO');
    }

    const { token: novoRefreshTokenRaw, expiraEm } = gerarRefreshToken();
    const novoTokenHash = hashToken(novoRefreshTokenRaw);

    if (substitutoNaoUsado) {
      // O substituto nunca chegou ao cliente: é revogado sem janela própria (se aparecer depois, é roubo)
      // e o token reenviado passa a apontar para o novo. A janela segue contando da primeira troca.
      await client.query('UPDATE refresh_tokens SET revogado = TRUE WHERE id = $1', [substitutoNaoUsado.id]);
      await client.query('UPDATE refresh_tokens SET substituido_por = $2 WHERE id = $1', [row.id, novoTokenHash]);
      await auditService.registrar(client, req.auditContext || {}, {
        escopo: 'seguranca',
        empresaId: row.empresa_id,
        atorTipo: 'usuario_empresa',
        atorId: row.usuario_id,
        atorPapel: row.papel,
        atorRotulo: row.email,
        acao: 'refresh_reenvio_tolerado',
        entidade: 'sessao',
        entidadeId: row.usuario_id,
        eventoChave: `refresh_reenvio_${row.id}`
      });
    } else {
      // Consumo condicional (single-use): só uma requisição consegue passar de FALSE para TRUE
      const consumo = await client.query(
        `UPDATE refresh_tokens SET revogado = TRUE, substituido_por = $2, substituido_em = NOW()
         WHERE id = $1 AND revogado = FALSE RETURNING id`,
        [row.id, novoTokenHash]
      );
      if (!consumo.rows || consumo.rows.length === 0) {
        await sessaoComprometida('Refresh token consumido por outra requisição concorrente, todas as sessões invalidadas.');
      }
    }

    await client.query(
      `INSERT INTO refresh_tokens (usuario_id, token_hash, expira_em)
       VALUES ($1, $2, $3)`,
      [row.usuario_id, novoTokenHash, expiraEm]
    );

    await client.query('COMMIT');
    emTransacao = false;

    const novoAccessToken = gerarAccessToken({
      id: row.usuario_id,
      empresa_id: row.empresa_id,
      versao_sessao: row.versao_sessao || 1
    });

    res.json({
      success: true,
      data: {
        accessToken: novoAccessToken,
        refreshToken: novoRefreshTokenRaw
      }
    });
  } catch (err) {
    if (client && emTransacao) await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    if (client) client.release();
  }
}

/**
 * POST /api/auth/logout
 * Invalida o refresh token atual e remove tokens expirados
 */
async function logout(req, res, next) {
  try {
    const { refreshToken } = req.body || {};

    if (refreshToken) {
      const tokenHash = hashToken(refreshToken);
      await query('UPDATE refresh_tokens SET revogado = TRUE WHERE token_hash = $1', [tokenHash]);
    }

    if (req.usuario && req.usuario.id) {
      await apagarRefreshVencidos(req.usuario.id);

      // Auditoria: logout
      try {
        await auditService.registrarForaDaTransacao(req.auditContext || {}, {
          escopo: 'seguranca',
          empresaId: req.usuario.empresa_id,
          atorTipo: 'usuario_empresa',
          atorId: req.usuario.id,
          atorPapel: req.usuario.papel,
          atorRotulo: req.usuario.email,
          acao: 'logout',
          entidade: 'sessao',
          entidadeId: req.usuario.id,
          resultado: 'sucesso',
          eventoChave: `logout_${Date.now()}`
        });
      } catch { /* Auditoria não deve bloquear resposta */ }
    }

    res.json({
      success: true,
      message: 'Sessão encerrada com sucesso.'
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/auth/me
 * Retorna dados completos do usuário autenticado para restauração de sessão
 */
async function me(req, res, next) {
  try {
    res.json({
      success: true,
      data: {
        usuario: {
          id: req.usuario.id,
          nome: req.usuario.nome,
          email: req.usuario.email,
          papel: req.usuario.papel,
          ativo: req.usuario.ativo,
          mustChangePassword: Boolean(req.usuario.must_change_password)
        },
        empresa: {
          id: req.usuario.empresa_id,
          nome: req.usuario.empresa_nome,
          plano: req.usuario.plano
        }
      }
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PUT /api/auth/senha
 * Altera a senha do usuário e desativa a flag must_change_password
 */
async function alterarSenha(req, res, next) {
  try {
    const { senhaAtual, novaSenha } = req.body;
    await withTransaction(async (client) => {
      const result = await client.query(
        'SELECT senha_hash, must_change_password FROM usuarios WHERE id = $1 FOR UPDATE',
        [req.usuario.id]
      );
      if (result.rows.length === 0) {
        throw new NotFoundError('Usuário não encontrado.', 'USUARIO_NAO_ENCONTRADO');
      }

      const senhaValida = await bcrypt.compare(senhaAtual, result.rows[0].senha_hash);
      if (!senhaValida) {
        throw new UnauthorizedError('A senha atual fornecida está incorreta.', 'SENHA_INCORRETA');
      }
      if (novaSenha === senhaAtual) {
        throw new ValidationError('A nova senha deve ser diferente da senha atual.', [
          { campo: 'novaSenha', mensagem: 'A nova senha deve ser diferente da senha atual.' }
        ]);
      }

      const novoHash = await bcrypt.hash(novaSenha, SALT_ROUNDS);
      await client.query(
        `UPDATE usuarios
         SET senha_hash = $1, must_change_password = FALSE,
             versao_sessao = versao_sessao + 1, atualizado_em = NOW()
         WHERE id = $2`,
        [novoHash, req.usuario.id]
      );
      await client.query('UPDATE refresh_tokens SET revogado = TRUE WHERE usuario_id = $1', [req.usuario.id]);
      await auditService.registrar(client, req.auditContext || {}, {
        escopo: 'seguranca',
        empresaId: req.usuario.empresa_id,
        atorTipo: 'usuario_empresa',
        atorId: req.usuario.id,
        atorPapel: req.usuario.papel,
        atorRotulo: req.usuario.email,
        acao: 'senha_alterada',
        entidade: 'usuario',
        entidadeId: req.usuario.id,
        resultado: 'sucesso',
        metadados: { was_must_change: Boolean(result.rows[0]?.must_change_password) },
        eventoChave: `senha_${Date.now()}`
      });
    });

    res.json({
      success: true,
      message: 'Senha alterada com sucesso. Entre novamente para continuar.'
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  login,
  refresh,
  logout,
  me,
  alterarSenha
};
