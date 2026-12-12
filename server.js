require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// Optional shared key so strangers can't use your public API
app.use('/api', (req, res, next) => {
  if (process.env.APP_KEY && req.get('x-app-key') !== process.env.APP_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

const PAYMENT = ['Cash', 'UPI', 'Card'];
const { Schema } = mongoose;

// ---------- Models ----------
const Category = mongoose.model('Category', new Schema({
  name: { type: String, required: true, unique: true, trim: true },
  budget: { type: Number, default: 0 },
}));
const Income = mongoose.model('Income', new Schema({
  amount: { type: Number, required: true },
  note: { type: String, default: 'Salary' },
  date: { type: Date, default: Date.now },
  month: { type: String, index: true },
}));
const Expense = mongoose.model('Expense', new Schema({
  categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true },
  amount: { type: Number, required: true },
  note: { type: String, default: '' },
  paymentMode: { type: String, enum: PAYMENT, default: 'UPI' },
  recurringId: { type: Schema.Types.ObjectId, default: null },
  date: { type: Date, default: Date.now },
  month: { type: String, index: true },
}));
const Recurring = mongoose.model('Recurring', new Schema({
  name: { type: String, required: true },
  kind: { type: String, enum: ['bill', 'emi'], default: 'bill' },
  amount: { type: Number, required: true },
  categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true },
  paymentMode: { type: String, enum: PAYMENT, default: 'UPI' },
  dayOfMonth: { type: Number, min: 1, max: 28, default: 1 },
  totalInstallments: { type: Number, default: 0 },   // EMI only; 0 = no end
  paidInstallments: { type: Number, default: 0 },
  startMonth: String,
  lastPostedMonth: String,
  active: { type: Boolean, default: true },
}));
const Loan = mongoose.model('Loan', new Schema({
  person: { type: String, required: true },
  direction: { type: String, enum: ['lent', 'borrowed'], required: true },
  amount: { type: Number, required: true },
  note: { type: String, default: '' },
  date: { type: Date, default: Date.now },
  payments: [{ amount: Number, date: { type: Date, default: Date.now } }],
}));
const Config = mongoose.model('Config', new Schema({
  _id: { type: String, default: 'main' },
  password: { type: String, default: '1234' },
  savingsAmount: { type: Number, default: 0 },
}));

// ---------- Helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const istParts = (d) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(d));
  const g = (t) => p.find((x) => x.type === t).value;
  return { y: +g('year'), m: +g('month'), d: +g('day') };
};
const monthKey = (d) => { const p = istParts(d); return `${p.y}-${pad(p.m)}`; };
const addMonth = (key, n) => {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
};
const dueDate = (key, day) => new Date(`${key}-${pad(day)}T09:00:00+05:30`);
const getConfig = async () => (await Config.findById('main')) || (await Config.create({ _id: 'main' }));
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(e.status || 500).json({ error: e.message }));
const needPw = async (req) => {
  const cfg = await getConfig();
  if (req.get('x-password') !== cfg.password) { const e = new Error('Wrong password'); e.status = 401; throw e; }
};

// Auto-post due bills/EMIs as expenses (runs on server start and on every summary/recurring call)
async function postRecurring() {
  const now = new Date();
  const cur = monthKey(now);
  const today = istParts(now).d;
  const list = await Recurring.find({ active: true });
  for (const r of list) {
    let m = r.lastPostedMonth ? addMonth(r.lastPostedMonth, 1) : r.startMonth || cur;
    let guard = 0;
    while (m <= cur && guard++ < 36) {
      if (m === cur && today < r.dayOfMonth) break;
      if (r.totalInstallments > 0 && r.paidInstallments >= r.totalInstallments) break;
      await Expense.create({
        categoryId: r.categoryId, amount: r.amount, paymentMode: r.paymentMode, recurringId: r._id,
        note: r.name + (r.kind === 'emi' ? ' (EMI)' : ' (bill)'), date: dueDate(m, r.dayOfMonth), month: m,
      });
      r.paidInstallments += 1;
      r.lastPostedMonth = m;
      m = addMonth(m, 1);
    }
    if (r.totalInstallments > 0 && r.paidInstallments >= r.totalInstallments) r.active = false;
    await r.save();
  }
}

