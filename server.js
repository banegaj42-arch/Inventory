const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const OpenAI = require('openai');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('render.com')
    ? { rejectUnauthorized: false }
    : false,
});

const openai = new OpenAI({ apiKey: process.env.AI_API_KEY });

// ---------- HEALTH ----------
app.get('/health', (req, res) => res.json({ ok: true }));

// ---------- AUTH ----------
app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, role } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    const hash = await bcrypt.hash(password, 10);
    const r = await db.query(
      'INSERT INTO users(email,password_hash,role) VALUES($1,$2,$3) RETURNING id,email,role',
      [email, hash, role || 'customer']
    );
    res.json(r.rows[0]);
  } catch (e) { res.status(400).json({ error: 'Email already exists' }); }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const r = await db.query('SELECT * FROM users WHERE email=$1', [email]);
    const user = r.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash)))
      return res.status(401).json({ error: 'Invalid credentials' });
    const token = jwt.sign({ id: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '30m' });
    res.json({ token, role: user.role, email: user.email });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function auth(roles = []) {
  return (req, res, next) => {
    const h = req.headers.authorization;
    if (!h) return res.status(401).json({ error: 'No token' });
    try {
      const p = jwt.verify(h.split(' ')[1], process.env.JWT_SECRET);
      if (roles.length && !roles.includes(p.role)) return res.status(403).json({ error: 'Forbidden' });
      req.user = p;
      next();
    } catch { res.status(401).json({ error: 'Invalid token' }); }
  };
}

// ---------- PRODUCTS ----------
app.get('/api/products', async (req, res) => {
  try {
    const { q, category } = req.query;
    let sql = 'SELECT * FROM products WHERE 1=1';
    const params = [];
    if (q) { params.push(`%${q}%`); sql += ` AND (name ILIKE $${params.length} OR sku ILIKE $${params.length})`; }
    if (category) { params.push(category); sql += ` AND category=$${params.length}`; }
    sql += ' ORDER BY name LIMIT 100';
    const r = await db.query(sql, params);
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/products', auth(['admin', 'staff']), async (req, res) => {
  try {
    const { sku, name, category, price, quantity, reorder_level } = req.body;
    const r = await db.query(
      `INSERT INTO products(sku,name,category,price,quantity,reorder_level)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [sku, name, category, price, quantity, reorder_level || 10]
    );
    res.json(r.rows[0]);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- ORDERS ----------
app.post('/api/orders', auth(), async (req, res) => {
  const { items } = req.body;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    let total = 0;
    const order = await client.query(
      'INSERT INTO orders(customer_id,status) VALUES($1,$2) RETURNING *',
      [req.user.id, 'pending']
    );
    for (const it of items) {
      const pr = await client.query('SELECT * FROM products WHERE id=$1 FOR UPDATE', [it.product_id]);
      const prod = pr.rows[0];
      if (!prod || prod.quantity < it.quantity) throw new Error('Insufficient stock');
      total += prod.price * it.quantity;
      await client.query('UPDATE products SET quantity=quantity-$1 WHERE id=$2', [it.quantity, it.product_id]);
      await client.query('INSERT INTO order_items(order_id,product_id,quantity,unit_price) VALUES($1,$2,$3,$4)',
        [order.rows[0].id, it.product_id, it.quantity, prod.price]);
    }
    await client.query('UPDATE orders SET total=$1 WHERE id=$2', [total, order.rows[0].id]);
    await client.query('COMMIT');
    res.json({ ...order.rows[0], total });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: e.message });
  } finally { client.release(); }
});

// ---------- CONTACT ----------
app.post('/api/contact', async (req, res) => {
  try {
    const { name, email, subject, body } = req.body;
    if (!email || !body) return res.status(400).json({ error: 'Email and message required' });
    await db.query(
      'INSERT INTO contact_messages(name,email,subject,body) VALUES($1,$2,$3,$4)',
      [name, email, subject, body]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- AI CHAT ----------
async function get_stock({ sku_or_name }) {
  const r = await db.query(
    'SELECT sku,name,quantity,price FROM products WHERE sku ILIKE $1 OR name ILIKE $1 LIMIT 5',
    [`%${sku_or_name}%`]
  );
  return r.rows;
}

app.post('/api/chat', async (req, res) => {
  try {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });
    const tools = [{
      type: 'function',
      function: {
        name: 'get_stock',
        description: 'Get stock and price by SKU or product name',
        parameters: {
          type: 'object',
          properties: { sku_or_name: { type: 'string' } },
          required: ['sku_or_name']
        }
      }
    }];
    const messages = [
      { role: 'system', content: 'You are an inventory assistant. NEVER invent stock or prices. Always call get_stock first. If out of scope, say you can pass to a human.' },
      { role: 'user', content: message }
    ];
    let reply = '';
    for (let i = 0; i < 3; i++) {
      const resp = await openai.chat.completions.create({
        model: 'gpt-4o-mini', messages, tools, tool_choice: 'auto'
      });
      const msg = resp.choices[0].message;
      if (!msg.tool_calls) { reply = msg.content; break; }
      messages.push(msg);
      for (const tc of msg.tool_calls) {
        if (tc.function.name === 'get_stock') {
          const result = await get_stock(JSON.parse(tc.function.arguments));
          messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
        }
      }
    }
    res.json({ reply });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- AUTO CREATE TABLES ON START ----------
async function initDb() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'customer',
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      sku VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      price NUMERIC(10,2) NOT NULL,
      quantity INT NOT NULL DEFAULT 0,
      reorder_level INT NOT NULL DEFAULT 10,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      customer_id INT REFERENCES users(id),
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      total NUMERIC(10,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id SERIAL PRIMARY KEY,
      order_id INT REFERENCES orders(id) ON DELETE CASCADE,
      product_id INT REFERENCES products(id),
      quantity INT NOT NULL,
      unit_price NUMERIC(10,2) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS contact_messages (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255),
      email VARCHAR(255) NOT NULL,
      subject VARCHAR(255),
      body TEXT NOT NULL,
      status VARCHAR(20) DEFAULT 'new',
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

const PORT = process.env.PORT || 4000;
initDb().then(() => {
  app.listen(PORT, '0.0.0.0', () => console.log(`Server on :${PORT}`));
}).catch(err => {
  console.error('DB init failed', err);
  app.listen(PORT, '0.0.0.0', () => console.log(`Server started without DB :${PORT}`));
});
