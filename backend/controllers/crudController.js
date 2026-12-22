const prisma = require('../lib/prisma');
const { ApiError, NotFoundError, ValidationError } = require('../lib/errors');

function toId(value) {
  try { return BigInt(value); } catch { throw new ValidationError('id must be an integer'); }
}

function makeCrud({ model, idField, fields, requiredFields = [], searchFields = [], statusField, responseSelect }) {
  const pick = (body) => Object.fromEntries(Object.entries(body).filter(([key]) => fields.includes(key)));
  const directCompanyModels = new Set(['company', 'factory', 'department', 'employee', 'customer', 'vendor']);
  function scope(req) {
    if (req.companyId == null) throw new ApiError(403, 'Company access required');
    if (directCompanyModels.has(model)) return { company_id: req.companyId };
    if (model === 'users') return { employee: { company_id: req.companyId } };
    if (model === 'warehouse') return { factory: { company_id: req.companyId } };
    if (model === 'inventory_lot' || model === 'stock_movement') return { warehouse: { factory: { company_id: req.companyId } } };
    if (['role', 'permission', 'item_category', 'inventory_item'].includes(model)) return {};
    throw new ApiError(403, 'Company ownership is not configured');
  }
  function recordScope(req) { return { [idField]: toId(req.params.id), AND: [scope(req)] }; }
  async function writeData(req, creating) {
    const data = pick(req.body || {});
    scope(req);
    if (model === 'company' || ['users', 'role', 'permission', 'item_category', 'inventory_item'].includes(model)) {
      if (!req.permissions.has('*')) throw new ApiError(403, 'Controlled administration required');
      if (model === 'company' && creating) throw new ApiError(403, 'Company provisioning required');
      if (model === 'users' && creating) throw new ApiError(403, 'User provisioning required');
    }
    if (directCompanyModels.has(model)) {
      if (data.company_id != null && toId(data.company_id) !== req.companyId) throw new ApiError(403, 'Company access denied');
      if (creating) data.company_id = req.companyId;
      else delete data.company_id;
    }
    const references = { employee: ['factory', 'department'], warehouse: ['factory'], inventory_lot: ['warehouse'], stock_movement: ['warehouse'] };
    for (const related of references[model] || []) {
      const key = related + '_id';
      if (data[key] == null) continue;
      const where = related === 'warehouse' ? { factory: { company_id: req.companyId } } : { company_id: req.companyId };
      if (!await prisma[related].findFirst({ where: { [key]: toId(data[key]), ...where } })) throw new NotFoundError(related);
    }
    if (model === 'stock_movement' && data.lot_id != null) {
      const lot = await prisma.inventory_lot.findFirst({ where: { lot_id: toId(data.lot_id), warehouse: { factory: { company_id: req.companyId } } } });
      if (!lot) throw new NotFoundError('inventory lot');
      if (data.warehouse_id != null && toId(data.warehouse_id) !== lot.warehouse_id) throw new ValidationError('Lot must belong to the selected warehouse');
    }
    return data;
  }
  const selected = (args) => responseSelect ? { ...args, select: responseSelect } : args;
  return {
    list: async (req, res) => {
      const page = Math.max(Number(req.query.page) || 1, 1);
      const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 25, 1), 100);
      const where = scope(req);
      if (req.query.status && statusField) where[statusField] = req.query.status;
      if (req.query.search && searchFields.length) where.OR = searchFields.map((field) => ({ [field]: { contains: req.query.search, mode: 'insensitive' } }));
      const [data, total] = await prisma.$transaction([
        prisma[model].findMany(selected({ where, skip: (page - 1) * pageSize, take: pageSize, orderBy: { [idField]: 'desc' } })),
        prisma[model].count({ where })
      ]);
      res.json({ success: true, data, meta: { page, pageSize, total, pageCount: Math.ceil(total / pageSize) } });
    },
    get: async (req, res) => {
      const data = await prisma[model].findUnique(selected({ where: recordScope(req) }));
      if (!data) throw new NotFoundError(model);
      res.json({ success: true, data });
    },
    create: async (req, res) => {
      const missing = requiredFields.filter((field) => field !== 'company_id' && (req.body[field] === undefined || req.body[field] === null));
      if (missing.length) throw new ValidationError('Required fields are missing', { fields: missing });
      const data = await prisma[model].create(selected({ data: await writeData(req, true) }));
      res.status(201).json({ success: true, data });
    },
    update: async (req, res) => {
      const data = await prisma[model].update(selected({ where: recordScope(req), data: await writeData(req, false) }));
      res.json({ success: true, data });
    },
    remove: async (req, res) => {
      await writeData(req, false);
      await prisma[model].delete({ where: recordScope(req) });
      res.status(204).end();
    }
  };
}

module.exports = makeCrud;