// ---------- Config ----------
app.get('/api/config', wrap(async (req, res) => res.json(await getConfig())));
app.put('/api/config', wrap(async (req, res) => {
  const cfg = await getConfig();
  const { savingsAmount, newPassword } = req.body;
  if (newPassword !== undefined) { await needPw(req); cfg.password = String(newPassword); }
  if (savingsAmount !== undefined) cfg.savingsAmount = Number(savingsAmount) || 0;
  await cfg.save();
  res.json(cfg);
}));

// ---------- Categories ----------
app.get('/api/categories', wrap(async (req, res) => res.json(await Category.find().sort('name'))));
app.post('/api/categories', wrap(async (req, res) =>
  res.json(await Category.create({ name: req.body.name, budget: Number(req.body.budget) || 0 }))));
app.put('/api/categories/:id', wrap(async (req, res) =>
  res.json(await Category.findByIdAndUpdate(req.params.id, { name: req.body.name, budget: Number(req.body.budget) || 0 }, { new: true }))));
app.delete('/api/categories/:id', wrap(async (req, res) => {
  await needPw(req);
  await Expense.deleteMany({ categoryId: req.params.id });
  await Recurring.deleteMany({ categoryId: req.params.id });
  await Category.findByIdAndDelete(req.params.id);
  res.json({ ok: true });
}));

// ---------- Income ----------
app.post('/api/income', wrap(async (req, res) => {
  const date = req.body.date ? new Date(req.body.date) : new Date();
  res.json(await Income.create({ amount: Number(req.body.amount), note: req.body.note || 'Salary', date, month: monthKey(date) }));
}));
app.put('/api/income/:id', wrap(async (req, res) => {
  await needPw(req);
  res.json(await Income.findByIdAndUpdate(req.params.id, { amount: Number(req.body.amount), note: req.body.note }, { new: true }));
}));
app.delete('/api/income/:id', wrap(async (req, res) => { await needPw(req); await Income.findByIdAndDelete(req.params.id); res.json({ ok: true }); }));

// ---------- Expenses ----------
app.post('/api/expenses', wrap(async (req, res) => {
  const date = req.body.date ? new Date(req.body.date) : new Date();
  res.json(await Expense.create({
    categoryId: req.body.categoryId, amount: Number(req.body.amount), note: req.body.note || '',
    paymentMode: PAYMENT.includes(req.body.paymentMode) ? req.body.paymentMode : 'UPI', date, month: monthKey(date),
  }));
}));
app.put('/api/expenses/:id', wrap(async (req, res) => {
  await needPw(req);
  const { categoryId, amount, note, paymentMode } = req.body;
  res.json(await Expense.findByIdAndUpdate(req.params.id, { categoryId, amount: Number(amount), note, paymentMode }, { new: true }));
}));
app.delete('/api/expenses/:id', wrap(async (req, res) => { await needPw(req); await Expense.findByIdAndDelete(req.params.id); res.json({ ok: true }); }));

// ---------- History ----------
app.get('/api/history', wrap(async (req, res) => {
  const month = req.query.month || monthKey(new Date());
  const [expenses, incomes] = await Promise.all([
    Expense.find({ month }).populate('categoryId', 'name'), Income.find({ month }),
  ]);
  const items = [
    ...expenses.map((e) => ({ type: 'expense', _id: e._id, amount: e.amount, note: e.note, date: e.date, paymentMode: e.paymentMode,
      auto: !!e.recurringId, categoryId: e.categoryId?._id, categoryName: e.categoryId?.name || 'Deleted' })),
    ...incomes.map((i) => ({ type: 'income', _id: i._id, amount: i.amount, note: i.note, date: i.date })),
  ].sort((a, b) => new Date(b.date) - new Date(a.date));
  res.json(items);
}));

