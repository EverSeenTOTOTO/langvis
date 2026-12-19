#!/usr/bin/env node
// 连库排查用的最小 psql 替身:读本地 env 文件连 PG,默认只读,SQL 来自 -c 或 stdin。make sql Q='…' / make sql-explain Q='…'。
// env 文件选取与 src/server/load-env.ts 一致(LANGVIS_ENV_FILE > NODE_ENV);写语句要显式 --rw;--help 看全部选项。
import dotenv from 'dotenv';
import net from 'node:net';
import path from 'node:path';
import { Client } from 'pg';

const HELP = `用法: node scripts/sql.mjs [选项] [SQL]
  SQL 来自 -c/--sql,或管道/heredoc(多条按分号换行切分,逐条执行并各自输出)
选项:
  -c, --sql <sql>     要执行的 SQL
  -e, --explain       包一层 EXPLAIN (ANALYZE, BUFFERS):真正执行并报真实耗时(只读语句)
  -E, --explain-only  只看计划,不执行
      --json          每条语句的结果以 JSON 数组输出
      --rw            允许写(默认 default_transaction_read_only = on)
      --db <name>     覆盖 env 里的库名
      --set <k=v>     连上后执行 SET(可重复;看计划时禁顺序扫:--set enable_seqscan=off)
      --env <file>    env 文件(缺省同 load-env:.env.development / production 用 .env)
      --timeout <ms>  语句超时,缺省 15000
  -h, --help          本说明
示例:
  make sql Q='select status, count(*) from jobs group by 1'
  make sql-explain Q="select * from jobs where \\"conversationId\\" = 'conv_x'"
  node scripts/sql.mjs --json -c "select id from conversations limit 3"
  node scripts/sql.mjs <<'SQL'
    select count(*) from jobs;
    select * from jobs where status = 'running';
  SQL`;

const args = process.argv.slice(2);
const opts = {
  sql: null,
  explain: false,
  explainOnly: false,
  json: false,
  rw: false,
  db: null,
  env: null,
  timeout: 15000,
  sets: [],
};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const next = () => {
    if (i + 1 >= args.length) fail(`选项 ${a} 缺少参数`);
    return args[++i];
  };
  switch (a) {
    case '-h':
    case '--help':
      console.log(HELP);
      process.exit(0);
      break;
    case '-c':
    case '--sql':
      opts.sql = next();
      break;
    case '-e':
    case '--explain':
      opts.explain = true;
      break;
    case '-E':
    case '--explain-only':
      opts.explainOnly = true;
      break;
    case '--json':
      opts.json = true;
      break;
    case '--rw':
      opts.rw = true;
      break;
    case '--db':
      opts.db = next();
      break;
    case '--set': {
      const setting = next();
      const m = /^([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*([A-Za-z0-9_.'"-]+)$/.exec(
        setting,
      );
      if (!m)
        fail(`--set 要形如 key=value(值只认标识符/数字/引号串): ${setting}`);
      opts.sets.push(`${m[1]} = ${m[2]}`);
      break;
    }
    case '--env':
      opts.env = next();
      break;
    case '--timeout':
      opts.timeout = Number(next());
      break;
    default:
      if (a.startsWith('-')) fail(`未知选项 ${a}(--help 看用法)`);
      opts.sql = opts.sql ? `${opts.sql};\n${a}` : a;
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// 逐条切分:只认「引号外、后随换行或结尾」的分号,够排查用;不处理 dollar-quoting 与 $$ 内的分号。
function splitStatements(text) {
  const out = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (text[i + 1] === quote) current += text[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '-' && text[i + 1] === '-') {
      while (i < text.length && text[i] !== '\n') i++;
      current += '\n';
      continue;
    }
    if (ch === ';') {
      const rest = text.slice(i + 1);
      if (rest.trim() === '' || /^\s*\n/.test(rest)) {
        if (current.trim()) out.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function reachable(host, port, timeoutMs) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    const finish = ok => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

const envFile =
  opts.env ??
  process.env.LANGVIS_ENV_FILE ??
  (process.env.NODE_ENV === 'production' ? '.env' : '.env.development');
dotenv.config({ path: path.resolve(process.cwd(), envFile), override: true });

const host = process.env.VITE_PG_HOST ?? 'localhost';
const port = Number(process.env.VITE_PG_PORT ?? 5432);
const database = opts.db ?? process.env.VITE_PG_DATABASE;
if (!database) fail(`env 文件里没有 VITE_PG_DATABASE(${envFile})`);

if (process.stdin.isTTY && !opts.sql) {
  console.log(HELP);
  process.exit(0);
}
const statements = splitStatements(opts.sql ?? (await readStdin()));
if (statements.length === 0) fail('没有要执行的 SQL');

if (!(await reachable(host, port, 1500))) {
  fail(
    `连不上 ${host}:${port} —— 隧道没起?\n` +
      `  起隧道: make tunnel   (pm2 常驻进程,名字 tunnel)\n` +
      `  看状态: pm2 ls tunnel && pm2 logs tunnel`,
  );
}

const client = new Client({
  host,
  port,
  user: process.env.VITE_PG_USERNAME,
  password: process.env.VITE_PG_PASSWORD,
  database,
  connectionTimeoutMillis: 10_000,
});
await client.connect();
// SET 不吃绑定参数;超时是命令行来的数字,校验后内插
if (!Number.isFinite(opts.timeout) || opts.timeout <= 0)
  fail(`--timeout 不是正整数: ${opts.timeout}`);
await client.query(`SET statement_timeout = ${opts.timeout}`);
if (!opts.rw) await client.query(`SET default_transaction_read_only = on`);
for (const setting of opts.sets) await client.query(`SET ${setting}`);
if (!opts.json)
  console.error(
    `-- ${host}:${port}/${database}${opts.rw ? ' (读写)' : ' (只读)'}\n`,
  );

let failed = false;
for (const sql of statements) {
  const wrapped = opts.explainOnly
    ? `EXPLAIN (COSTS OFF) ${sql}`
    : opts.explain
      ? `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`
      : sql;
  try {
    const result = await client.query(wrapped);
    if (opts.json) {
      console.log(JSON.stringify(result.rows));
      continue;
    }
    if (opts.explain || opts.explainOnly) {
      for (const row of result.rows) console.log(row['QUERY PLAN']);
      console.log();
      continue;
    }
    if (result.rows.length === 0) {
      console.log(`(${result.command ?? 'OK'})\n`);
      continue;
    }
    console.table(result.rows);
    console.log(`(${result.rows.length} rows)\n`);
  } catch (err) {
    failed = true;
    console.error(`ERROR: ${err.message}\n  ${sql.split('\n')[0]}`);
    if (!opts.rw && /read-only/.test(err.message)) {
      console.error('  默认只读;确需写入加 --rw');
    }
  }
}
await client.end();
process.exit(failed ? 1 : 0);
