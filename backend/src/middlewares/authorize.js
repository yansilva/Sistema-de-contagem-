const { UnauthorizedError, ForbiddenError } = require('../errors/AppError');

// Única lista de papéis de administrador de empresa. 'gestor' e 'admin' são nomes antigos que o CHECK do banco
// ainda aceita (nenhum usuário os tem hoje). Permissão, "último admin" e contagens leem daqui para não divergir.
const PAPEIS_ADMIN_EMPRESA = Object.freeze(['administrador', 'gestor', 'admin']);

function ehAdminEmpresa(papel) {
  return PAPEIS_ADMIN_EMPRESA.includes(String(papel || '').toLowerCase());
}

/**
 * Middleware para exigir papéis específicos (RBAC)
 * @param  {...string} rolesPermitidas - Lista de papéis autorizados (case-insensitive)
 */
function requireRole(...rolesPermitidas) {
  const permitidos = rolesPermitidas.map((r) => r.toLowerCase());

  return (req, res, next) => {
    if (!req.usuario) {
      return next(new UnauthorizedError('Autenticação necessária.', 'NAO_AUTENTICADO'));
    }

    const papelAtual = (req.usuario.papel || '').toLowerCase();
    if (!permitidos.includes(papelAtual)) {
      return next(
        new ForbiddenError(
          'Permissão negada. Seu papel de usuário não autoriza esta operação.',
          'ACESSO_NEGADO_PAPEL'
        )
      );
    }

    next();
  };
}

/**
 * Middleware para exigir perfil administrativo (administrador da empresa ou super_admin)
 */
function requireAdmin(req, res, next) {
  if (!req.usuario) {
    return next(new UnauthorizedError('Autenticação necessária.', 'NAO_AUTENTICADO'));
  }

  const papel = (req.usuario.papel || '').toLowerCase();
  const isAdmin = ehAdminEmpresa(papel) || papel === 'super_admin';

  if (!isAdmin) {
    return next(
      new ForbiddenError(
        'Permissão restrita. Apenas administradores podem realizar esta ação.',
        'ACESSO_RESTRITO_GESTOR'
      )
    );
  }

  next();
}

/**
 * Middleware para exigir perfil exclusivo de plataforma (super_admin)
 */
function requireSuperAdmin(req, res, next) {
  if (!req.usuario) {
    return next(new UnauthorizedError('Autenticação necessária.', 'NAO_AUTENTICADO'));
  }

  const papel = (req.usuario.papel || '').toLowerCase();
  if (papel !== 'super_admin') {
    return next(
      new ForbiddenError(
        'Permissão restrita à gestão da plataforma (super_admin).',
        'ACESSO_RESTRITO_PLATAFORMA'
      )
    );
  }

  next();
}

module.exports = {
  PAPEIS_ADMIN_EMPRESA,
  ehAdminEmpresa,
  requireRole,
  requireAdmin,
  requireSuperAdmin
};