// ---------- Summary ----------
app.get('/api/summary', wrap(async (req, res) => {
  await postRecurring();
  const month = req.query.month || monthKey(new Date());
  const cfg = await getConfig();
  const [cats, incomes, spentAgg] = await Promise.all([
    Category.find().sort('name'), Income.find({ month }),
    Expense.aggregate([{ $match: { month } }, { $group: { _id: '$categoryId', spent: { $sum: '$amount' } } }]),
  ]);
  const spentMap = Object.fromEntries(spentAgg.map((s) => [String(s._id), s.spent]));
  const categories = cats.map((c) => {
    const spent = spentMap[c._id] || 0;
    const pct = c.budget > 0 ? spent / c.budget : spent > 0 ? 2 : 0;
    return { _id: c._id, name: c.name, budget: c.budget, spent, remaining: c.budget - spent, status: pct > 1 ? 'over' : pct >= 0.8 ? 'near' : 'ok' };
  });
  const salary = incomes.reduce((s, i) => s + i.amount, 0);
  const totalSpent = categories.reduce((s, c) => s + c.spent, 0);
  const totalBudget = categories.reduce((s, c) => s + c.budget, 0);
  res.json({ month, salary, savings: cfg.savingsAmount, totalSpent, totalBudget,
    left: salary - totalSpent - cfg.savingsAmount, unallocated: salary - cfg.savingsAmount - totalBudget, categories });
}));

// ---------- Recurring bills / EMIs ----------
const withStatus = (r) => ({ ...r.toObject(), paidThisMonth: r.lastPostedMonth === monthKey(new Date()) });
app.get('/api/recurring', wrap(async (req, res) => {
  await postRecurring();
  const list = await Recurring.find().populate('categoryId', 'name').sort('dayOfMonth');
  res.json(list.map((r) => ({ ...withStatus(r), categoryName: r.categoryId?.name || 'Deleted', categoryId: r.categoryId?._id })));
}));
app.post('/api/recurring', wrap(async (req, res) => {
  const b = req.body;
  const day = Math.min(28, Math.max(1, Number(b.dayOfMonth) || 1));
  const cur = monthKey(new Date());
  const startMonth = istParts(new Date()).d >= day ? addMonth(cur, 1) : cur;   // don't back-post a bill you already handled
  res.json(await Recurring.create({
    name: b.name, kind: b.kind === 'emi' ? 'emi' : 'bill', amount: Number(b.amount), categoryId: b.categoryId,
    paymentMode: PAYMENT.includes(b.paymentMode) ? b.paymentMode : 'UPI', dayOfMonth: day,
    totalInstallments: Number(b.totalInstallments) || 0, paidInstallments: Number(b.paidInstallments) || 0, startMonth,
  }));
}));
app.put('/api/recurring/:id', wrap(async (req, res) => {
  const b = req.body;
  const upd = {};
  ['name', 'categoryId', 'paymentMode'].forEach((k) => b[k] !== undefined && (upd[k] = b[k]));
  if (b.amount !== undefined) upd.amount = Number(b.amount);
  if (b.dayOfMonth !== undefined) upd.dayOfMonth = Math.min(28, Math.max(1, Number(b.dayOfMonth) || 1));
  if (b.totalInstallments !== undefined) upd.totalInstallments = Number(b.totalInstallments) || 0;
  if (b.active !== undefined) upd.active = !!b.active;
  res.json(await Recurring.findByIdAndUpdate(req.params.id, upd, { new: true }));
}));
app.delete('/api/recurring/:id', wrap(async (req, res) => { await needPw(req); await Recurring.findByIdAndDelete(req.params.id); res.json({ ok: true }); }));

// ---------- Money lent / borrowed ----------
const loanView = (l) => {
  const paid = l.payments.reduce((s, p) => s + p.amount, 0);
  return { ...l.toObject(), paid, outstanding: Math.max(0, l.amount - paid), settled: l.amount - paid <= 0 };
};
app.get('/api/loans', wrap(async (req, res) => {
  const loans = (await Loan.find().sort('-date')).map(loanView);
  const sum = (dir) => loans.filter((l) => l.direction === dir).reduce((s, l) => s + l.outstanding, 0);
  res.json({ loans, toReceive: sum('lent'), toPay: sum('borrowed') });
}));
app.post('/api/loans', wrap(async (req, res) =>
  res.json(await Loan.create({ person: req.body.person, direction: req.body.direction, amount: Number(req.body.amount), note: req.body.note || '' }))));
