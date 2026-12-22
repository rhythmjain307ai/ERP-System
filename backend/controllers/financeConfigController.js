const prisma = require('../lib/prisma');
const { ACCOUNT_TYPES, PURCHASE_ACCOUNT_TYPES, SALES_ACCOUNT_TYPES, validateConfig } = require('../lib/accounting');
const { financeId, assertCompanyAccess, audit, financeJson } = require('../lib/finance');
const { ValidationError, NotFoundError } = require('../lib/errors');

// Readiness reports the same account constraints used by financial posting.
async function readiness(req, res) {
  const companyId = financeId(req.params.companyId, 'companyId');
  assertCompanyAccess(req, companyId);
  const data = await prisma.$transaction(async tx => {
    if (!await tx.company.findUnique({ where: { company_id: companyId } })) throw new NotFoundError('company');
    const config = await tx.company_finance_config.findUnique({ where: { company_id: companyId } });
    const entries = Object.entries(ACCOUNT_TYPES).map(([key, type]) => ({ key, type, accountId: config?.[key + '_account_id'] ?? null }));
    const ids = [...new Set(entries.map(entry => entry.accountId).filter(id => id !== null))];
    const accounts = await tx.chart_of_account.findMany({ where: { company_id: companyId, account_id: { in: ids } } });
    const byId = new Map(accounts.map(account => [account.account_id.toString(), account]));
    const mappings = entries.map(({ key, type, accountId }) => {
      const account = accountId === null ? null : byId.get(accountId.toString());
      const status = accountId === null ? 'MISSING' : !account ? 'INVALID_ACCOUNT' : !account.is_active ? 'INACTIVE' : account.account_type !== type ? 'WRONG_TYPE' : 'READY';
      return { field: key + '_account_id', expected_type: type, status };
    });
    const readyFor = types => mappings.filter(mapping => Object.hasOwn(types, mapping.field.slice(0, -11))).every(mapping => mapping.status === 'READY');
    return { company_id: companyId, configured: Boolean(config), purchase_ready: readyFor(PURCHASE_ACCOUNT_TYPES), sales_ready: readyFor(SALES_ACCOUNT_TYPES), ready: mappings.every(mapping => mapping.status === 'READY'), mappings };
  });
  res.json({ success: true, data: financeJson(data) });
}

async function configure(req, res) {
  const companyId = financeId(req.params.companyId, 'companyId');
  assertCompanyAccess(req, companyId);
  const fields = Object.fromEntries(Object.keys(ACCOUNT_TYPES).map(key => [`${key}_account_id`, financeId(req.body[`${key}_account_id`], `${key}_account_id`)]));
  const data = await prisma.$transaction(async tx => {
    if (!await tx.company.findUnique({ where: { company_id: companyId } })) throw new NotFoundError('company');
    await validateConfig(tx, companyId, fields);
    const old = await tx.company_finance_config.findUnique({ where: { company_id: companyId } });
    const config = await tx.company_finance_config.upsert({ where: { company_id: companyId }, create: { company_id: companyId, ...fields }, update: fields });
    await audit(tx, req.user.user_id, 'FINANCE_CONFIGURED', 'company_finance_config', companyId, old || undefined, config);
    return config;
  });
  res.json({ success: true, data: financeJson(data) });
}
async function mapBank(req, res) {
  const bankId = financeId(req.params.id, 'bank_account_id');
  const accountId = financeId(req.body.gl_account_id, 'gl_account_id');
  const data = await prisma.$transaction(async tx => {
    const bank = await tx.bank_account.findUnique({ where: { bank_account_id: bankId } });
    if (!bank) throw new NotFoundError('bank account');
    assertCompanyAccess(req, bank.company_id);
    const account = await tx.chart_of_account.findUnique({ where: { account_id: accountId } });
    if (!account || !account.is_active || account.account_type !== 'ASSET' || account.company_id !== bank.company_id) throw new ValidationError('Bank GL must be an active ASSET account in the bank company');
    const updated = await tx.bank_account.update({ where: { bank_account_id: bankId }, data: { gl_account_id: accountId } });
    await audit(tx, req.user.user_id, 'BANK_GL_MAPPED', 'bank_account', bankId, bank, updated);
    return updated;
  });
  res.json({ success: true, data: financeJson(data) });
}
module.exports = { configure, mapBank, readiness };