app.post('/api/loans/:id/payments', wrap(async (req, res) => {
  const loan = await Loan.findById(req.params.id);
  loan.payments.push({ amount: Number(req.body.amount) });
  await loan.save();
  res.json(loanView(loan));
}));
app.delete('/api/loans/:id', wrap(async (req, res) => { await needPw(req); await Loan.findByIdAndDelete(req.params.id); res.json({ ok: true }); }));

// ---------- Savings ----------
app.get('/api/savings', wrap(async (req, res) => {
  const cfg = await getConfig();
  const nowKey = monthKey(new Date());
  const [inc, exp] = await Promise.all([
    Income.aggregate([{ $group: { _id: '$month', v: { $sum: '$amount' } } }]),
    Expense.aggregate([{ $group: { _id: '$month', v: { $sum: '$amount' } } }]),
  ]);
  const months = {};
  inc.forEach((i) => { months[i._id] = { month: i._id, salary: i.v, spent: 0 }; });
  exp.forEach((e) => { (months[e._id] ||= { month: e._id, salary: 0, spent: 0 }).spent = e.v; });
  const rows = Object.values(months).filter((m) => m.salary > 0).sort((a, b) => b.month.localeCompare(a.month)).map((m) => {
    const fixed = cfg.savingsAmount;
    const leftover = Math.max(0, m.salary - fixed - m.spent);
    const closed = m.month < nowKey;
    return { ...m, fixed, leftover, closed, total: closed ? fixed + leftover : fixed };
  });
  res.json({ rows, grandTotal: rows.reduce((s, r) => s + r.total, 0) });
}));

// ---------- Reports ----------
app.get('/api/reports', wrap(async (req, res) => {
  const month = req.query.month || monthKey(new Date());
  const cats = await Category.find();
  const nameOf = Object.fromEntries(cats.map((c) => [String(c._id), c.name]));
  const trendMonths = Array.from({ length: 6 }, (_, i) => addMonth(month, i - 5));
  const [byCat, byMode, daily, incT, expT] = await Promise.all([
    Expense.aggregate([{ $match: { month } }, { $group: { _id: '$categoryId', total: { $sum: '$amount' } } }, { $sort: { total: -1 } }]),
    Expense.aggregate([{ $match: { month } }, { $group: { _id: '$paymentMode', total: { $sum: '$amount' } } }]),
    Expense.aggregate([{ $match: { month } }, { $group: { _id: { $dateToString: { format: '%d', date: '$date', timezone: 'Asia/Kolkata' } }, total: { $sum: '$amount' } } }]),
    Income.aggregate([{ $match: { month: { $in: trendMonths } } }, { $group: { _id: '$month', v: { $sum: '$amount' } } }]),
    Expense.aggregate([{ $match: { month: { $in: trendMonths } } }, { $group: { _id: '$month', v: { $sum: '$amount' } } }]),
  ]);
  const im = Object.fromEntries(incT.map((x) => [x._id, x.v]));
  const em = Object.fromEntries(expT.map((x) => [x._id, x.v]));
  res.json({
    month,
    byCategory: byCat.map((c) => ({ name: nameOf[String(c._id)] || 'Deleted', total: c.total })),
    byPayment: byMode.map((m) => ({ mode: m._id || 'UPI', total: m.total })),
    daily: daily.map((d) => ({ day: d._id, total: d.total })),
    trend: trendMonths.map((m) => ({ month: m, salary: im[m] || 0, spent: em[m] || 0 })),
  });
}));

mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/budget')
  .then(async () => { await postRecurring(); app.listen(process.env.PORT || 5000, () => console.log('API running')); })
  .catch((e) => { console.error(e); process.exit(1); });